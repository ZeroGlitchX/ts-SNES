import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Dsp, brr } from "../dist/dsp.js";
import { Smp } from "../dist/smp.js";
import { PcmQueue, chime } from "../dist/audio.js";
import { loopImage } from "./sound-probe.mjs";

const hash = data => createHash("sha256").update(data).digest("hex");

// snes_spc 0.9.0, accurate SPC_DSP, revision ec8ee2bbe30451614c1d02a83f7af1c97d497d45.
// Load zero registers, write loopImage registers in order, run 4096*32 clocks.
// Hash little-endian stereo int16, then separately all ARAM followed by registers.
const references = [
    [{}, "41d69dcb78c85c5064b75b6a938c99885e6833ec07530041aa2c1c5a13650f4c",
        "0affe837fc5792a2fa6b850cef1dcd218d5a422040e646160eb6ebbdcf9594a9"],
    [{echo:true}, "7010ff1ed77a87f7e54eaf6059a234f23e810e9e77db82bd5caeb6a92a3fc9ef",
        "9f2e3030981492d304431220d2c05be49f904034ed719f6dcdc4c12258602ecc"],
    [{voices:255}, "f69d69a1651f4e567b29e763a9d5b06ed57cd21dd9464d80672638f2bd24009d",
        "e284a902ffbbcf37370ee605d6c02e96fd961d0be5f3caa8502313cebffd5ece"],
    [{voices:255,echo:true,adsr:true,modulation:102,noise:136},
        "4777f43ac5b2a6f0dde41b13933bef577d42128325ecd248816e4d042db655e7",
        "c04451008718e7012f7195b9275044c373ea4f2068cfaa1175278028bcbf5079"],
    [{voices:255,adsr:true}, "f80367e545ffb323d594d61b7211bd1e5b518de852ebcefeaaf967623e139813",
        "0172ab7c792d1309062212d4093c340c746340ae3bc6c3c040ea256af50e343a"],
    [{voices:255,noise:255}, "579b92de53d2525e35a4204b088be105c7d6ee0d5b0aab9f7516c2d655abcddc",
        "e88c76c1dcf71eb5cf21db6ef0f9c9a26f3d6733f64170b1288a4c3707dc5d38"],
    [{voices:3,modulation:2}, "633dc8fa83a9cada73b2e27d6cec73b6580f474fa56f5ad8cb1b0022a7452820",
        "697b34f3fe07b5173a06e8b2e6bbe7f10dd4865a00b608a4a3a39a04d2e88de2"]
];

function setup(options, sample) {
    const {ram,regs} = loopImage(options);
    const dsp = new Dsp(ram,sample);
    regs.forEach((v,i)=>dsp.write(i,v));
    return {ram,dsp};
}

test("native stereo PCM, echo RAM and register images match seven independent DSP runs", () => {
    for (const [options,pcm,state] of references) {
        let pos = 0;
        const data = Buffer.alloc(4096*4);
        const {dsp,ram} = setup(options,(l,r)=>{
            data.writeInt16LE(l,pos);
            data.writeInt16LE(r,pos+2);
            pos += 4;
        });
        for (let i=0;i<4096*32;i++) dsp.cycle();
        assert.equal(pos,data.length);
        assert.equal(hash(data),pcm,JSON.stringify(options));
        const registers = Uint8Array.from({length:128}, (_,i)=>dsp.read(i));
        assert.equal(hash(Buffer.concat([ram,registers])),state,JSON.stringify(options));
    }
});

test("BRR predictor rounding, invalid shifts and saturation followed by 15-bit wrap", () => {
    assert.deepEqual([0,1,2,3].map(f=>brr(0x80 | (f<<2),-3,1000,-400)),[-768,168,1512,1352]);
    for (const header of [0xd0,0xe0,0xf0]) {
        assert.equal(brr(header,7,0,0),0);
        assert.equal(brr(header,-1,0,0),-4096);
    }
    assert.equal(brr(0xcf,7,32766,-32768),-2);
});

test("key-on prefill, ENVX and OUTX publication, end flag clearing and key-off release", () => {
    const samples = [];
    const {dsp} = setup({},l=>samples.push(l));
    let tick = 0;
    function to(target) { while (tick < target) { dsp.cycle(); tick++; } }
    to(259);
    assert.equal(dsp.read(9),0);
    to(260);
    assert.ok(dsp.read(9));
    assert.equal(dsp.read(8),0);
    to(261);
    assert.equal(dsp.read(8),96);
    to(1122);
    assert.equal(dsp.read(0x7c)&1,0);
    to(1123);
    assert.equal(dsp.read(0x7c)&1,1);
    assert.deepEqual(samples.slice(0,9),[0,0,0,0,0,0,0,0,492]);
    dsp.write(0x7c,255);
    assert.equal(dsp.read(0x7c),0);
    dsp.write(0x5c,1);
    to(1123+32*64);
    assert.ok(dsp.read(8)>0 && dsp.read(8)<96);
    to(1123+32*205);
    assert.equal(dsp.read(8),0);
});

test("a write between DSP sampling and publication replaces the pending value", () => {
    const {dsp} = setup({});
    for (let i=0;i<259;i++) dsp.cycle();
    dsp.write(0x19,0x42);
    dsp.write(0x28,0x78);
    dsp.cycle(); dsp.cycle();
    assert.deepEqual([dsp.read(9),dsp.read(8)],[0x42,0x78]);
    for (let i=0;i<32;i++) dsp.cycle();
    assert.equal(dsp.read(8),96);
});

test("DSPADDR high mirrors are read-only and echo writes left then right to physical ARAM", () => {
    const smp = new Smp();
    smp.write(0xf2,0x0c); smp.write(0xf3,0x53);
    smp.write(0xf2,0x8c); smp.write(0xf3,0xaa);
    assert.equal(smp.read(0xf3),0x53);
    smp.dsp.write(0x6c,0);
    smp.ram.fill(0x33,0,4);
    smp.run(29);
    assert.deepEqual([...smp.ram.slice(0,4)],[51,51,51,51]);
    smp.run(1);
    assert.deepEqual([...smp.ram.slice(0,4)],[0,0,51,51]);
    smp.run(1);
    assert.deepEqual([...smp.ram.slice(0,4)],[0,0,0,0]);
});

test("muting, resampling and host block size leave native samples and echo state identical", () => {
    for (const [options,expected,state] of references.slice(0,2)) {
        for (const [size,gain] of [[64,1],[256,0],[512,0.5]]) {
            const queue = new PcmQueue(48000);
            const output = Buffer.alloc(4096*4);
            const block = new Int16Array(size*2);
            let i = 0, heard = false;
            const {dsp,ram} = setup(options,(left,right)=>{
                output.writeInt16LE(left,i*4);
                output.writeInt16LE(right,i*4+2);
                block[(i%size)*2] = left;
                block[(i%size)*2+1] = right;
                i++;
            });
            for (let n=0;n<4096;n+=size) {
                for (let clock=0;clock<32*size;clock++) dsp.cycle();
                assert.ok(queue.push(block));
                if (!n) continue; // one block of lookahead for interpolation
                const l = new Float32Array(size*1.5), r = new Float32Array(l.length);
                queue.render(l,r,gain);
                heard ||= l.some(Boolean);
            }
            assert.equal(hash(output),expected);
            const regs = Uint8Array.from({length:128}, (_,i)=>dsp.read(i));
            assert.equal(hash(Buffer.concat([ram,regs])),state);
            assert.equal(heard,!!gain);
            assert.equal(queue.underflows+queue.overflows,0);
        }
    }
});

test("rate conversion retains fractional phase, bounds the queue, flushes and counts starvation", () => {
    const q = new PcmQueue(44100,400);
    const data = Int16Array.from({length:800},(_,i)=>i%2 ? -16384 : 16384);
    assert.equal(q.push(data),true);
    assert.equal(q.push(data),false);
    assert.equal(q.overflows,1);
    const l = new Float32Array(441), r = new Float32Array(441);
    q.render(l,r,1);
    assert.ok(l.every(v=>v===0.5) && r.every(v=>v===-0.5));
    assert.equal(q.frames,80);
    assert.ok(q.push(data.slice(0,640)));
    q.flush();
    q.render(l,r,1);
    assert.equal(q.underflows,1);
    assert.ok(!l.some(Boolean) && !r.some(Boolean));
});

test("scheduled audio matches continuous stereo resampling across buffer boundaries", () => {
    const pcm = Int16Array.from({length: 2 * 10631}, (_,i) => i * 7919);
    for (const rate of [22050,44100,48000,96000]) for (const size of [532,640]) {
        const length = Math.ceil(pcm.length / 2 * rate / 32000);
        const left = new Float32Array(length), right = new Float32Array(length);
        const full = new PcmQueue(rate,pcm.length / 2);
        full.push(pcm);
        full.render(left,right,1,true);
        const queue = new PcmQueue(rate);
        let offset = 0;
        for (let i=0; i<pcm.length; i+=2*size) {
            const end = i + 2*size >= pcm.length;
            assert.ok(queue.push(pcm.subarray(i,i+2*size)));
            const frames = queue.outputFrames(end);
            const l = new Float32Array(frames), r = new Float32Array(frames);
            queue.render(l,r,1,end);
            assert.deepEqual(l,left.subarray(offset,offset+frames));
            assert.deepEqual(r,right.subarray(offset,offset+frames));
            offset += frames;
        }
        assert.equal(offset,length);
        assert.equal(queue.underflows,0);
        assert.equal(queue.frames,0);
    }
});

test("the original browser chime has a bounded duration and independent stereo channels", () => {
    const source = chime();
    let frames = 0, stereo = false;
    for (let i=0;i<128;i++) {
        const data = source(512);
        if (data === null) break;
        for (let j=0;j<data.length;j+=2) stereo ||= data[j] !== data[j+1];
        frames += data.length/2;
    }
    assert.ok(stereo);
    assert.equal(frames,40960);
    assert.equal(source(512),null);
});

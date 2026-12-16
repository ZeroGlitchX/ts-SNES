import { test } from "node:test";
import assert from "node:assert/strict";
import { Snes } from "../dist/snes.js";
import { loadBattery, loadState, saveBattery, saveState } from "../dist/state.js";
import { probe, dsp1Probe } from "./probe.mjs";

const dr = 0x308000, sr = 0x30c000;
const machine = () => new Snes(probe("LoROM", {chipset:3}));
const view = [100,200,768,256,256,8192,10240];

function wait(bus) {
    for (let i = 0; i < 500; i++) if (bus.read(sr) & 128) return;
    assert.fail("DSP-1 request timed out");
}
function send(bus, word) {
    wait(bus);
    bus.write(dr,word);
    bus.write(dr+1,word >>> 8);
}
function start(bus, code, input) {
    wait(bus);
    assert.equal(bus.peek(sr),0x84);
    bus.write(dr,code);
    for (const word of input) send(bus,word);
}
function receive(bus, count) {
    return Array.from({length:count}, () => {
        wait(bus);
        return (bus.read(dr) | bus.read(dr+1) << 8) << 16 >> 16;
    });
}
function check(bus, code, input, expected) {
    start(bus,code,input);
    assert.deepEqual(receive(bus,expected.length),expected,"command $" + code.toString(16));
}

test("DSP-1 windows mirror by bank and select the correct half for data and status", () => {
    for (const [map,opts,data,status,mirror] of [
        ["LoROM",{chipset:3,size:0x100000},dr,sr,0xbfffff],
        ["LoROM",{chipset:5,mapByte:0x30,size:0x200000,ramCode:1},0x600000,0x604000,0xef7fff],
        ["HiROM",{chipset:3},0x006000,0x007000,0x9f7fff],
        ["HiROM",{chipset:5,mapByte:0x31,prefix:true},0x006000,0x007000,0x9f7fff]
    ]) {
        const {bus} = new Snes(probe(map,opts));
        bus.write(status,0);
        assert.equal(bus.peek(mirror),0x84);
        bus.write(data ^ 0x800000,0);
        assert.equal(bus.peek(mirror),0);
        bus.clock.advance(17);
        assert.equal(bus.peek(status),0x80);
        bus.write(data,0xe8);
        assert.equal(bus.peek(mirror),0x90);
        assert.equal(bus.peek(0x008000),0x78);
    }
});

test("other DSP programs with shared header types remain unsupported", () => {
    for (const [chipset,mapByte,maker,id] of [[5,0x20,0,2],[5,0x30,0xb2,3],[3,0x30,0,4]]) {
        assert.throws(() => new Snes(probe("LoROM",{chipset,mapByte,maker})), new RegExp("DSP-" + id));
    }
});

test("both mapped DSP-1 programs poll RQM and render the expected product from reset", () => {
    for (const map of ["LoROM","HiROM"]) {
        const s = new Snes(dsp1Probe(map));
        s.runField();
        assert.equal(s.runField().pixels[0],16);
    }
});

test("command and word deadlines, an overlapping low byte and non-consuming peeks", () => {
    const {bus} = machine();
    bus.write(dr,0x80); // sync byte
    assert.equal(bus.peek(sr),0x84);
    bus.write(dr,0);
    bus.clock.advance(16);
    assert.equal(bus.peek(sr),0);
    bus.clock.advance(1);
    assert.equal(bus.peek(sr),0x80);
    bus.write(dr,0);
    assert.equal(bus.peek(sr),0x90);
    bus.write(dr+1,0x40);
    bus.write(dr,0xaa); // too early, no latch
    assert.equal(bus.peek(sr),0);
    bus.clock.advance(16);
    bus.write(dr,0x34); // 32 master clocks after first word, RQM after 34
    assert.equal(bus.peek(sr),0x10);
    bus.write(dr+1,0x12);
    assert.equal(bus.peek(dr),0x34);
    bus.clock.advance(11);
    assert.equal(bus.peek(sr),0);
    bus.clock.advance(1);
    assert.equal(bus.peek(sr),0x80);
    assert.equal(bus.peek(dr),0x1a);
    assert.equal(bus.read(dr),0x1a);
    assert.equal(bus.peek(sr),0x90);
    assert.equal(bus.peek(dr),9);
    assert.equal(bus.read(dr),9);
    assert.equal(bus.peek(sr),4);
    bus.clock.advance(8); // four clocks elapsed after the high byte read
    assert.equal(bus.peek(sr),0x84);
});

test("the DSP oscillator stays independent of the console region", () => {
    for (const [region,ticks] of [["NTSC-U",2371],["PAL",2350]]) {
        const {bus} = new Snes(probe("LoROM",{chipset:3}),{region});
        start(bus,0x02,view); // 839 DSP cycles after the last input word
        bus.clock.advance(ticks-1);
        assert.equal(bus.peek(sr),0);
        bus.clock.advance(1);
        assert.equal(bus.peek(sr),0x80);
        assert.deepEqual(receive(bus,4),[0,-171,911,-612]);
    }
});

test("signed arithmetic, rounding variants, angle endpoints and rotation order", () => {
    const {bus} = machine();
    check(bus,0x00,[-24576,16384],[-12288]);
    check(bus,0x20,[32767,32767],[32767]);
    check(bus,0x10,[12345,-2],[21744,4]);
    check(bus,0x10,[-16384,0],[-16384,2]);
    check(bus,0x10,[0,0],[32767,47]);
    check(bus,0x04,[-8192,30000],[-21213,21212]);
    check(bus,0x04,[-32768,16384],[0,-16384]);
    check(bus,0x08,[333,-290,991],[-5156,35]);
    check(bus,0x18,[129,298,555,770],[-6]);
    check(bus,0x38,[129,298,555,770],[-5]);
    check(bus,0x28,[300,400,0],[499]);
    check(bus,0x0c,[1234,-3210,1098],[-3060,1469]);
    check(bus,0x1c,[12500,1800,-2604,4096,7020,9328],[6308,-3833,9928]);
    check(bus,0x14,[1500,2000,-8000,-61,34,18],[1479,2066,-7969]);
});

test("three independent matrices survive a slot restore and clear on reset", () => {
    const s = machine();
    const v = [23,765,-344];
    start(s.bus,0x01,[29990,3328,9000,-7000]);
    start(s.bus,0x11,[0,0,0,0]);
    start(s.bus,0x21,[29990,3328,9000,-7000]);
    const restored = loadState(s,saveState(s));
    check(restored.bus,0x03,v,[53,372,67]);
    check(restored.bus,0x13,v,[0,0,0]);
    check(restored.bus,0x2d,v,[-186,245,-231]);
    check(restored.bus,0x2b,v,[-185]);
    restored.reset();
    check(restored.bus,0x03,v,[0,0,0]);
});

test("camera projection, screen-to-ground target, horizon and extreme axis alignment", () => {
    const {bus} = machine();
    check(bus,0x02,view,[0,-171,911,-612]);
    check(bus,0x06,[100,200,0],[0,239,96]);
    check(bus,0x0e,[-20,42],[561,-263]);
    check(bus,0x02,[674,4524,277,32,256,0,14830],[8,-46,674,2989]);
    check(bus,0x06,[547,120,103],[-8,-29,14]);
    check(bus,0x02,[-32767,0,7403,239,272,2,0],[0,-32767,-32767,0]);
    check(bus,0x06,[16384,-1,16384],[-1531,0,-8]);
});

test("continuous raster preserves row, repeat deadline and both stop sequences", () => {
    const s = machine();
    check(s.bus,0x02,view,[0,-171,911,-612]);
    check(s.bus,0x0a,[-35],[1470,-2647,1470,2646]);
    const slot = saveState(s);
    assert.equal(slot[4],2);
    const copy = loadState(s,slot);
    for (const [bus,stop] of [[s.bus,0x8000],[copy.bus,0x8080]]) {
        bus.clock.advance(561); // repeat takes 566 ticks, four elapsed on read
        assert.equal(bus.peek(sr),0);
        bus.clock.advance(1);
        assert.equal(bus.peek(sr),0x80);
        assert.deepEqual(receive(bus,4),[1457,-2624,1457,2623]);
        assert.deepEqual(receive(bus,3),[1444,-2601,1444]);
        send(bus,stop);
        check(bus,0x06,[100,200,0],[0,239,96]);
    }
    assert.deepEqual(saveState(copy),saveState(s));
});

test("slots preserve partial input and output words and reject a mismatched version", () => {
    const s = machine();
    start(s.bus,0,[0x4000]);
    wait(s.bus);
    s.bus.write(dr,0x34);
    const input = saveState(s);
    const r = loadState(s,input);
    r.bus.write(dr+1,0x12);
    wait(r.bus);
    assert.equal(r.bus.read(dr),0x1a);
    const output = saveState(r);
    const resumed = loadState(r,output);
    assert.equal(resumed.bus.read(dr+1),9);
    output[4] = 1;
    assert.throws(() => loadState(s,output), /version/);
    assert.deepEqual(saveState(s),input);
});

test("HiROM DSP-1 leaves mirrored battery RAM separate, including across copier headers", () => {
    const options = {chipset:5,ramCode:1,mapByte:0x31};
    const s = new Snes(probe("HiROM",options));
    s.bus.write(0x206000,0x5a);
    s.bus.write(0x006000,0x02);
    assert.equal(s.bus.peek(0xa06800),0x5a);
    const battery = saveBattery(s);
    assert.equal(battery[4],1);
    const copy = new Snes(probe("HiROM",{...options,prefix:true}));
    loadBattery(copy,battery);
    assert.equal(copy.bus.peek(0x206000),0x5a);
    assert.equal(copy.bus.peek(0x007000),0x84);
    const restored = loadState(copy,saveState(s));
    assert.equal(restored.bus.peek(0x007000),0);
    restored.reset();
    assert.equal(restored.bus.peek(0x007000),0x84);
    assert.equal(restored.bus.peek(0x206000),0x5a);
});

test("DMA reads both bytes of the DSP-1 result through one fixed A-bus address", () => {
    const {bus} = machine();
    start(bus,0,[0x4000,0x2468]);
    bus.write(0x2121,0);
    [8,0x22,0,0x80,0x30,2,0].forEach((byte,i) => bus.write(0x4300+i,byte));
    bus.write(0x420b,1);
    bus.idle();
    bus.idle();
    assert.equal(bus.ppu.cgram[0],0x1234);
    wait(bus);
    assert.equal(bus.peek(sr),0x84);
});

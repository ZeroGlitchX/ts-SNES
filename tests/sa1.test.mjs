import { test } from "node:test";
import assert from "node:assert/strict";
import { Trace } from "../dist/bus.js";
import { Snes } from "../dist/snes.js";
import { saveState, loadState, saveBattery, loadBattery } from "../dist/state.js";
import { probe, sa1Probe } from "./probe.mjs";

const image = (opts = {}) => probe("LoROM",{mapByte:0x23,chipset:0x35,ramCode:5,...opts});
function board(bytes = image()) {
    const m = new Snes(bytes), {bus} = m, sa = m.cartridge.sa1;
    // Issue one cartridge-side bus access while the processor is held.
    function cycle(addr,value) {
        const result = value === undefined ? sa.read(addr) : sa.write(addr,value);
        bus.clock.advance(sa.ticks-bus.ticks);
        return result;
    }
    const word = (addr,value) => { cycle(addr,value); cycle(addr+1,value>>8); };
    return {m,bus,sa,cycle,word};
}

test("SA-1 decoding requires matching map, cartridge type and BW-RAM size", () => {
    for (const [chipset,battery] of [[0x34,false],[0x35,true]]) {
        const {m} = board(image({chipset,ramCode:8}));
        assert.equal(m.cartridge.chip,"SA-1");
        assert.equal(m.cartridge.battery,battery);
        assert.equal(m.cartridge.ramSize,262144);
    }
    for (const options of [{mapByte:0x20},{chipset:2},{ramCode:0},{ramCode:9}]) {
        assert.throws(() => board(image(options)), /SA-1/);
    }
});

test("host releases SA-1, sleeps, handles its IRQ and displays a shared product", () => {
    const trace = new Trace(2,e => e.kind === "irq");
    const m = new Snes(sa1Probe(),{trace});
    m.runField();
    assert.ok(m.cartridge.sa1.cpu.stopped);
    assert.equal(m.bus.peek(0),0x85);
    assert.equal(m.bus.peek(0x400000),21);
    assert.equal(m.bus.peek(0x2300),5);
    assert.equal(m.bus.irqLine,false);
    assert.equal(trace.events.length,1);
    assert.equal(m.runField().pixels[0],21);
    const battery = saveBattery(m), copy = new Snes(sa1Probe(true));
    loadBattery(copy,battery);
    assert.equal(copy.bus.peek(0x6000),21);
    assert.equal(copy.bus.peek(0x3000),0);
    copy.reset();
    assert.equal(copy.bus.peek(0x6000),21);
});

test("Super MMC maps independent linear and paired half-bank ROM windows on both buses", () => {
    const bytes = image({size:8<<20});
    for (let i=0;i<8;i++) bytes[(i<<20)+1] = i;
    const {bus,cycle} = board(bytes);
    for (let group=0;group<4;group++) {
        const hi = 0xc00001+(group<<20);
        const lo = [0x008001,0x208001,0x808001,0xa08001][group];
        assert.equal(bus.peek(hi),group);
        assert.equal(bus.peek(lo),group);
        bus.write(0x2220+group,group+4);
        assert.equal(bus.peek(hi),group+4);
        assert.equal(bus.peek(lo),group);
        bus.write(0x802220+group,0x84+group);
        assert.equal(bus.peek(lo),group+4);
        assert.equal(cycle(lo),group+4);
        assert.equal(cycle(hi),group+4);
    }
});

test("separate I-RAM page masks and BW-RAM banks protect writes and retain open bus", () => {
    const {bus,cycle} = board();
    bus.write(0x3000,7);
    assert.equal(bus.peek(0x3000),0);
    bus.write(0x2229,1);
    bus.write(0x803000,9);
    cycle(0,10);
    assert.equal(cycle(0x3000),9);
    cycle(0x222a,2);
    cycle(0x100,11);
    assert.equal(bus.peek(0x3100),11);
    bus.write(0x2228,0);
    bus.write(0x4000ff,33);
    bus.write(0x400100,44);
    assert.equal(bus.peek(0x4000ff),0);
    assert.equal(bus.peek(0x400100),44);
    bus.write(0x2226,128);
    bus.write(0x2224,2);
    bus.write(0x6000,55);
    assert.equal(cycle(0x404000),55);
    assert.equal(cycle(0x6000),0);
    cycle(0x2225,2);
    assert.equal(cycle(0x6000),55);
    bus.write(0x222a,0x5b);
    assert.equal(bus.peek(0x2301),0x5b);
    assert.equal(bus.peek(0x230e),0x5b);
});

test("bitmap windows update individual packed fields across both depths", () => {
    const {bus,cycle} = board();
    cycle(0x2227,128);
    cycle(0x600000,5);
    cycle(0x600001,0x1a);
    assert.equal(bus.peek(0x400000),0xa5);
    cycle(0x223f,128);
    cycle(0x2225,128);
    for (let i=0;i<4;i++) cycle(0x6000+i,i);
    assert.equal(bus.peek(0x6000),0xe4);
    for (let i=0;i<4;i++) assert.equal(cycle(0x600000+i),i);
});

test("message flags survive masking, use independent acknowledgements and switch native vectors", () => {
    const {bus,sa,cycle,word} = board();
    word(0x220c,0x1234);
    word(0x220e,0x5678);
    cycle(0x2209,0xdd);
    assert.equal(bus.peek(0x2300),0xdd);
    assert.equal(bus.irqLine,false);
    bus.write(0x2201,128);
    assert.equal(bus.irqLine,true);
    assert.deepEqual([0xffea,0xffeb,0xffee,0xffef].map(a=>bus.peek(a)),[52,18,120,86]);
    bus.io.irq = true;
    bus.write(0x2202,128);
    assert.equal(bus.peek(0x2300),0x5d);
    assert.equal(bus.irqLine,true);
    bus.io.irq = false;
    assert.equal(bus.irqLine,false);
    bus.write(0x2200,0xb6);
    assert.equal(cycle(0x2301),0x96);
    cycle(0x220a,0x90);
    assert.ok(sa.nmiPending && sa.irqLine);
    cycle(0x220b,0x10);
    assert.ok(!sa.nmiPending && sa.irqLine);
    cycle(0x220b,128);
    assert.equal(cycle(0x2301),6);
});

test("SA-1 takes NMI and IRQ through its own vectors, including WAI and host hold", () => {
    const {bus,sa} = board();
    bus.write(0x2229,255);
    const install = (reg,addr,code) => {
        bus.write(reg,addr);
        bus.write(reg+1,addr>>8);
        code.forEach((byte,i)=>bus.write(0x3000+addr+i,byte));
    };
    install(0x2203,0,[0xa9,255,0x8d,0x2a,0x22,0xa9,0x90,0x8d,10,0x22,0x58,0xcb,0x80,0xfd]);
    install(0x2205,0x40,[0xa9,16,0x8d,11,0x22,0xe6,0x70,0x40]);
    install(0x2207,0x50,[0xa9,128,0x8d,11,0x22,0xe6,0x71,0x40]);
    bus.write(0x2200,64);
    bus.clock.advance(100);
    assert.equal(sa.cpu.pc,0);
    bus.write(0x2200,0);
    bus.clock.advance(100);
    assert.ok(sa.cpu.waiting);
    for (const signal of [16,128]) {
        bus.write(0x2200,signal);
        bus.clock.advance(200);
        assert.ok(sa.cpu.waiting);
        assert.equal(bus.peek(signal === 16 ? 0x3070 : 0x3071),1);
    }
});

test("signed multiplication, signed/unsigned division and 40-bit accumulation have distinct deadlines", () => {
    const {bus,cycle,word} = board();
    const param = (a,b) => { word(0x2251,a); word(0x2253,b); };
    const result = () => Array.from({length:5},(_,i) => cycle(0x2306+i));
    param(-12,3);
    bus.clock.advance(4);
    assert.equal(cycle(0x2306),0);
    bus.clock.advance(2);
    assert.deepEqual(result(),[220,255,255,255,0]);
    cycle(0x2250,1);
    param(-7,3);
    bus.clock.advance(10);
    assert.deepEqual(result(),[253,255,2,0,0]);
    param(-32768,0);
    bus.clock.advance(10);
    assert.deepEqual(result(),[1,0,0,128,0]);
    cycle(0x2250,3);
    param(-3,7);
    bus.clock.advance(8);
    assert.equal(cycle(0x2306),0);
    assert.deepEqual(result(),[235,255,255,255,255]);
    word(0x2253,-7);
    bus.clock.advance(12);
    assert.deepEqual(result(),[0,0,0,0,0]);
    cycle(0x2250,2);
    for (let i=0;i<512;i++) {
        param(-32768,-32768);
        bus.clock.advance(12);
    }
    assert.deepEqual(result(),[0,0,0,0,128]);
    assert.equal(cycle(0x230b),128);
});

test("bit stream reads use the projected ROM, even start, manual shifts and high-byte auto advance", () => {
    const bytes = image({size:2<<20});
    bytes.set([0x21,0x43,0x65,0x87,0xa9],0x100000);
    const {bus,cycle,word} = board(bytes);
    bus.write(0x2220,0x81);
    word(0x2259,0x8001);
    cycle(0x225b,0);
    const get = () => cycle(0x230c) | cycle(0x230d)<<8;
    assert.equal(get(),0x4321);
    cycle(0x2258,4);
    assert.equal(get(),0x5432);
    assert.equal(get(),0x5432);
    cycle(0x2258,128);
    assert.equal(cycle(0x230c),0x32);
    assert.equal(get(),0x5432);
    assert.equal(get(),0x9876);
});

test("H/V and linear timers latch both counters and signal an independently cleared IRQ", () => {
    for (const [mode,span] of [[0,1364],[128,2048]]) {
        const {bus,sa,cycle,word} = board();
        word(0x2212,20);
        word(0x2214,1);
        cycle(0x220a,64);
        cycle(0x2210,mode|3);
        cycle(0x2211,0);
        bus.clock.advance(span+79);
        assert.equal(sa.irqLine,false);
        bus.clock.advance(1);
        assert.equal(sa.irqLine,true);
        assert.equal(cycle(0x2302),20);
        bus.clock.advance(span);
        assert.equal(cycle(0x2304),1);
        assert.equal(cycle(0x2301),64);
        cycle(0x220b,64);
        assert.equal(sa.irqLine,false);
    }
});

test("collisions delay access only on the same shared device", () => {
    const {bus,sa,cycle} = board();
    for (const [addr,normal,conflict] of [[0xc00000,2,4],[0x3000,2,6],[0x400000,4,8]]) {
        let start = bus.ticks;
        sa.occupy(0x7e1000,8);
        cycle(addr);
        assert.equal(bus.ticks-start,normal);
        start = bus.ticks;
        sa.occupy(addr,8);
        cycle(addr);
        assert.equal(bus.ticks-start,conflict);
    }
});

test("DMA crosses a byte boundary, preserves progress in slots and fires on the final byte", () => {
    const bytes = image();
    bytes.set([11,22,33,44],0xfe);
    const {m,bus,cycle,word,sa} = board(bytes);
    cycle(0x220a,32);
    cycle(0x2230,0xc0);
    word(0x2238,4);
    word(0x2232,0x80fe);
    cycle(0x2234,0);
    word(0x2235,0xfe);
    bus.clock.advance(3);
    assert.equal(bus.peek(0x30fe),11);
    assert.equal(bus.peek(0x30ff),0);
    const data = saveState(m);
    assert.equal(data[4],4);
    const copy = loadState(m,data);
    bus.clock.advance(4);
    assert.equal(sa.irqLine,false);
    bus.clock.advance(1);
    assert.equal(sa.irqLine,true);
    copy.bus.clock.advance(5);
    assert.deepEqual(saveState(copy),saveState(m));
    assert.deepEqual([0xfe,0xff,0x100,0x101].map(a=>bus.peek(0x3000+a)),[11,22,33,44]);
    cycle(0x220b,32);
    assert.equal(sa.irqLine,false);
    cycle(0x2230,0xc6); // I-RAM to BW-RAM
    word(0x2238,4);
    word(0x2232,0xfe);
    word(0x2235,30);
    cycle(0x2237,0);
    bus.clock.advance(16);
    assert.equal(bus.peek(0x400021),44);
    cycle(0x2230,0xc1); // BW-RAM to I-RAM
    word(0x2238,4);
    word(0x2232,30);
    word(0x2235,0x400);
    bus.clock.advance(16);
    assert.equal(bus.peek(0x3400),11);
    assert.equal(bus.peek(0x3403),44);
});

test("type 1 conversion provides packed BW-RAM to host DMA as SNES bitplanes", () => {
    const {bus,cycle,word} = board();
    bus.write(0x2226,128);
    bus.write(0x400000,0x21);
    bus.write(0x400001,0x84);
    bus.write(0x400008,0x31);
    cycle(0x2230,0xb0);
    cycle(0x2231,5); // 4 bpp, two tiles across
    cycle(0x2234,0x40);
    word(0x2235,0x100);
    bus.write(0x2201,32);
    assert.ok(bus.irqLine);
    assert.equal(bus.peek(0x400000),128);
    assert.equal(bus.peek(0x3100),0);
    assert.deepEqual([0,1,2,3,16,17].map(n=>bus.dmaRead(0x400000+n)),[128,64,192,64,32,16]);
    assert.equal(bus.peek(0x3100),128);
    bus.write(0x2202,32);
    bus.write(0x2231,128);
    assert.equal(bus.irqLine,false);
    assert.equal(bus.peek(0x400000),0x21);
});

test("type 2 conversion alternates pixel register files and advances to the second tile", () => {
    for (const [mode,depth] of [[0,8],[1,4],[2,2]]) {
        const {bus,cycle} = board();
        cycle(0x2230,0xa0);
        cycle(0x2231,mode);
        for (let row=0;row<=8;row++) {
            for (let i=0;i<8;i++) cycle(0x2240+8*(row&1)+i,i===row%8 ? 255 : 0);
        }
        for (let p=0;p<depth;p++) {
            const base = 0x3000+(p>>1)*16+(p&1);
            assert.equal(bus.peek(base),128);
            assert.equal(bus.peek(base+2),64);
            assert.equal(bus.peek(base+14),1);
            assert.equal(bus.peek(base+8*depth),128);
        }
    }
});

test("a pending cartridge CPU store commits at its bus time across snapshot restore", () => {
    const {m,bus} = board();
    bus.write(0x2229,1);
    [0xa9,0x8f,0x8d,9,0x22,0xdb].forEach((v,i)=>bus.write(0x3000+i,v));
    bus.write(0x2200,0);
    bus.clock.advance(11);
    assert.equal(bus.peek(0x2300),0);
    const slot = saveState(m);
    const copy = loadState(m,slot);
    for (const s of [m,copy]) {
        s.bus.clock.advance(1);
        assert.equal(s.bus.peek(0x2300),0x8f);
    }
    assert.deepEqual(saveState(m),saveState(copy));
    slot[4] = 3;
    assert.throws(()=>loadState(m,slot),/version/);
});

test("DPrio selects concurrent or blocking RAM transfer, but ROM always stalls the SA-1", () => {
    for (const mode of [0x81,0xc1,0x80]) {
        const {bus,cycle,word,sa} = board(image({code:[0xe8,0x80,0xfd]}));
        bus.write(0x2204,0x80);
        cycle(0x2230,mode);
        word(0x2238,64);
        word(0x2232,0x8000);
        word(0x2235,0x200);
        bus.write(0x2200,0);
        bus.clock.advance(70);
        assert.equal(sa.cpu.x > 0,mode === 0x81);
        assert.equal(sa.irqLine,false);
        bus.clock.advance(256);
        assert.ok(sa.cpu.x > 0);
        assert.equal(bus.peek(0x3200),mode === 0x80 ? 0xe8 : 0);
    }
});

test("ROM to BW-RAM takes four master ticks per byte and is visible through the bank window", () => {
    const bytes = image();
    bytes.set([0x77,0x88],0x100);
    const {bus,cycle,word,sa} = board(bytes);
    cycle(0x220a,32);
    cycle(0x2230,0x84);
    word(0x2238,2);
    word(0x2232,0x8100);
    word(0x2235,0);
    cycle(0x2237,0x40);
    bus.clock.advance(3);
    assert.equal(bus.peek(0x6000),0);
    bus.clock.advance(1);
    assert.equal(bus.peek(0x6000),0x77);
    assert.equal(bus.peek(0x6001),0);
    assert.equal(sa.irqLine,false);
    bus.clock.advance(4);
    assert.equal(bus.peek(0x6001),0x88);
    assert.equal(sa.irqLine,true);
});

test("an irregular host schedule preserves SA-1 CPU, shared data, counters and pending stores", () => {
    // INC abs, BRA to the first instruction. The SA-1 runs from ROM.
    const bytes = image({code:[0xee,0x00,0x60,0x80,0xfb]});
    const {bus,m} = board(bytes);
    bus.write(0x2226,128);
    bus.write(0x2204,128);
    bus.write(0x2200,0);
    const other = loadState(m,saveState(m));
    bus.clock.advance(2000);
    for (let i=0;i<200;i++) {
        other.bus.clock.advance(3);
        other.bus.clock.advance(7);
    }
    assert.ok(bus.peek(0x6000));
    assert.ok(Buffer.from(saveState(m)).equals(saveState(other)));
});

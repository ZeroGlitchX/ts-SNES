import assert from "node:assert/strict";
import { test } from "node:test";
import { Timing } from "../dist/timing.js";
import { Trace } from "../dist/bus.js";
import { Snes } from "../dist/snes.js";
import { probe } from "./probe.mjs";

const vblank = 225 * 1364, start = vblank + 298;
const word = (bus, addr) => bus.peek(addr) | (bus.peek(addr+1) << 8);
const machine = () => new Snes(probe(), {trace: new Trace()});

test("two NTSC fields maintain exact beam and sound phases under arbitrary chunking", () => {
    for (const increments of [[714732],[1],[13,512,2049,7,991]]) {
        const fields = [];
        const c = new Timing(event => { if (event === "field") fields.push(c.ticks); });
        for (let i=0;c.ticks<714732;i++) c.advance(Math.min(714732-c.ticks,increments[i%increments.length]));
        assert.deepEqual(fields,[357368,714732]);
        assert.deepEqual([c.field,c.line,c.h,c.soundCycles,c.soundPhase,c.samples,c.soundCycles%32],
            [0,0,0,34077,24999,1064,29]);
    }
});

test("long dots, short line, overscan and interlace change the correct beam boundaries", () => {
    const c = new Timing(()=>{});
    for (const [tick,dot] of [[1292,323],[1297,323],[1298,324],[1310,327],[1315,327],[1316,328],[1363,339]]) {
        c.advance(tick-c.ticks);
        assert.equal(c.dot,dot,"tick "+tick);
    }
    c.advance(357368+240*1364+1296-c.ticks);
    assert.equal(c.dot,324);
    c.advance(64);
    assert.deepEqual([c.line,c.h],[241,0]);
    const {bus} = machine();
    bus.write(0x2133,5);
    bus.clock.advance(vblank-bus.ticks);
    assert.equal(bus.peek(0x4212)&128,0);
    bus.clock.advance(15*1364);
    assert.equal(bus.peek(0x4212)&128,128);
    bus.clock.advance(23*1364);
    assert.deepEqual([bus.clock.field,bus.clock.line,bus.clock.h],[1,0,0]);
});

test("MEMSEL changes only eligible mirrors and refresh stalls the CPU inside a line", () => {
    const image = probe();
    image[0x7fd5] = 0x30;
    const {bus,cartridge} = new Snes(image,{trace:new Trace()});
    assert.equal(cartridge.header.speed,"FastROM");
    const accesses = [];
    for (const fast of [0,1]) {
        bus.write(0x420d,fast);
        for (const addr of [0x008000,0x808000,0xc00000,0x7e8000]) {
            const begin = bus.ticks;
            const value = bus.read(addr);
            if (addr !== 0x7e8000) assert.equal(value,0x78);
            accesses.push(bus.ticks-begin);
        }
    }
    assert.deepEqual(accesses,[8,8,8,8,8,6,6,8]);
    for (const tick of [538,1364+534,2728+538]) {
        bus.clock.advance(tick-2-bus.ticks);
        bus.idle();
        assert.equal(bus.ticks,tick+44,"refresh tick "+tick);
    }
});

test("5A22 math progresses over CPU cycles of different lengths and handles division by zero", () => {
    const {bus} = machine();
    bus.write(0x4202,0xff);
    bus.write(0x4203,0x81);
    for (let i=0;i<7;i++) bus.read(i%2 ? 0x4016 : 0x8000);
    assert.equal(word(bus,0x4216),127*129);
    bus.idle();
    assert.equal(word(bus,0x4216),255*129);
    for (const divisor of [13,0]) {
        bus.write(0x4204,0x67);
        bus.write(0x4205,0x45);
        bus.write(0x4206,divisor);
        for (let i=0;i<16;i++) bus.idle();
        assert.equal(word(bus,0x4214),divisor ? Math.floor(0x4567/13) : 65535);
        assert.equal(word(bus,0x4216),divisor ? 0x4567%13 : 0x4567);
    }
});

test("NMI status, late enable, CPU recognition and read acknowledgement are distinct", () => {
    const image = probe("LoROM",{code:[0xcb,0xea]});
    image.writeUInt16LE(0x8100,0x7ffa);
    const {bus,cpu} = new Snes(image,{trace:new Trace()});
    cpu.step();
    bus.clock.advance(vblank-bus.ticks);
    assert.equal(bus.peek(0x4212)&128,128);
    assert.equal(bus.peek(0x4210)&128,0);
    bus.clock.advance(2);
    assert.equal(bus.peek(0x4210)&0x8f,0x82);
    assert.equal(bus.nmiPending,false);
    bus.write(0x4200,128);
    assert.equal(bus.read(0x4210)&128,128);
    assert.equal(bus.read(0x4210)&128,0);
    assert.equal(bus.nmiPending,true);
    cpu.step();
    assert.equal(cpu.address,0x8100);
    assert.equal(bus.nmiPending,false);
    assert.equal(bus.peek(0x1fd)&16,0);
    assert.deepEqual(bus.trace.events.filter(e=>e.kind==="nmi-line").map(e=>e.tick),[vblank+2]);
});

test("H, V and combined timers latch, clear on TIMEUP read and wake WAI", () => {
    for (const [mode,at] of [[16,214],[32,2738],[48,2942]]) {
        const image = probe("LoROM",{code:[0x58,0xcb]});
        image.writeUInt16LE(0x8300,0x7ffe);
        const {bus,cpu} = new Snes(image,{trace:new Trace()});
        for (const [reg,value] of [[7,50],[8,0],[9,2],[10,0],[0,mode]]) bus.write(0x4200+reg,value);
        cpu.step();
        cpu.step();
        bus.clock.advance(at-1-bus.ticks);
        assert.equal(bus.peek(0x4211)&128,0);
        bus.clock.advance(1);
        assert.equal(bus.peek(0x4211)&128,128,"IRQ tick "+at);
        cpu.step();
        assert.equal(cpu.address,0x8300);
        assert.equal(bus.read(0x4211)&128,128);
        assert.equal(bus.read(0x4211)&128,0);
        assert.equal(bus.trace.events.find(e=>e.kind==="irq-line").tick,at);
    }
});

test("two manual controllers latch at strobe release, shift MSB first and ignore peeks", () => {
    const snes = machine(), {bus} = snes;
    snes.setPad(1,0xa35f);
    snes.setPad(2,0x58a0);
    bus.write(0x4016,1);
    assert.equal(bus.read(0x4016)&1,1);
    assert.equal(bus.read(0x4016)&1,1);
    bus.write(0x4016,0);
    snes.setPad(1,0);
    for (const [addr,bits] of [[0x4016,0xa350],[0x4017,0x58a0]]) {
        let result = 0;
        for (let i=0;i<16;i++) {
            const peek = bus.peek(addr)&1, actual = bus.read(addr)&1;
            assert.equal(actual,peek);
            result = (result<<1) | actual;
        }
        assert.equal(result,bits);
        assert.equal(bus.read(addr)&1,1);
    }
});

test("automatic polling starts after VBlank and holds busy exactly 4224 ticks under different input schedules", () => {
    for (const step of [1,53,30000]) {
        const snes = machine(), {bus} = snes;
        const to = tick => { while (bus.ticks<tick) bus.clock.advance(Math.min(step,tick-bus.ticks)); };
        bus.write(0x4200,1);
        to(vblank);
        assert.equal(bus.peek(0x4212)&129,128);
        to(start-1);
        assert.equal(bus.peek(0x4212)&1,0);
        to(start);
        assert.equal(bus.peek(0x4212)&1,1);
        to(start+100);
        snes.setPad(1,0x8ac0);
        snes.setPad(2,0x4410);
        to(start+200);
        snes.setPad(1,0);
        to(start+256);
        assert.equal(word(bus,0x4218),1);
        to(start+4223);
        assert.equal(bus.peek(0x4212)&1,1);
        to(start+4224);
        assert.equal(bus.peek(0x4212)&1,0);
        assert.deepEqual([0,2,4,6].map(i=>word(bus,0x4218+i)),[0x8ac0,0x4410,0,0]);
        assert.equal(bus.trace.events.filter(e=>e.kind==="joy").at(-1).tick,start+4224);
    }
});

test("a late horizontal comparison crossing the line repeats on the next line", () => {
    const {bus} = machine();
    bus.write(0x4207,83);
    bus.write(0x4208,1);
    bus.write(0x4200,16);
    bus.clock.advance(4200);
    assert.deepEqual(bus.trace.events.filter(e=>e.kind==="irq-line").map(e=>e.tick),[1370,2734,4098]);
});

test("SLHV captures dot and line at read sample, and STAT78 resets alternating reads", () => {
    const {bus} = machine();
    bus.clock.advance(257*1364+1198-bus.ticks);
    bus.read(0x2137);
    assert.equal(bus.peek(0x213f)&64,64);
    assert.equal(bus.read(0x213c),44);
    assert.equal(bus.read(0x213c)&1,1);
    assert.equal(bus.read(0x213d),1);
    assert.equal(bus.read(0x213d)&1,1);
    bus.read(0x213c);
    assert.equal(bus.read(0x213f)&0x4f,0x43);
    assert.equal(bus.peek(0x213f)&64,0);
    assert.equal(bus.read(0x213c),44);
});

test("country profile selects the NTSC or PAL beam, STAT78 and independent sound clock", () => {
    for (const [country,region,ticks] of [[0,"NTSC-J",714732],[1,"NTSC-U",714732],
        [2,"PAL",851136],[17,"PAL",851136]]) {
        const m = new Snes(probe("LoROM",{region:country}));
        const {clock} = m.bus;
        assert.equal(clock.region,region);
        assert.equal(m.bus.peek(0x213f)&16,region === "PAL" ? 16 : 0);
        m.setPad(1,0x8450);
        m.setPad(2,0x2180);
        m.bus.write(0x4200,1);
        clock.advance(ticks - clock.ticks);
        assert.deepEqual([clock.fields,clock.line,clock.h],[2,0,0]);
        assert.equal(clock.soundCycles,Math.floor(ticks*1024000/clock.masterHz));
        assert.equal(m.bus.smp.cycles,clock.soundCycles);
        assert.equal(word(m.bus,0x4218),0x8450);
        assert.equal(word(m.bus,0x421a),0x2180);
    }
});

test("PAL interlace adds the extra line to the even field and stretches odd line 311", () => {
    const c = new Timing(()=>{},undefined,"PAL");
    c.interlace = true;
    c.advance(313*1364);
    assert.deepEqual([c.fields,c.line,c.h],[1,0,0]);
    c.advance(311*1364+1367);
    assert.deepEqual([c.line,c.dot],[311,340]);
    c.advance(1);
    assert.deepEqual([c.fields,c.line,c.h],[2,0,0]);
    assert.equal(c.ticks,625*1364+4);
});

test("PAL timing runs a full second of audio without rounding drift under irregular advances", () => {
    const c = new Timing(()=>{},undefined,"PAL");
    while (c.ticks < 21281370) c.advance(Math.min(21281370-c.ticks,12347));
    assert.deepEqual([c.soundCycles,c.soundPhase,c.samples],[1024000,0,32000]);
    assert.equal(c.fields,50);
});

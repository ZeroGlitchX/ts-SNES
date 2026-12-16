import { test } from "node:test";
import assert from "node:assert/strict";
import { Snes } from "../dist/snes.js";
import { Trace } from "../dist/bus.js";
import { loadBattery, loadState, saveBattery, saveState } from "../dist/state.js";
import { probe, gsuProbe } from "./probe.mjs";

function machine(program = [], options = {}) {
    const code = [0x78,0x80,0xfe];
    while (code.length < 256) code.push(1);
    code.push(...program,0,1);
    return new Snes(probe("LoROM",{chipset:0x13,code,...options}));
}
const reg = (bus,n) => bus.peek(0x3000+n*2) | (bus.peek(0x3001+n*2)<<8);
function set(bus,n,v) {
    bus.write(0x3000+n*2,v);
    bus.write(0x3001+n*2,v>>8);
}
function start(bus,mode = 0x18,pc = 0x8100) {
    bus.write(0x303a,mode);
    set(bus,15,pc);
}
function finish(bus) {
    bus.clock.advance(4096);
    assert.equal(bus.peek(0x3030)&32,0,"GSU still running");
}
function run(code,mode) {
    const {bus} = machine(code);
    start(bus,mode);
    finish(bus);
    return bus;
}

test("Super FX boards use expansion RAM, high ROM mirrors and normalized battery identity", () => {
    const early = machine();
    assert.equal(early.cartridge.ramSize,32768);
    assert.equal(early.cartridge.battery,false);
    assert.equal(early.bus.peek(0x400000),0x78);
    assert.equal(early.bus.peek(0xc00000),0x78);
    early.bus.write(0x700110,0x5a);
    assert.equal(early.bus.peek(0x806110),0x5a);
    assert.equal(early.bus.peek(0x708110),0x5a);
    for (const [chipset,expansion] of [[0x15,5],[0x1a,6]]) {
        const opts = {chipset,maker:0x33,expansion};
        const s = machine([],opts);
        assert.equal(s.cartridge.ramSize,1024<<expansion);
        s.bus.write(0x6000,0xa1);
        s.bus.write(0x708000,0x77);
        const battery = saveBattery(s);
        assert.equal(battery[4],1);
        const copy = machine([],{...opts,prefix:true});
        loadBattery(copy,battery);
        assert.equal(copy.bus.peek(0x700000),expansion===5 ? 0x77 : 0xa1);
        copy.reset();
        assert.equal(copy.bus.peek(0x708000),0x77);
    }
    assert.throws(() => machine([],{maker:0x33,expansion:12}),/memory layout/);
    assert.throws(() => machine([],{size:0x400000}),/Super FX/);
    assert.throws(() => new Snes(probe("HiROM",{chipset:0x13})),/Super FX/);
});

test("GO waits for grants, CPU sees fixed ROM vectors, blocked RAM and a read-to-clear IRQ", () => {
    const {bus} = machine([0xa0,0x5a]);
    bus.write(0x6000,23);
    start(bus,0);
    bus.clock.advance(100);
    assert.equal(bus.peek(0x803030),32);
    assert.equal(bus.peek(0x008000),0x78);
    bus.write(0x80303a,0x18);
    assert.equal(bus.peek(0x00ffea),8);
    assert.equal(bus.peek(0x00ffee),12);
    assert.equal(bus.peek(0x00ffef),1);
    bus.write(0x6000,0x99);
    assert.equal(bus.peek(0x700000),0x99); // open bus
    bus.clock.advance(15);
    assert.equal(bus.irqLine,false);
    bus.clock.advance(1);
    assert.equal(bus.irqLine,true);
    assert.equal(bus.peek(0x6000),23);
    assert.equal(reg(bus,0),0x5a);
    assert.equal(bus.peek(0x3031),0x80);
    assert.equal(bus.irqLine,true);
    assert.equal(bus.read(0x3031),0x80);
    assert.equal(bus.irqLine,false);
    assert.equal(bus.read(0x3031),0);
});

test("GSU STOP wakes a waiting 65C816 and its IRQ handler displays the plotted value", () => {
    const trace = new Trace(2,e => e.kind === "irq");
    const s = new Snes(gsuProbe(),{trace});
    s.runField();
    assert.equal(s.bus.peek(0),128);
    assert.equal(s.bus.peek(0x6000),128);
    assert.equal(s.bus.peek(0x6001),128);
    assert.equal(trace.events.length,1);
    assert.equal(trace.events[0].vector,0xfffe);
    assert.equal(s.bus.irqLine,false);
    assert.equal(s.runField().pixels[0],3);
});

test("a cache line becomes executable at byte 15, even without a ROM grant", () => {
    for (const fast of [0,1]) {
        const {bus} = machine();
        bus.write(0x3037,0x80);
        bus.write(0x3039,fast);
        bus.write(0x3100,0xd3); // INC R3
        bus.write(0x3101,0);
        start(bus,0,0);
        bus.clock.advance(96);
        assert.ok(bus.peek(0x3030)&32);
        bus.write(0x3030,0); // forced stop
        bus.write(0x80310f,1);
        start(bus,0,0);
        bus.clock.advance(3*(2-fast)-1);
        assert.ok(bus.peek(0x3030)&32);
        bus.clock.advance(1);
        assert.equal(reg(bus,3),1);
        assert.equal(bus.irqLine,false);
        start(bus,0,0);
        finish(bus);
        assert.equal(reg(bus,3),2);
    }
});

test("branch and loop execute the prefetched delay slot and preserve branch prefixes", () => {
    const bus = run([
        0xac,3,0xfd,5,0x81, // R12=3, R13=$8105
        0xd2,0x3c,0xd3,     // INC R2 / LOOP / INC R3
        0x14,0x3e,0x05,2,0x57,0xd5,0xd6 // TO R4 / ALT2 / BRA / ADD #7 / skipped / INC R6
    ]);
    assert.deepEqual([2,3,4,5,6,12].map(n => reg(bus,n)),[3,3,7,0,1,0]);
});

test("WITH, MOVES, signed byte loads, carry, overflow and compare flags", () => {
    const bus = run([0xf0,0xff,0x7f,0x3e,0x51,0x20,0x13,0x12,0x3d,0x52,0xa5,0x80,0x26,0xb5]);
    assert.equal(reg(bus,0),0x8000);
    assert.equal(reg(bus,3),0x8000);
    assert.equal(reg(bus,2),0x8000);
    assert.equal(reg(bus,6),0xff80);
    assert.equal(bus.peek(0x3030),0x18);
    const cmp = run([0xf0,0xff,0xff,0x3e,0x51,0x3f,0x51,0xa2,7,0x3f,0x62]);
    assert.equal(reg(cmp,0),2);
    assert.equal(cmp.peek(0x3030),8);
});

test("signed, unsigned and full-width multiply preserve low product and carry", () => {
    const bus = run([0xa0,0xfe,0xa6,3,0x11,0x86,0x12,0x3d,0x86,0x13,0x3d,0x9f]);
    assert.equal(reg(bus,1),0xfffa);
    assert.equal(reg(bus,2),762);
    assert.equal(reg(bus,3),65535);
    assert.equal(reg(bus,4),0xfffa);
    assert.equal(bus.peek(0x3030),12);
});

test("R14 reads ahead and GETB combines bytes without losing the selected source", () => {
    const bus = run([0xfe,0,0x80,0xef,0xde,0x11,0x3d,0xef,0x12,0x3f,0xef]);
    assert.equal(reg(bus,0),0x78);
    assert.equal(reg(bus,1),0x8078);
    assert.equal(reg(bus,2),0xff80);
    assert.equal(bus.peek(0x3030)&64,0);
});

test("odd word addresses, SBK, short addresses and RAMB select the correct byte lanes", () => {
    const {bus} = machine([
        0xf0,0x34,0x12,0xa1,3,0x31,0x12,0x41,0xd0,0x90,0x3d,0xa3,1,
        0xa4,1,0xb4,0x3e,0xdf,0x3e,0xf2,2,0
    ], {chipset:0x14,maker:0x33,expansion:7});
    start(bus);
    finish(bus);
    assert.equal(reg(bus,2),0x1234);
    assert.equal(reg(bus,3),0x3512);
    assert.equal(bus.peek(0x700002),0x12);
    assert.equal(bus.peek(0x700003),0x35);
    assert.equal(bus.peek(0x710002),0x34);
    assert.equal(bus.peek(0x710003),0x12);
    assert.equal(bus.peek(0x303c),1);
});

test("register writes share the low-byte latch across mirrors and save slots", () => {
    const s = machine();
    s.bus.write(0x3000,0x34);
    assert.equal(reg(s.bus,0),0);
    const restored = loadState(s,saveState(s));
    restored.bus.write(0x803043,0x12);
    assert.equal(reg(restored.bus,1),0x1234);
    assert.equal(reg(restored.bus,0),0);
    assert.equal(restored.bus.peek(0x302b),4);
});

test("CACHE fills a line in 16 bus cycles and rotates the CPU window around CBR", () => {
    const code = new Array(32).fill(1);
    code[31] = 2;
    code.push(0xa0,42,0,1);
    const {bus} = machine(code);
    start(bus,0x10,0x811f);
    bus.clock.advance(12 + 95);
    assert.ok(bus.peek(0x3030)&32);
    bus.clock.advance(1 + 4);
    assert.equal(bus.peek(0x3030)&32,0);
    assert.equal(reg(bus,0),42);
    assert.equal(bus.peek(0x303e),0x20);
    assert.equal(bus.peek(0x303f),0x81);
    assert.equal(bus.peek(0x3221),42);
    bus.write(0x3030,0);
    assert.equal(bus.peek(0x303f),0);
});

test("PLOT writes masked 2, 4 and 8 bpp screen rows, RPIX flushes and reads back", () => {
    // X=9 and Y=10 select the second tile in the second column.
    for (const [mode,depth,column] of [[0,2,16],[1,4,16],[6,4,20],[0x23,8,24]]) {
        const {bus} = machine([0xa0,0xad,0x4e,0x4c,0xe1,0x13,0x3d,0x4c]);
        bus.write(0x3038,2);
        set(bus,1,9);
        set(bus,2,10);
        const base = 0x700800 + (column+1)*8*depth + 4;
        const address = n => base + (n>>1)*16 + (n&1);
        for (let i=0;i<depth;i++) bus.write(address(i),0xff);
        start(bus,0x18 | mode);
        finish(bus);
        assert.equal(reg(bus,3),0xad & ((1<<depth)-1));
        for (let i=0;i<depth;i++) assert.equal(bus.peek(address(i)),0xad>>i&1 ? 255 : 0xbf);
    }
});

test("transparent pixels, alternating nibbles and object tile coordinates", () => {
    const {bus} = machine([
        0xa0,0x12,0x3d,0x4e, // CMODE object + dither
        0xa0,0x52,0x4e,0x4c,0x4c, // odd Y selects high nibble 5 first, then 2
        0xa0,0,0x4e,0x4c, // transparent, still increments X
        0x3d,0x4c
    ]);
    set(bus,1,136);
    set(bus,2,137);
    const base = 0x700000 + (512+256+16+1)*32 + 2;
    bus.write(base,0x20);
    start(bus,0x19);
    finish(bus);
    assert.equal(bus.peek(base),0xa0);
    assert.equal(bus.peek(base+1),0x40);
    assert.equal(bus.peek(base+16),0x80);
    assert.equal(reg(bus,1),139);
});

test("a partial plotted row stays cached across STOP and a restored slot", () => {
    const s = machine([0xa0,1,0x4e,0x4c,0,1,0x3d,0x4c,0,1]);
    start(s.bus);
    finish(s.bus);
    assert.equal(s.bus.peek(0x6000),0);
    const saved = saveState(s);
    assert.equal(saved[4],3);
    const copy = loadState(s,saved);
    for (const {bus} of [s,copy]) {
        assert.equal(bus.read(0x3031),0x80);
        start(bus,0x18,0x8106);
        finish(bus);
        assert.equal(bus.peek(0x6000),128);
    }
    assert.deepEqual(saveState(copy),saveState(s));
    saved[4] = 2;
    assert.throws(() => loadState(copy,saved),/version/);
});

test("mid-fetch, delayed writes and cache fills resume identically with split clock advances", () => {
    const code = [0xf0,0x34,0x12,0xa1,2,0x31,2,0x12,0x41,0x3e,0x53];
    for (const tick of [13,43,49,71,134]) {
        const s = machine(code);
        start(s.bus);
        s.bus.clock.advance(tick);
        const copy = loadState(s,saveState(s));
        s.bus.clock.advance(512);
        for (let i=0;i<512;i++) copy.bus.clock.advance(1);
        assert.equal(reg(copy.bus,2),0x1234);
        assert.equal(reg(copy.bus,0),0x1237);
        assert.equal(copy.bus.irqLine,true);
        assert.deepEqual(saveState(copy),saveState(s));
    }
});

test("changing SCMR can pause the GSU during an uncached transfer and resume it", () => {
    const {bus} = machine([0xa0,12,0xd0]);
    start(bus,0x10);
    bus.write(0x303a,0);
    bus.clock.advance(1024);
    assert.ok(bus.peek(0x3030)&32);
    bus.write(0x303a,0x10);
    finish(bus);
    assert.equal(reg(bus,0),13);
});

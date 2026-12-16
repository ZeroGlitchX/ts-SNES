import assert from "node:assert/strict";
import { test } from "node:test";
import { Trace } from "../dist/bus.js";
import { Snes } from "../dist/snes.js";
import { probe } from "./probe.mjs";

function fixture(code, vector = 0xfff4) {
    const image = probe("LoROM", {code});
    image.writeUInt16LE(0x8100, vector & 0x7fff);
    image[0x100] = 0x40; // RTI
    return new Snes(image, {trace: new Trace()});
}

test("all 256 opcodes have a bounded first step in both modes", () => {
    const snes = new Snes(probe());
    for (const emulation of [true,false]) for (let op = 0; op <= 255; op++) {
        const {cpu,bus} = snes;
        bus.write(0x7e4000,op);
        Object.assign(cpu,{emulation,p:emulation ? 0x34 : 4, pb:0x7e, pc:0x4000, s:0x1ff,
            a:0,x:0,y:0,db:0,d:0,waiting:false,stopped:false});
        const elapsed = snes.step();
        assert.ok(elapsed >= 12 && elapsed <= 160, "opcode $" + op.toString(16));
    }
});

test("COP and native BRK stack the return location, clear decimal and return by RTI", () => {
    for (const native of [false,true]) {
        const vector = native ? 0xffe6 : 0xfff4;
        const {cpu,bus} = fixture([native ? 0x00 : 0x02,0x55],vector);
        cpu.emulation = !native;
        cpu.p = native ? 8 : 0x38;
        cpu.pb = 0x80;
        assert.equal(cpu.step(),native ? 64 : 56);
        assert.deepEqual([cpu.address,cpu.p & 12],[0x8100,4]);
        assert.deepEqual(bus.trace.events.filter(e => e.kind === "write").map(e => e.value),
            native ? [0x80,0x80,2,8] : [0x80,2,0x38]);
        cpu.step();
        assert.deepEqual([cpu.address,cpu.p & 12,cpu.s],[native ? 0x808002 : 0x8002,8,0x1ff]);
    }
});

test("BCD carry, borrow, signed overflow and the hidden accumulator byte", () => {
    const {cpu} = fixture([0xf8,0x18,0xa9,0x49,0x69,0x51,0xe9,1,0xfb,
        0xc2,0x20,0xa9,0x99,0x99,0x18,0x69,1,0,0xe9,1,0]);
    cpu.a = 0x1200;
    for (let i=0;i<4;i++) cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0xc3],[0x1200,0x43]);
    cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0xc3],[0x1299,0x80]);
    for (let i=0;i<5;i++) cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0xc3],[0,3]);
    cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0xc3],[0x9999,0x80]);
});

test("direct-page pointer wraps only on an aligned emulation page", () => {
    for (const [d,offset,expected] of [[0x200,0xfe,0x11],[0x201,0xfd,0x22]]) {
        const {cpu,bus} = fixture([0xa1,offset]);
        cpu.d = d;
        cpu.x = 1;
        for (const [addr,value] of [[0x2ff,5],[0x200,4],[0x300,5],[0x405,0x11],[0x505,0x22]]) bus.write(addr,value);
        cpu.step();
        assert.equal(cpu.a,expected);
    }
});

test("16-bit read-modify-write stores high before low, while program fetch wraps inside PB", () => {
    const {cpu,bus} = fixture([0xee,0xff,0xff]);
    cpu.emulation = false;
    cpu.p = 0;
    cpu.db = 0x7e;
    bus.write(0x7effff,255);
    cpu.step();
    assert.deepEqual(bus.trace.events.filter(e=>e.kind === "write").slice(-2).map(e=>[e.address,e.value]),
        [[0x7f0000,1],[0x7effff,0]]);
    bus.write(0x7effff,0xa9);
    bus.write(0x7e0000,0x78);
    bus.write(0x7e0001,0x56);
    cpu.pb = 0x7e;
    cpu.pc = 65535;
    cpu.step();
    assert.deepEqual([cpu.address,cpu.a],[0x7e0002,0x5678]);
});

test("MVN and MVP transfer one byte per interruptible iteration and wrap narrow indexes", () => {
    for (const [op,start,end] of [[0x54,255,0],[0x44,0,255]]) {
        const {cpu,bus} = fixture([op,0x7f,0x7e]);
        cpu.x = cpu.y = start;
        cpu.a = 1;
        bus.write(0x7e0000+start,0x31);
        bus.write(0x7e0000+end,0x32);
        assert.equal(cpu.step(),52);
        assert.deepEqual([cpu.pc,cpu.db,cpu.x,cpu.y,cpu.a],[0x8000,0x7f,end,end,0]);
        cpu.step();
        assert.deepEqual([cpu.pc,cpu.a,bus.peek(0x7f0000+start),bus.peek(0x7f0000+end)],
            [0x8003,65535,0x31,0x32]);
    }
});

test("WAI wakes on a masked IRQ, STP requires reset, and soft reset retains RAM", () => {
    const image = probe("LoROM",{code:[0xcb,0xdb],chipset:2,ramCode:3});
    const snes = new Snes(image);
    const {cpu,bus} = snes;
    bus.write(0x700001,66);
    bus.write(0x7effff,77);
    bus.write(0x420d,1);
    snes.step();
    snes.step();
    assert.ok(cpu.waiting);
    bus.io.irq = true;
    snes.step();
    assert.ok(cpu.stopped);
    bus.nmiPending = true;
    snes.step();
    assert.equal(cpu.pc,0x8002);
    const before = bus.ticks;
    snes.reset();
    assert.equal(bus.ticks,before+16);
    assert.deepEqual([cpu.pc,cpu.waiting,cpu.stopped,bus.io.fast,bus.nmiPending],[0x8000,false,false,false,false]);
    assert.deepEqual([bus.peek(0x700001),bus.peek(0x7effff)],[66,77]);
    const cold = new Snes(image);
    assert.deepEqual([cold.bus.peek(0x700001),cold.bus.peek(0x7effff)],[0,0]);
});

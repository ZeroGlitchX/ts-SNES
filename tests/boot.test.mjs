import assert from "node:assert/strict";
import { test } from "node:test";
import { Trace } from "../dist/bus.js";
import { UnsupportedOpcode } from "../dist/cpu.js";
import { Snes } from "../dist/snes.js";
import { probe, program } from "./probe.mjs";

test("the four reset probes reproduce the same ordered bus trace", () => {
    const ticks = [16,30,44,58,80,104,152,174,190,230];
    const offsets = [0,1,2,3,5,8,12,14,16,20];
    const costs = [14,14,14,22,24,48,22,16,40,22];
    let first;
    for (const mapping of ["LoROM","HiROM"]) for (const prefix of [false,true]) {
        const trace = new Trace();
        const snes = new Snes(probe(mapping,{prefix}),{trace});
        const {cpu,bus} = snes;
        assert.equal(cpu.emulation,true);
        assert.equal(cpu.address,0x8000);
        assert.equal(cpu.p & 0x34,0x34);
        assert.deepEqual(costs.map(() => snes.step()),costs);
        assert.equal(cpu.address,0x8014);
        assert.equal(cpu.emulation,false);
        assert.equal(cpu.p & 0x31,0x21);
        assert.equal(cpu.a,0x125a);
        assert.equal(bus.ticks,252);
        assert.equal(trace.dropped,0);
        const cycles = trace.events.filter(e => e.kind !== "instruction");
        const instructions = trace.events.filter(e => e.kind === "instruction");
        assert.deepEqual(instructions.map(e => e.tick),ticks);
        assert.deepEqual(instructions.map(e => e.address),offsets.map(n => 0x8000+n));
        assert.deepEqual(cycles.slice(0,2),[
            {tick:0,clocks:8,kind:"vector",address:0xfffc,value:0},
            {tick:8,clocks:8,kind:"vector",address:0xfffd,value:0x80}
        ]);
        const fetches = cycles.filter(e => e.kind === "opcode" || e.kind === "operand");
        assert.deepEqual(fetches.map(e => [e.kind,e.address,e.value]), Array.from(program,(byte,i) =>
            [offsets.includes(i) ? "opcode":"operand", 0x8000+i,byte]));
        assert.deepEqual(cycles.filter(e => e.kind === "write").map(e => [e.tick,e.address,e.value]),[
            [136,0x7e0000,0x34],[144,0x7e0001,0x12],[222,0x7e0002,0x5a]
        ]);
        assert.deepEqual(cycles.filter(e => e.kind === "idle").map(e => e.tick),[24,38,52,74,168,246]);
        let clock = 0;
        for (const e of cycles) {
            assert.equal(e.tick,clock);
            assert.equal(e.clocks,e.kind === "idle" ? 6 : 8);
            clock += e.clocks;
        }
        assert.equal(clock,bus.ticks);
        for (const base of [0x7e0000,0,0x3f0000,0x800000,0xbf0000]) {
            assert.deepEqual([0,1,2].map(i => bus.peek(base+i)), [0x34,0x12,0x5a]);
        }
        first ??= trace.events;
        assert.deepEqual(trace.events,first);
    }
});

test("WRAM boundaries, 24-bit wrapping, open bus and silent peeks", () => {
    const trace = new Trace();
    const {bus} = new Snes(probe(),{trace});
    bus.write(0x7e1fff,0x155);
    bus.write(0x7e2000,0x22);
    bus.write(0x7fffff,0x33);
    bus.write(0x1000000,0x44);
    const before = [bus.ticks,bus.residue,trace.events.length];
    assert.equal(bus.peek(0x7e0000),0x44);
    assert.equal(bus.peek(0x801fff),0x55);
    assert.equal(bus.peek(0x7e2000),0x22);
    assert.equal(bus.peek(0x7fffff),0x33);
    assert.equal(bus.peek(0x2000),0x44);
    assert.equal(bus.peek(0x40ffff),0xea);
    assert.deepEqual([bus.ticks,bus.residue,trace.events.length],before);
    assert.equal(bus.read(0x1fff),0x55);
    assert.equal(bus.read(0x2000),0x55);
    bus.read(0x4016);
    bus.read(0x4200);
    bus.read(0x808000);
    assert.deepEqual(trace.events.slice(-5).map(e => e.clocks),[8,6,12,6,8]);
});

test("index truncation, accumulator high byte and emulation flag constraints", () => {
    const {cpu} = new Snes(probe("LoROM",{code: [
        0xc2,0x30, 0x18,0xfb, 0xc2,0x30, 0xa2,0xab,0xcd, 0xa0,0x78,0x56,
        0xa9,0x23,0x91, 0xe2,0x10, 0x38,0xfb, 0xa9,0x00, 0xa9,0x81
    ]}));
    cpu.step();
    assert.equal(cpu.p & 0x30,0x30);
    for (let i=0;i<6;i++) cpu.step();
    assert.deepEqual([cpu.x,cpu.y,cpu.a],[0xcdab,0x5678,0x9123]);
    cpu.step();
    assert.deepEqual([cpu.x,cpu.y],[0xab,0x78]);
    cpu.s = 0x88aa;
    cpu.step();
    cpu.step();
    assert.deepEqual([cpu.emulation,cpu.p & 0x31,cpu.s],[true,0x30,0x1aa]);
    cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0x82],[0x9100,2]);
    cpu.step();
    assert.deepEqual([cpu.a,cpu.p & 0x82],[0x9181,0x80]);
});

test("a 16-bit long access carries into the next bank and drives flags", () => {
    const snes = new Snes(probe("LoROM",{code:[
        0x18,0xfb,0xc2,0x30, 0xa9,0x55,0xce, 0x8f,0xff,0xff,0x7e,
        0xa9,0,0, 0xaf,0xff,0xff,0x7e
    ]}));
    assert.equal(snes.runUntil(m => m.cpu.pc === 0x8012,7),7);
    assert.equal(snes.bus.peek(0x7effff),0x55);
    assert.equal(snes.bus.peek(0x7f0000),0xce);
    assert.equal(snes.cpu.a,0xce55);
    assert.equal(snes.cpu.p & 0x82,0x80);
});

test("BRA accounts for emulation-mode page crossing and preserves program bank", () => {
    const data = probe("LoROM",{code:[0x5c,0xfd,0x80,0x80]});
    data.set([0x80,0x02],0xfd);
    const m = new Snes(data);
    assert.equal(m.step(),32);
    assert.equal(m.step(),28);
    assert.equal(m.cpu.address,0x808101);
    data.set([0x18,0xfb,0x5c,0xfd,0x80,0x80]);
    const native = new Snes(data);
    native.runUntil(s => s.cpu.address === 0x8080fd,3);
    assert.equal(native.step(),22);
    assert.equal(native.cpu.address,0x808101);
});

test("faults latch at the first unsupported opcode without further fetches", () => {
    const trace = new Trace();
    const snes = new Snes(probe("HiROM",{code:[0xea,0x02]}),{trace});
    snes.step();
    assert.throws(() => snes.step(), e => e instanceof UnsupportedOpcode &&
        e.address === 0x8001 && e.opcode === 2 && e.tick === 30);
    const count = trace.events.length;
    assert.throws(() => snes.step(), e => e === snes.cpu.fault);
    assert.equal(snes.bus.ticks,38);
    assert.equal(trace.events.length,count);
});

test("a loop stops at its budget and trace memory stays bounded", () => {
    const trace = new Trace(5);
    const snes = new Snes(probe("LoROM",{code:[0x80,0xfe]}),{trace});
    assert.throws(() => snes.runUntil(() => false,100),/limit/);
    assert.equal(snes.cpu.address,0x8000);
    assert.equal(trace.events.length,5);
    assert.equal(trace.dropped,397);
    assert.throws(() => snes.runUntil(() => true,Infinity),RangeError);
    assert.throws(() => new Trace(-1),RangeError);
});

test("STA and STZ use the data bank and honor accumulator width", () => {
    const m = new Snes(probe("HiROM",{code:[
        0x18,0xfb,0xc2,0x20, 0xa9,0x34,0x12,
        0x8d,0x45,0x23, 0xe2,0x20,0x9c,0x45,0x23,
        0x4c,0x00,0x80
    ]}));
    m.cpu.db = 0x7f;
    assert.equal(m.runUntil(s => s.cpu.pc === 0x800a,5),5);
    assert.equal(m.bus.peek(0x7f2345),0x34);
    assert.equal(m.bus.peek(0x7f2346),0x12);
    m.step();
    m.step();
    assert.equal(m.bus.peek(0x7f2345),0);
    assert.equal(m.bus.peek(0x7f2346),0x12);
    m.step();
    assert.equal(m.cpu.pc,0x8000);
});

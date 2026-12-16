import assert from "node:assert/strict";
import { test } from "node:test";
import { Smp } from "../dist/smp.js";
import { Snes } from "../dist/snes.js";
import { Spc700 } from "../dist/spc700.js";
import { probe } from "./probe.mjs";
import { upload } from "./sound-probe.mjs";

test("all SPC700 opcodes complete an instruction or enter a halted state within twelve cycles", () => {
    for (let opcode = 0; opcode < 256; opcode++) {
        const ram = new Uint8Array(65536);
        ram[0xffc0] = opcode;
        const cpu = new Spc700({read: addr=>ram[addr],write: (addr,v)=>{ram[addr]=v;}});
        let cycles = 0;
        do { cpu.cycle(); cycles++; } while (!cpu.boundary && cycles < 12);
        assert.ok(cpu.boundary && cycles >= 2, "opcode $" + opcode.toString(16));
        assert.equal(cpu.halted, opcode === 0xef || opcode === 0xff);
        if (opcode === 0x9e) assert.deepEqual([cycles,cpu.a,cpu.y],[12,255,0]);
    }
});

test("all SPC700 opcode continuations rebuild without repeating bus reads or writes", () => {
    for (let opcode = 0; opcode < 256; opcode++) {
        let accesses = 0;
        const cpu = new Spc700({
            read(addr) { accesses++; return addr === 0xffc0 ? opcode : (addr + accesses) & 255; },
            write() { accesses++; }
        });
        do {
            cpu.cycle();
            const count = accesses;
            cpu.resumeInstruction();
            assert.equal(accesses,count);
        } while (!cpu.boundary);
    }
});

test("SPC700 word operations wrap within the selected direct page and update bit 11 carry", () => {
    const ram = new Uint8Array(65536);
    ram.set([0x40,0x8d,0x0f,0xe8,0xff,0x7a,0xff,0xda,0xff,0xff],0xffc0);
    ram[0x1ff] = 1;
    ram[0x200] = 0x7f;
    const cpu = new Spc700({read: addr=>ram[addr],write: (addr,v)=>{ram[addr]=v;}});
    for (let i=0;i<24;i++) cpu.cycle();
    assert.deepEqual([cpu.halted,cpu.a,cpu.y,cpu.psw & 9],[true,0,16,8]);
    assert.deepEqual([ram[0x1ff],ram[0x100],ram[0x200]],[0,16,127]);
});

test("standalone startup writes AA then BB on successive cycles", () => {
    const smp = new Smp();
    smp.run(2640);
    assert.deepEqual([...smp.output],[0,0,0,0]);
    smp.run(1);
    assert.deepEqual([...smp.output],[0xaa,0,0,0]);
    smp.run(1);
    assert.deepEqual([...smp.output],[0xaa,0xbb,0,0]);
});

test("a 65C816 sender uploads two blocks, crosses the index wrap and executes a changing response", () => {
    const m = upload();
    const {bus} = m;
    assert.deepEqual([bus.ticks,bus.smp.cycles],[218394,10412]);
    assert.deepEqual([bus.peek(0),bus.peek(1)],[0x4b,0xd9]);
    assert.deepEqual([...bus.smp.ram.slice(0x200,0x203)],[0x5f,0,4]);
    assert.deepEqual([...bus.smp.ram.slice(0x400,0x408)],[0xe4,0xf6,0x48,0x5a,0xc4,0xf7,0x2f,0xf8]);
    assert.equal(bus.peek(0x2140),11);
    assert.equal(bus.smp.externalIpl,false);
});

test("external IPL is copied, executes from the overlay and can reveal the RAM underneath", () => {
    assert.throws(()=>new Smp({ipl:new Uint8Array(63)}),/64-byte/);
    const ipl = new Uint8Array(64);
    ipl.set([0x8f,0x9a,0xf4,0x8f,0,0xf1]); // send $9a, then turn off IPL
    const smp = new Smp({ipl});
    ipl.fill(0);
    smp.write(0xffc0,0x22);
    smp.write(0xffc6,0xff);
    assert.equal(smp.read(0xffc0),0x8f);
    smp.run(13);
    assert.deepEqual([smp.externalIpl,smp.cpu.halted,smp.output[0],smp.read(0xffc0)],[true,true,0x9a,0x22]);
    smp.reset();
    assert.deepEqual([smp.read(0xffc0),smp.ram[0xffc0],smp.cpu.halted],[0x8f,0x22,false]);
});

test("APU mirrors have independent directions, clear by pair, and commit at the bus edge", () => {
    const {bus} = new Snes(probe());
    const {smp} = bus;
    for (let i=0;i<4;i++) {
        bus.write(0x80217c+i,0x10+i);
        smp.write(0xf4+i,0x20+i);
        assert.equal(smp.read(0xf4+i),0x10+i);
        assert.equal(bus.read(0x2140+i),0x20+i);
        assert.equal(smp.ram[0xf4+i],0x20+i);
    }
    smp.write(0xf1,0x90);
    assert.deepEqual([...smp.input],[0,0,18,19]);
    smp.write(0xf1,0xa0);
    assert.deepEqual([...smp.input],[0,0,0,0]);
    assert.deepEqual([...smp.output],[32,33,34,35]);
    // The write happens on SPC cycle 5. Read samples at master ticks 102 and 108.
    const ipl = new Uint8Array(64);
    ipl.set([0x8f,0x6a,0xf4,0xff]);
    const b = new Snes(probe(),{ipl}).bus;
    b.clock.advance(100-b.ticks);
    assert.equal(b.read(0x2140),0);
    assert.equal(b.read(0x2140),0x6a);
});

test("timer outputs wrap at 16, read to clear, and use 256 ticks for target zero", () => {
    const smp = new Smp();
    smp.write(0xfa,2); smp.write(0xfb,0); smp.write(0xfc,1);
    smp.write(0xf1,0x87);
    smp.run(255);
    assert.equal(smp.read(0xfd),0);
    assert.equal(smp.read(0xff),15);
    assert.equal(smp.read(0xff),0);
    smp.run(1);
    assert.deepEqual([smp.read(0xfd),smp.read(0xfe),smp.read(0xff)],[1,0,1]);
    smp.run(32768-256);
    assert.deepEqual([smp.read(0xfe),smp.read(0xff)],[1,0]);
    smp.write(0xf1,0x80);
    smp.run(32);
    smp.write(0xf1,0x84);
    assert.equal(smp.read(0xff),0);
    smp.run(16);
    assert.equal(smp.read(0xff),1);
});

test("sound continues through refresh and DMA and both fields retain the original clock contract", () => {
    let samples = 0;
    const {bus} = new Snes(probe(),{sample:()=>samples++});
    for (const [i,v] of [8,0x80,0,0x80,0,0,0].entries()) bus.write(0x4300+i,v);
    bus.write(0x420b,1); bus.idle(); bus.idle();
    assert.ok(bus.ticks > 524288);
    assert.equal(bus.smp.cycles,bus.clock.soundCycles);
    assert.equal(samples,bus.clock.samples);
    assert.equal(bus.peek(0x2141),0xbb);
    bus.clock.advance(714732-bus.ticks);
    assert.deepEqual([samples,bus.smp.cycles,bus.clock.soundPhase],[1064,34077,24999]);
});

test("DMA can fill WRAM from the signed PPU product during startup", () => {
    const {bus} = new Snes(probe());
    bus.write(0x210d,0xfe); // shared low-byte latch
    bus.write(0x211b,0xff);
    bus.write(0x211c,3);
    assert.deepEqual([0x2134,0x2135,0x2136].map(a=>bus.read(a)),[0xfa,255,255]);
    bus.write(0x211b,0); bus.write(0x211b,0);
    bus.write(0x211c,0);
    bus.write(0x0100,0x60);
    for (const [i,v] of [128,0x34,0,1,0x7e,0,1].entries()) bus.write(0x4370+i,v);
    bus.write(0x420b,128);
    bus.read(0x8000); bus.idle();
    assert.equal(bus.peek(0x0100),0);
    assert.equal(bus.peek(0x01ff),0);
});

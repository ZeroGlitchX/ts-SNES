import { test } from "node:test";
import { readFileSync } from "node:fs";
import { endianness } from "node:os";
import { brotliDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { Snes, Session } from "../dist/snes.js";
import { loadBattery, loadState, saveBattery, saveState } from "../dist/state.js";
import { batteryProbe, exHiRomProbe, probe } from "./probe.mjs";
import { loopImage } from "./sound-probe.mjs";
import { scene } from "./scene.mjs";

const identical = (a,b) => Buffer.from(a.buffer,a.byteOffset,a.byteLength)
    .equals(Buffer.from(b.buffer,b.byteOffset,b.byteLength));

function compare(original, restored) {
    const left = [], right = [];
    original.bus.smp.dsp.sample = (a,b) => left.push(a,b);
    restored.bus.smp.dsp.sample = (a,b) => right.push(a,b);
    for (let i=0; i<120; i++) {
        original.setPad(1,i*16);
        restored.setPad(1,i*16);
        const a = original.runField(), b = restored.runField();
        assert.equal(original.bus.ticks,restored.bus.ticks,"master clock field " + i);
        assert.ok(identical(a.pixels,b.pixels) && identical(a.widths,b.widths),"video field " + i);
        assert.deepEqual(left,right,"audio field " + i);
        if (!i) assert.ok(left.length >= 2);
        left.length = right.length = 0;
    }
    assert.ok(identical(saveState(original),saveState(restored)), "all device state after 120 fields");
}

// Frozen records from the original Milestone 5 build after five fields of
// batteryProbe(). Retain these when changing the serializer or the save UI.
test("Milestone 5 battery and slot records survive a load and re-save", () => {
    const fixture = name => brotliDecompressSync(readFileSync(new URL("./fixtures/" + name + "-v1.br", import.meta.url)));
    const battery = fixture("battery"), slot = fixture("slot");
    const machine = new Snes(batteryProbe(true));
    loadBattery(machine, battery);
    assert.equal(machine.bus.peek(0x700000), 1);
    assert.ok(identical(saveBattery(machine), battery));

    // Format 1 stores typed arrays in host byte order. This fixture is LE.
    if (endianness() !== "LE") return assert.throws(() => loadState(machine, slot), /profile/);
    const restored = loadState(machine, slot);
    assert.equal(restored.bus.ticks, 1786834);
    assert.ok(identical(saveState(restored), slot));
    assert.ok(identical(saveBattery(restored), battery));
    restored.runField();
    assert.equal(restored.bus.clock.fields, 6);
});

test("resume a DMA between low and high writes with the original byte order and grant phase", () => {
    const machine = new Snes(scene());
    const {bus} = machine;
    for (let i=0; i<1024; i++) bus.write(0x7e1000+i,i & 255);
    bus.write(0x2115,128);
    for (const [i,b] of [1,0x18,0,0x10,0x7e,0,4].entries()) bus.write(0x4300+i,b);
    bus.write(0x420b,1);
    bus.idle();
    const uninterrupted = loadState(machine,saveState(machine));
    bus.dma.arbitrate(8,137);
    assert.equal(bus.peek(0x4305) | bus.peek(0x4306)<<8,887);
    assert.equal(bus.ppu.vram[68],136);
    const restored = loadState(machine,saveState(machine));
    uninterrupted.step();
    restored.step();
    assert.equal(restored.bus.ppu.vram[68],0x8988);
    assert.ok(identical(saveState(uninterrupted),saveState(restored)));
    compare(uninterrupted,restored);
});

test("resume an echo tail, an in-flight SPC instruction and an active HDMA table for 120 fields", () => {
    const machine = new Snes(scene());
    const {clock,smp} = machine.bus;
    const {ram,regs} = loopImage({echo:true,voices:3});
    smp.ram.set(ram);
    regs.forEach((value,i)=>smp.dsp.write(i,value));
    machine.runField();
    machine.runField();
    clock.advance(18*1364);
    smp.dsp.write(0x5c,3);
    clock.advance(18000);
    while (smp.cpu.boundary) clock.advance(22);
    assert.ok(machine.bus.dma.active);
    assert.ok(smp.ram.subarray(0x8000,0x8800).some(Boolean));
    machine.bus.ppu.write(0x32,0x23);
    const record = saveState(machine);
    const restored = loadState(machine,record);
    assert.ok(identical(saveState(restored),record));
    const sound = [];
    restored.bus.smp.dsp.sample = (l,r) => sound.push(l,r);
    machine.runField();
    restored.runField();
    assert.ok(sound.some(Boolean),"the captured echo remained audible");
    compare(machine,restored);
});

test("state validation is atomic across corrupt, wrong-cartridge, firmware, profile and version inputs", () => {
    const machine = new Snes(batteryProbe());
    machine.runField();
    const bytes = saveState(machine);
    const corrupt = bytes.slice();
    corrupt[corrupt.length-80] ^= 1;
    const version = bytes.slice();
    version[4]++;
    for (const [bad, reason] of [
        [null,/record/], [bytes.slice(0,-1),/size/], [new Uint8Array(bytes.length+1),/size/],
        [version,/version/], [corrupt,/checksum/],
        [saveState(new Snes(batteryProbe(),{region:"PAL"})),/profile/],
        [saveState(new Snes(batteryProbe(),{region:"NTSC-J"})),/profile/],
        [saveState(new Snes(batteryProbe(),{ipl:new Uint8Array(64)})),/profile/],
        [saveState(new Snes(probe("LoROM",{chipset:2,ramCode:1}))),/another game/]
    ]) {
        assert.throws(()=>loadState(machine,bad),reason);
        assert.ok(identical(bytes,saveState(machine)));
    }
});

test("battery data and snapshots use normalized image identity and independent envelopes", () => {
    const raw = new Snes(batteryProbe()), copier = new Snes(batteryProbe(true));
    raw.runField();
    assert.equal(raw.bus.peek(0x700000),1);
    const old = saveState(raw);
    raw.reset();
    raw.runField();
    const battery = saveBattery(raw);
    assert.equal(raw.bus.peek(0x700000),2);
    assert.equal(loadState(copier,old).bus.peek(0x700000),1);
    loadBattery(copier,battery);
    assert.equal(copier.bus.peek(0x700000),2);
    assert.throws(()=>loadBattery(copier,old),/size/);
    assert.throws(()=>loadBattery(copier,battery.slice(1)),/size/);
    battery[94] ^= 1;
    assert.throws(()=>loadBattery(copier,battery),/checksum/);
    assert.equal(copier.bus.peek(0x700000),2);
    assert.throws(()=>saveBattery(new Snes(probe())),/No battery/);
});

test("a late battery read cannot replace a newer selection or resurrect an ejected game", async () => {
    const session = new Session();
    for (const eject of [false,true]) {
        let finish;
        const pending = session.select(async()=>batteryProbe(),{},()=>new Promise(resolve=>{ finish = resolve; }));
        await Promise.resolve();
        if (eject) session.eject();
        else await session.select(async()=>probe("HiROM"));
        finish();
        assert.equal(await pending,undefined);
        assert.equal(session.machine?.cartridge.header.mapping,eject ? undefined : "HiROM");
    }
});

test("ExHiROM executes across both ROMs and preserves slots and SRAM across copier headers", () => {
    const m = new Snes(exHiRomProbe(true));
    // Stop just after JSL from $00 into the first ROM, with a return address on the stack.
    assert.equal(m.runUntil(s => s.cpu.address === 0xc08000,4),4);
    const slot = saveState(m);
    assert.equal(slot[4],1);
    assert.equal(slot[6],2);
    const other = new Snes(exHiRomProbe());
    const restored = loadState(other,slot);
    for (const machine of [m,restored]) {
        machine.runField();
        assert.equal(machine.bus.peek(0xb06000),21);
        assert.equal(machine.runField().pixels[0],21);
    }
    assert.ok(identical(saveState(m),saveState(restored)));
    const battery = saveBattery(m);
    assert.equal(battery[6],2);
    loadBattery(other,battery);
    assert.equal(other.bus.peek(0x806000),21);
    assert.ok(identical(battery,saveBattery(other)));
    slot[6] = battery[6] = 1;
    assert.throws(() => loadBattery(m,battery),/profile/);
    assert.throws(() => loadState(m,slot),/profile/);
});

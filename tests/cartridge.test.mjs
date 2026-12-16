import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Cartridge, CartridgeError, inspectCartridge, maxImageBytes, mirroredChecksum } from "../dist/cartridge.js";
import { Snes, Session } from "../dist/snes.js";
import { header, probe } from "./probe.mjs";

for (const mapping of ["LoROM", "HiROM"]) {
    test(mapping + " fingerprint covers the unmodified payload only", () => {
        const bytes = probe(mapping);
        const raw = new Cartridge(bytes);
        const prefixed = new Cartridge(probe(mapping,{prefix:true}));
        assert.equal(raw.identity, createHash("sha256").update(bytes).digest("hex"));
        assert.equal(prefixed.identity,raw.identity);
        assert.equal(raw.header.mapping,mapping);
        assert.equal(raw.header.prefix,0);
        assert.equal(prefixed.header.prefix,512);
        assert.equal(raw.header.computed,raw.header.checksum);
        assert.deepEqual(raw.header.warnings,[]);
        assert.ok(raw.header.reasons.some(r => r.endsWith("mirrored checksum")));
        bytes.fill(0);
        assert.equal(raw.read(0,0x8000),0x78);
    });
}
test("truncated banks, bogus vectors and missing or conflicting headers fail closed", () => {
    const badVector = probe();
    badVector.writeUInt16LE(0x1fff,0x7ffc);
    const wrongMap = probe();
    wrongMap[0x7fd5] = 0x21;
    const samples = [Buffer.alloc(0), Buffer.alloc(512), Buffer.alloc(65536), Buffer.alloc(0x10000,0xff),
        Buffer.alloc(maxImageBytes+1), probe().subarray(0,0xffff), probe().subarray(0,32768), badVector, wrongMap];
    for (const sample of samples) assert.throws(() => new Cartridge(sample),CartridgeError);
    assert.throws(() => new Cartridge(wrongMap),/interleaved/);
});

test("a valid pair and reset code can recover an unusual map byte with a warning", () => {
    const bytes = probe("HiROM");
    bytes[0xffd5] = 0x92;
    const {header} = new Cartridge(bytes);
    assert.equal(header.mapping,"HiROM");
    assert.deepEqual(header.warnings, ["Unusual map byte $92", "Payload checksum mismatch"]);
});

test("tied headers require a mapping override, mismatched duplicates lose", () => {
    const data = probe();
    header(data, "HiROM");
    data[0x8000] = 0x78;
    const candidates = inspectCartridge(data);
    assert.equal(candidates.length,2);
    assert.equal(candidates[0].score, candidates[1].score);
    assert.throws(() => new Cartridge(data),/Ambiguous/);
    for (const mapping of ["LoROM","HiROM"]) assert.equal(new Cartridge(data,mapping).header.mapping,mapping);
    data[0xffd5] = 0x20;
    assert.equal(new Cartridge(data).header.mapping,"LoROM");
    assert.throws(() => new Cartridge(data,"HiROM"),/Invalid HiROM/);
});

test("extra chips and ExHiROM report the unsupported board", () => {
    for (const [chipset, name] of [[5,/DSP-2/], [0x13,/Super FX/], [0x35,/SA-1/], [0xf3,/Cx4/]]) {
        const data = probe("LoROM",{chipset});
        data[0x7fbf] = 0x10;
        assert.throws(() => new Snes(data), name);
    }
    const ex = probe("ExHiROM", {size:6*1024*1024});
    assert.throws(() => new Snes(ex), /ExHiROM/);
    assert.throws(() => new Snes(probe("HiROM",{chipset:2,ramCode:255})), /RAM size/);
});

test("odd-sized ROM and checksum fold the trailing chip, including nested mirrors", () => {
    const bank = 0x8000;
    for (const [size, mirrored] of [[3,[0,1,2,2]], [5,[0,1,2,3,4,4,4,4]],
        [11,[0,1,2,3,4,5,6,7,8,9,10,10,8,9,10,10]]]) {
        const data = probe("LoROM",{size:bank*size});
        for (let i=0;i<size;i++) data[bank*i+0x200] = i+1;
        const {bus} = new Snes(data);
        const expanded = Buffer.concat(mirrored.map(i => data.subarray(i*bank,(i+1)*bank)));
        assert.equal(mirroredChecksum(data),expanded.reduce((sum,b) => sum+b,0) & 0xffff);
        for (const base of [0, 0x80]) {
            mirrored.forEach((i,b) => assert.equal(bus.peek(((base+b)<<16) | 0x8200),i+1));
        }
    }
});

test("LoROM uses 32 KiB windows, HiROM uses 64 KiB and ROM writes do not stick", () => {
    for (const type of ["LoROM","HiROM"]) {
        const bytes = probe(type,{size:0x20000});
        for (let i=0;i<4;i++) bytes[0x8000*i+0x40] = i;
        const {bus} = new Snes(bytes);
        const addresses = [0x008040,0x018040,0x400040,0x408040,0x808040,0xc00040,0xc18040];
        assert.deepEqual(addresses.map(a => bus.peek(a)),type === "LoROM" ? [0,1,0,0,0,0,1] : [1,3,0,1,1,0,3]);
        bus.write(0x808040,0x70);
        assert.equal(bus.peek(0x808040),type === "LoROM" ? 0 : 1);
    }
});

test("both SRAM windows mirror at the physical RAM size and remain separate from WRAM", () => {
    for (const [mapping, base] of [["LoROM",0x700000],["HiROM",0x206000]]) {
        const {bus,cartridge} = new Snes(probe(mapping,{chipset:2,ramCode:1}));
        assert.equal(cartridge.ramSize,2048);
        assert.equal(cartridge.battery,true);
        bus.write(base+0x07ff,0x34);
        bus.write(base+0x0800,0x56);
        assert.equal(bus.peek(base),0x56);
        assert.equal(bus.peek(base+0x8007ff),0x34);
        assert.equal(bus.peek(0x7e0000),0);
        assert.equal(bus.peek(base+0x10000),0x56);
    }
});

test("a failed or superseded selection cannot disturb a live machine", async () => {
    const session = new Session();
    const live = await session.select(async () => probe());
    live.step();
    const ticks = live.bus.ticks;
    await assert.rejects(session.select(async () => probe("LoROM",{chipset:5})),/DSP/);
    await assert.rejects(session.select(async () => new Uint8Array()),CartridgeError);
    assert.equal(session.machine,live);
    assert.equal(session.machine.bus.ticks,ticks);
    const slow = Promise.withResolvers();
    const old = session.select(() => slow.promise);
    const next = await session.select(async () => probe("HiROM"));
    slow.resolve(probe());
    assert.equal(await old,undefined);
    assert.equal(session.machine,next);
    const late = Promise.withResolvers();
    const pending = session.select(() => late.promise);
    session.eject();
    late.reject(new Error("late read"));
    assert.equal(await pending,undefined);
    assert.equal(session.machine,undefined);
});

test("FastROM header is a hint and does not enable fast access on reset", () => {
    const image = probe();
    image[0x7fd5] = 0x30;
    const {bus, cartridge} = new Snes(image);
    assert.equal(cartridge.header.speed,"FastROM");
    assert.equal(bus.ticks,16);
    assert.equal(bus.read(0x808000),0x78);
    assert.equal(bus.ticks,24);
});

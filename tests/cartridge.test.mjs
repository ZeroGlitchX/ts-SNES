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

test("unsupported add-ons are rejected even on a recognized map", () => {
    for (const [chipset, name] of [[5,/DSP-2/], [0x16,/Super FX/], [0x35,/SA-1/], [0xf3,/Cx4/]]) {
        const data = probe("LoROM",{chipset});
        data[0x7fbf] = 0x10;
        assert.throws(() => new Snes(data), name);
    }
    assert.throws(() => new Snes(probe("ExHiROM",{chipset:0x55})), /S-RTC/);
    assert.throws(() => new Snes(probe("HiROM",{size:0x600000})), /exceeds 4 MiB/);
    assert.throws(() => new Snes(probe("ExHiROM",{mapByte:0x92})), /ExHiROM variant/);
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

test("Mode 25 resets on the second chip even with a duplicate header in the first", () => {
    const image = probe("ExHiROM",{prefix:true,region:0});
    const rom = image.subarray(512);
    rom.copy(rom,0xffc0,0x40ffc0,0x410000);
    rom[0x8000] = 0xdb;
    const {cpu,bus,cartridge:cart} = new Snes(image);
    assert.equal(cart.header.mapping,"ExHiROM");
    assert.equal(cart.header.offset,0x40ffc0);
    assert.equal(cart.header.prefix,512);
    assert.equal(cart.header.vector,cpu.address);
    assert.equal(bus.peek(0x008000),0x78);
    assert.equal(bus.peek(0x808000),0xdb);
    assert.equal(bus.peek(0xc08000),0xdb);
    assert.equal(bus.dmaRead(0x408000),0x78);
    assert.equal(bus.dmaRead(0x808000),0xdb);
    assert.equal(bus.clock.region,"NTSC-J");
    assert.throws(() => new Cartridge(image,"HiROM"),/Invalid HiROM/);
    assert.equal(new Cartridge(image,"ExHiROM").identity,cart.identity);
    assert.throws(() => new Cartridge(image.subarray(0,512+0x400000)),CartridgeError);
});

test("ExHiROM divides banks by A23 and mirrors only the trailing chip", () => {
    for (const size of [0x500000,0x600000,0x800000]) {
        const blocks = [];
        const banks = size >>> 16;
        for (let i=0;i<banks;i++) {
            blocks.push([i*65536,[i]],[i*65536+0x8123,[i]],[i*65536+65535,[i]]);
        }
        const {bus,cartridge} = new Snes(probe("ExHiROM",{size,blocks}));
        assert.deepEqual(cartridge.header.warnings,[]);
        for (let i=0;i<64;i++) {
            const tail = 64 + i % (banks-64);
            assert.equal(bus.peek((i<<16) | 0x8123),tail);
            assert.equal(bus.peek((i<<16) | 0x808123),i);
            assert.equal(bus.peek((i<<16) | 0xc00000),i);
            assert.equal(bus.peek((i<<16) | 0xc0ffff),i);
            if (i < 62) {
                assert.equal(bus.peek((i<<16) | 0x400000),tail);
                assert.equal(bus.peek((i<<16) | 0x40ffff),tail);
            }
        }
        bus.write(0x7e8123,0x98);
        bus.write(0x7f8123,0x87);
        bus.write(0x3f8123,0);
        assert.equal(bus.peek(0x7e8123),0x98);
        assert.equal(bus.peek(0x7f8123),0x87);
        assert.equal(bus.peek(0x3f8123),banks-1);
    }
});

test("ExHiROM checksum counts 4 MiB once and the trailing 2 MiB twice", () => {
    const rom = probe("ExHiROM");
    const sum = part => part.reduce((v,b) => v+b,0);
    const expected = (sum(rom.subarray(0,0x400000)) + 2*sum(rom.subarray(0x400000))) & 65535;
    assert.equal(rom.readUInt16LE(0x40ffde),expected);
    assert.equal(mirroredChecksum(rom),expected);
    rom[0x500000]--;
    const {header} = new Cartridge(rom);
    assert.equal(header.computed,(expected-2) & 65535);
    assert.deepEqual(header.warnings,["Payload checksum mismatch"]);
});

test("Mode 25 SRAM uses $80–BF and leaves low system banks undriven", () => {
    const {bus,cartridge} = new Snes(probe("ExHiROM",{chipset:2,ramCode:3}));
    assert.equal(cartridge.ramSize,8192);
    bus.write(0x806000,0x12);
    bus.write(0xbf7fff,0x34);
    bus.write(0x206000,0x56);
    assert.equal(bus.peek(0x206000),0x56); // open bus
    assert.equal(bus.read(0xb06000),0x12);
    assert.equal(bus.peek(0x206000),0x12);
    assert.equal(bus.peek(0x807fff),0x34);
    assert.equal(bus.peek(0x406000),0xea);
    assert.equal(bus.peek(0xc07fff),0xea);
    assert.equal(cartridge.read(0x3f,0x7fff),undefined);
    assert.equal(cartridge.read(0x80,0x5fff),undefined);
});

test("both Mode 25 speed hints require MEMSEL and keep the second ROM at eight ticks", () => {
    for (const mapByte of [0x25,0x35]) {
        const {bus,cartridge} = new Snes(probe("ExHiROM",{mapByte}));
        assert.equal(cartridge.header.speed,mapByte === 0x25 ? "SlowROM" : "FastROM");
        const cost = address => {
            const start = bus.ticks;
            bus.read(address);
            return bus.ticks-start;
        };
        assert.equal(cost(0xc00000),8);
        bus.write(0x420d,1);
        assert.deepEqual([0xc00000,0x808000,0x408000,0x008000].map(cost),[6,6,8,8]);
    }
});

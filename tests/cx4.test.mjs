import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Snes } from "../dist/snes.js";
import { saveState, loadState, saveBattery } from "../dist/state.js";
import { cx4Probe } from "./probe.mjs";

function board(words, options) {
    const m = new Snes(cx4Probe(words,options)), {bus,cartridge} = m;
    const write = (addr,value,n=1) => {
        for (let i=0;i<n;i++) cartridge.write(0,addr+i,(value >>> (8*i)) & 255);
    };
    const read = addr => cartridge.read(addr >>> 16,addr & 65535);
    const reg = i => read(0x7f80+3*i) | read(0x7f81+3*i)<<8 | read(0x7f82+3*i)<<16;
    const start = (page=0,pc=0) => { write(0x7f4d,page,2); write(0x7f4f,pc); };
    write(0x7f49,0x9000,3);
    write(0x7f51,1);
    return {m,bus,write,read,reg,start};
}

test("Cx4 requires the extended SlowROM header, custom subtype and matching memory layout", () => {
    const {m} = board();
    assert.equal(m.cartridge.chip,"Cx4");
    assert.equal(m.cartridge.identity,board(undefined,{prefix:true}).m.cartridge.identity);
    assert.equal(m.cartridge.ramSize,0);
    assert.throws(() => saveBattery(m),/No battery/);
    for (const options of [{mapByte:0x30},{chipset:0xf6},{maker:0},{subtype:0},{ramCode:1},
        {expansion:1},{size:0x400000}]) {
        assert.throws(() => board(undefined,options),/Cx4|Chipset/);
    }
});

test("65C816 polls in WRAM while the Cx4 loads its program and computes the backdrop", () => {
    const {m,bus} = board();
    m.runField();
    assert.equal(bus.peek(0x7f80),21);
    assert.equal(bus.peek(0x7f5e),0);
    assert.equal(m.runField().pixels[0],21);
    const slot = saveState(m);
    assert.equal(slot[4],5);
    assert.equal(loadState(board(undefined,{prefix:true}).m,slot).bus.ticks,bus.ticks);
    slot[4] = 4;
    assert.throws(() => loadState(m,slot),/version/);
});

test("Cx4 ports mirror GPR bytes, RAM and LoROM, with a separate interrupt latch", () => {
    const {m,bus,write,read,reg,start} = board([0xfc00]);
    write(0x6fc3,0x765432,3);
    assert.equal(reg(1),0x765432);
    assert.equal(read(0xbf7f85),0x76);
    write(0x7000,0x55);
    assert.equal(read(0x806000),0x55);
    assert.equal(read(0x9001),read(0xc01001));
    assert.equal(read(0x409001),undefined);
    write(0x7f51,0);
    start();
    bus.clock.advance(3000);
    assert.equal(bus.irqLine,true);
    assert.equal(read(0x7f5e),2);
    write(0x7f5e,0);
    assert.equal(read(0x7f5e),0);
    assert.equal(bus.irqLine,true);
    write(0x7f51,1);
    assert.equal(bus.irqLine,false);
    m.reset();
    assert.equal(read(0x6000),0x55);
    assert.equal(reg(1),0);
});

test("Cx4 cache fill owns ROM, redirects vectors, restores mid-byte and respects page locks", () => {
    const {m,bus,write,read,start} = board();
    write(0x7f7c,0x4433,2);
    write(0x7f48,0); // preload page 0 while halted
    bus.clock.advance(111);
    assert.equal(read(0x9000),undefined);
    assert.equal(read(0x80fffc),0x33);
    assert.equal(read(0x7f5e),0xc0);
    const resumed = loadState(m,saveState(m));
    bus.clock.advance(2300);
    for (let i=0;i<230;i++) {
        resumed.bus.clock.advance(3);
        resumed.bus.clock.advance(7);
    }
    assert.ok(Buffer.from(saveState(m)).equals(saveState(resumed)));
    assert.equal(read(0x00fffc),0);
    write(0x7f4c,3);
    start();
    bus.clock.advance(9);
    assert.equal(read(0x7f80),21); // locked hit
    start(1);
    bus.clock.advance(9);
    assert.equal(read(0x7f5e),0); // locked miss halts
});

test("aborting an incomplete page cannot turn its partial contents into a cache hit", () => {
    const {bus,write,read,start} = board();
    start();
    bus.clock.advance(16);
    write(0x7f53,0);
    assert.equal(read(0x7f5e),0);
    start();
    bus.clock.advance(16);
    assert.equal(read(0x7f5e),0xc0);
    bus.clock.advance(2500);
    assert.equal(read(0x7f80),21);
});

test("signed product, arithmetic shift, carry, skip, far call and return use 24-bit registers", () => {
    const words = [
        0x64fd,0x5900,0x9c07,0x6001,0xe060,0x6002,0xe061, // -3 * 7
        0xcc02,0xe062,0x8406,0x2501,0xfc00,                 // -6 + 6, skip if carry
        0x6701,0x2a00,0x540d,0x0c11,0xfc00,                 // call page 1, branch on 13
        0xe063,0xfc00
    ];
    words[256] = 0x640d;
    words[257] = 0x3c00;
    const {m,bus,start,reg} = board(words);
    start();
    bus.clock.advance(2400); // nested page fetch with return address on stack
    const resumed = loadState(m,saveState(m));
    bus.clock.advance(3000);
    resumed.bus.clock.advance(3000);
    assert.ok(Buffer.from(saveState(m)).equals(saveState(resumed)));
    assert.deepEqual([0,1,2,3].map(reg),[0xffffff,0xffffeb,0xfffffa,13]);
});

test("a fixed-point 45 degree rotation writes both coordinates to the 3 KiB RAM", () => {
    const {bus,write,read,start} = board([
        0x7640,0x6008,0xc401,0xe062,             // sin(45) = cos(45), unsigned 24 to signed Q23
        0x6060,0x9061,0xdc01,0x9862,0x6001,0xe00c,0xec00,0xed01,0xee02,
        0x6060,0x8061,0xdc01,0x9862,0x6001,0xe00c,0xec03,0xed04,0xee05,0xfc00
    ]);
    write(0x7f80,4,3);
    write(0x7f83,10,3);
    start();
    bus.clock.advance(3000);
    // floor((4-10)/sqrt(2)) = -5 and floor((4+10)/sqrt(2)) = 9
    assert.deepEqual(Array.from({length:6},(_,i) => read(0x6000+i)),[251,255,255,9,0,0]);
});

test("all 1024 Cx4 math words read by the coprocessor match the published data ROM digest", () => {
    const words = [];
    for (let page=0;page<32;page++) {
        for (let i=0;i<32;i++) {
            words.push(0x7400+32*page+i,0x6008,0xe00c,0xec00+3*i,0xed01+3*i,0xee02+3*i);
        }
        words.push(0xfc00);
        words.length = (page+1)*256;
    }
    const {bus,start,read} = board(words);
    const data = Buffer.alloc(3072);
    for (let page=0;page<32;page++) {
        start(page);
        bus.clock.advance(3000);
        assert.equal(read(0x7f5e),0);
        for (let i=0;i<96;i++) data[page*96+i] = read(0x6000+i);
    }
    assert.equal(createHash("sha256").update(data).digest("hex"),
        "ae8d4d1961b93421ff00b3caa1d0f0ce7783e749772a3369c36b3dbf0d37ef18");
});

test("Cx4 DMA exposes completed bytes in order and resumes from a partial transfer", () => {
    const {m,bus,start,read,write} = board();
    write(0x7f40,0x9000,3);
    write(0x7f43,10,2);
    write(0x7f45,0x6010,3);
    bus.clock.advance(7); // six or seven Cx4 cycles, one ROM byte at four cycles each
    assert.equal(read(0x7f5e),0xc0);
    assert.equal(read(0x6010),3);
    assert.equal(read(0x6011),0);
    const other = loadState(m,saveState(m));
    bus.clock.advance(40);
    for (let i=0;i<40;i++) other.bus.clock.advance(1);
    assert.equal(read(0x7f5e),0);
    for (let i=0;i<10;i++) assert.equal(read(0x6010+i),read(0x9000+i));
    assert.ok(Buffer.from(saveState(m)).equals(saveState(other)));
    write(0x7f45,0x9100,3); // ROM to ROM locks the device
    bus.clock.advance(1000);
    assert.equal(read(0x7f5e),0xc0);
    write(0x7f53,0);
    start();
    bus.clock.advance(3000);
    assert.equal(read(0x7f80),21);
});

test("suspend, external reads, WAIT and MAR increment survive a save on either regional clock", () => {
    for (const region of [1,2]) {
        const {m,bus,start,read,write,reg} = board([
            0x6260,0x612e,0x4000,0x1c00,0xe161, // read [R0], increment MAR while pending
            0x612e,0x1c00,0xe162,0xfc00
        ],{region});
        write(0x7f80,0x9000,3);
        write(0x7f48,1);
        bus.clock.advance(2400);
        write(0x7f50,0x77);
        write(0x7f55,0);
        start();
        bus.clock.advance(100);
        assert.equal(read(0x7f5e),0x41);
        write(0x7f56,0); // 32 more Cx4 cycles
        bus.clock.advance(32);
        assert.equal(read(0x7f5e),0x41);
        bus.clock.advance(7);
        assert.equal(read(0x7f5e),0xc0);
        const other = loadState(m,saveState(m));
        bus.clock.advance(40);
        other.bus.clock.advance(40);
        assert.ok(Buffer.from(saveState(m)).equals(saveState(other)));
        assert.equal(read(0x7f5e),0);
        assert.deepEqual([reg(1),reg(2)],[0x60,0x62]);
    }
});

test("internal byte loads wrap the last KiB and invalid Cx4 snapshots cannot replace a game", () => {
    const {m,bus,start,write,reg} = board([
        0x6060,0xe01c,0x6c00,0x6d01,0x6e02,0x600c,0xe061,0xfc00
    ]);
    write(0x6800,0xabcdef,3);
    write(0x7f80,0xc00,3);
    start();
    bus.clock.advance(2300);
    assert.equal(reg(1),0xabcdef);
    const candidate = loadState(m,saveState(m));
    candidate.cartridge.cx4.pc = 256;
    assert.throws(() => loadState(m,saveState(candidate)),/Invalid Cx4 state/);
    assert.equal(reg(1),0xabcdef);
});

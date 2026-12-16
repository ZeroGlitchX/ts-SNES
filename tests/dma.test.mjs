import assert from "node:assert/strict";
import { test } from "node:test";
import { Trace } from "../dist/bus.js";
import { Snes } from "../dist/snes.js";
import { probe, interruptProbe } from "./probe.mjs";

const machine = () => new Snes(probe(), {trace:new Trace(1024)});
const word = (bus, addr) => bus.peek(addr) | bus.peek(addr+1)<<8;
function channel(bus, n, mode, port, address, count, indirect = 0) {
    const values = [mode,port,address,address>>8,address>>16,count,count>>8,indirect];
    values.forEach((val,i)=>bus.write(0x4300+n*16+i,val));
}
function run(bus, mask = 1) {
    bus.write(0x420b,mask);
    bus.read(0x8000,"opcode");
    bus.idle();
}
function traceAt(actual, expected) {
    for (let i=0; i<Math.max(actual.length,expected.length); i++) {
        assert.deepEqual(actual[i],expected[i],"first divergence at master tick " +
            Math.min(actual[i]?.[0] ?? Infinity,expected[i]?.[0] ?? Infinity));
    }
}

test("DMA grants one CPU cycle, aligns, wraps within the source bank, writes two VRAM words and resumes", () => {
    const {bus} = machine();
    for (const [addr,val] of [[0x7efffe,0x11],[0x7effff,0x22],[0x7e0000,0x33],[0x7e0001,0x44]]) bus.write(addr,val);
    bus.write(0x2100,128);
    bus.write(0x2115,128);
    bus.write(0x2116,0);
    bus.write(0x2117,0);
    channel(bus,0,1,0x18,0x7efffe,4);
    assert.equal(bus.ticks,120);
    run(bus);
    const rows = bus.trace.events.filter(e=>e.tick>=120);
    traceAt(rows.map(e=>[e.tick,e.kind,e.clocks]),[
        [120,"write",6],[126,"opcode",8],[134,"align",2],[136,"setup",8],[144,"setup",8],
        [152,"dma",8],[160,"dma",8],[168,"dma",8],[176,"dma",8],[184,"resume",4],[188,"idle",6]
    ]);
    traceAt(rows.filter(e=>e.kind==="dma").map(e=>[e.tick,e.address,e.port,e.value]),[
        [152,0x7efffe,0x2118,0x11],[160,0x7effff,0x2119,0x22],
        [168,0x7e0000,0x2118,0x33],[176,0x7e0001,0x2119,0x44]
    ]);
    assert.deepEqual(Array.from(bus.ppu.vram.slice(0,2)),[0x2211,0x4433]);
    assert.deepEqual([word(bus,0x4302),bus.peek(0x4304),word(bus,0x4305)],[2,0x7e,0]);
});

test("all eight channel priorities and patterns including B-bus wrap and fixed/decrement addressing", () => {
    const {bus} = machine();
    for (let i=7;i>=0;i--) channel(bus,i,i | (i%2 ? 8 : 16),255,0x7f0000,4);
    run(bus,255);
    const events = bus.trace.events.filter(e=>e.kind==="dma");
    assert.deepEqual(events.map(e=>e.channel),Array.from({length:32},(_,i)=>i>>>2));
    const ports = ["0000","0101","0000","0011","0123","0101","0000","0011"].join("");
    assert.deepEqual(events.map(e=>e.port),Array.from(ports,d=>0x2100 | ((255+Number(d))&255)));
    for (let i=0;i<8;i++) assert.equal(word(bus,0x4302+i*16),i%2 ? 0 : 65532);
});

test("zero count means 65536 bytes, and WRAM port wraps at 128 KiB", () => {
    const {bus} = machine();
    bus.write(0x2181,255);
    bus.write(0x2182,255);
    bus.write(0x2183,1);
    channel(bus,0,8,0x80,0x008000,0);
    run(bus);
    assert.deepEqual([bus.peek(0x7fffff),bus.peek(0x7e0000),bus.peek(0x7efffe),bus.peek(0x7effff)],
        [0x78,0x78,0x78,0]);
    assert.equal(word(bus,0x4305),0);
    assert.ok(bus.ticks > 65536*8 && bus.ticks < 550000);
});

test("reverse DMA reads the live VRAM buffer, and debugger peeks do not increment it", () => {
    const {bus} = machine();
    bus.write(0x2115,128);
    // Set up the words independently of the DMA read path.
    bus.write(0x2116,0);
    bus.write(0x2117,0);
    bus.write(0x2118,0x12); bus.write(0x2119,0x34);
    bus.write(0x2118,0x56); bus.write(0x2119,0x78);
    bus.write(0x2116,0);
    assert.equal(bus.peek(0x213a),0x34);
    assert.equal(bus.read(0x213a),0x34);
    channel(bus,7,0x81,0x39,0x7fffff,4);
    run(bus,128);
    assert.deepEqual([0x7fffff,0x7f0000,0x7f0001,0x7f0002].map(a=>bus.peek(a)),[0x12,0x34,0x56,0x78]);
});

test("forbidden A-bus I/O and WRAM-to-WRAM transfers cannot drive the destination", () => {
    const {bus} = machine();
    bus.write(1,0x88);
    channel(bus,0,0,0x80,0x800001,1);
    run(bus);
    assert.equal(bus.peek(0),0);
    bus.write(0x2180,99);
    assert.equal(bus.peek(0),99);
    channel(bus,0,0,0x00,0x804303,1);
    run(bus);
    assert.equal(bus.ppu.registers[0],0);
});

test("H-IRQ asserts during MDMA but interrupt entry waits for CPU resumption", () => {
    const image = probe("LoROM",{code:[0x58,0xea,0xea]});
    image.writeUInt16LE(0x9000,0x7ffe);
    const {bus,cpu} = new Snes(image,{trace:new Trace()});
    cpu.step();
    bus.write(0x4207,30);
    bus.write(0x4208,0);
    bus.write(0x4200,16);
    channel(bus,0,8,0x22,0x7e0000,32);
    bus.write(0x420b,1);
    cpu.step();
    assert.equal(cpu.pc,0x8002);
    assert.equal(bus.irqLine,true);
    cpu.step();
    assert.equal(cpu.pc,0x9000);
    const events = bus.trace.events, bytes = events.filter(e=>e.kind==="dma");
    const tick = events.find(e=>e.kind==="irq-line").tick;
    assert.equal(tick,134);
    assert.ok(bytes[0].tick < tick && tick < bytes.at(-1).tick);
    assert.ok(events.find(e=>e.kind==="irq").tick > events.find(e=>e.kind==="resume").tick);
});

function nextField(bus) {
    bus.clock.advance(357368+18-bus.ticks);
    bus.idle(); // HDMA initialization
}
function line(bus,n) {
    bus.clock.advance(357368+1364*n+1104-bus.ticks);
    bus.idle();
}

test("direct and indirect HDMA transfer before reload, then skip, repeat and terminate", () => {
    const {bus} = machine();
    [2,0x81,0x82,0x82,0x83,0].forEach((v,i)=>bus.write(0x7e1000+i,v));
    [0x82,0xff,0xff,0].forEach((v,i)=>bus.write(0x7e2000+i,v));
    bus.write(0x7fffff,0x55);
    bus.write(0x7f0000,0x66);
    channel(bus,0,0,0,0x7e1000,0);
    channel(bus,1,0x40,5,0x7e2000,0,0x7f);
    bus.write(0x420c,3);
    nextField(bus);
    assert.deepEqual([word(bus,0x4308),word(bus,0x4318),word(bus,0x4315)],[0x1001,0x2003,65535]);
    for (let n=0;n<5;n++) line(bus,n);
    const rows = bus.trace.events.filter(e=>e.kind==="hdma");
    assert.deepEqual(rows.map(e=>[e.channel,e.address,e.value]),[
        [0,0x7e1001,0x81],[1,0x7fffff,0x55],[1,0x7f0000,0x66],[0,0x7e1003,0x82],[0,0x7e1004,0x83]
    ]);
    assert.deepEqual([bus.ppu.registers[0],bus.ppu.registers[5],bus.peek(0x430a),bus.peek(0x431a)],[0x83,0x66,0,0]);
});

test("HDMA preempts between bytes, resumes another channel and cancels a shared channel", () => {
    for (const shared of [false,true]) {
        const {bus} = machine();
        bus.write(0x7e1000,1);
        bus.write(0x7e1001,0x8f);
        channel(bus,0,8,0,0x7e1000,32);
        channel(bus,1,8,5,0x7e1000,32);
        bus.write(0x420c,1);
        nextField(bus);
        bus.clock.advance(357368+990-bus.ticks);
        run(bus,shared ? 1 : 2);
        const events = bus.trace.events;
        const h = events.find(e=>e.kind==="hdma");
        const bytes = events.filter(e=>e.kind==="dma");
        assert.ok(h.tick >= 357368+1104 && bytes[0].tick < h.tick);
        assert.equal(h.value,0x8f);
        if (shared) {
            assert.ok(bytes.length < 32 && bytes.at(-1).tick < h.tick);
            assert.equal(word(bus,0x4305),32-bytes.length);
        } else {
            assert.equal(bytes.length,32);
            assert.ok(bytes.at(-1).tick > h.tick);
        }
    }
});

test("a generated cartridge services native NMI after 38400 DMA bytes, copies both pads and returns", () => {
    const trace = new Trace(64, e => ["align","setup","resume","vblank","nmi-line","nmi","joy"].includes(e.kind));
    const snes = new Snes(interruptProbe(),{trace});
    snes.setPad(1,0x8810);
    snes.setPad(2,0x4450);
    assert.equal(snes.runUntil(m=>m.cpu.stopped,64),28);
    // First byte at 456, 38400 * 8 bus ticks and 232 refresh pauses.
    traceAt(trace.events.filter(e=>e.kind!=="joy").map(e=>[e.tick,e.kind,e.clocks]),[
        [434,"align",6],[440,"setup",8],[448,"setup",8],[306900,"vblank",0],
        [306902,"nmi-line",0],[316936,"resume",4],[316946,"nmi",102]
    ]);
    const {bus,cpu} = snes;
    assert.deepEqual([bus.ticks,cpu.address,cpu.s],[317340,0x802d,511]);
    assert.deepEqual([bus.peek(0x7e95ff),bus.peek(0x7e9600)],[0x18,0]);
    assert.deepEqual([word(bus,0x7f0000),word(bus,0x7f0002)],[0x8810,0x4450]);
    assert.equal(bus.peek(0x4210)&128,0);
});

test("OAM and CGRAM honor paired writes and VRAM advances even when rendering blocks a write", () => {
    const {bus} = machine();
    bus.write(0x2102,1);
    bus.write(0x2103,0);
    bus.write(0x2104,17);
    assert.equal(bus.ppu.oam[2],0);
    bus.write(0x2104,34);
    assert.deepEqual([...bus.ppu.oam.slice(2,4)],[17,34]);
    bus.write(0x2121,255);
    bus.write(0x2122,0x55);
    assert.equal(bus.ppu.cgram[255],0);
    bus.write(0x2122,0xff);
    bus.write(0x2122,0x33);
    bus.write(0x2122,0x12);
    assert.deepEqual([bus.ppu.cgram[255],bus.ppu.cgram[0]],[0x7f55,0x1233]);
    bus.write(0x2100,0);
    bus.write(0x2118,0x88);
    bus.write(0x2100,0x80);
    bus.write(0x2118,0x99);
    assert.deepEqual([...bus.ppu.vram.slice(0,2)],[0,0x99]);
    bus.write(0x2115,4); // rotate the low 8 address bits
    bus.write(0x2116,0x21);
    bus.write(0x2118,0x77);
    assert.equal(bus.ppu.vram[9],0x77);
});

test("first mid-field HDMA decrements NLTR and reloads before transferring any payload", () => {
    const {bus} = machine();
    // Mode and screen enables change together below a status strip.
    for (const [ch, port, table] of [[0,5,[1,1,0]], [1,0x2c,[1,0x17,0x13,0]]]) {
        const addr = 0x1234 + 16*ch;
        table.forEach((v,i) => bus.write(0x7e0000+addr+i,v));
        channel(bus,ch,ch,port,0x7e4321,0);
        bus.write(0x4308+ch*16,addr);
        bus.write(0x4309+ch*16,addr>>8);
        bus.write(0x430a+ch*16,1);
    }
    bus.clock.advance(38*1364+1186-bus.ticks);
    bus.write(0x420c,3);
    const line = n => { bus.clock.advance(n*1364+1104-bus.ticks); bus.idle(); };
    line(39);
    assert.equal(word(bus,0x4308),0x1235);
    assert.equal(bus.trace.events.filter(e=>e.kind==="hdma").length,0);
    line(40);
    assert.deepEqual([5,0x2c,0x2d].map(i=>bus.ppu.registers[i]), [1,0x17,0x13]);
    assert.equal(word(bus,0x4308),0x1237);
    assert.equal(bus.peek(0x430a),0);
    bus.write(0x420c,0);
    bus.write(0x430a,1);
    bus.write(0x420c,1);
    line(41);
    assert.equal(word(bus,0x4308),0x1237,"terminated channel stays inactive");
});

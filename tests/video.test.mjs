import test from "node:test";
import assert from "node:assert/strict";
import { Snes } from "../dist/snes.js";
import { Ppu } from "../dist/ppu.js";
import { Timing } from "../dist/timing.js";
import { Trace } from "../dist/bus.js";
import { scene } from "./scene.mjs";

test("Mode 1 cartridge scrolls under overlapping objects, a window and line 48 HDMA", () => {
    const trace = new Trace(8, e => e.kind === "hdma");
    const machine = new Snes(scene(), {trace});
    machine.runField();
    for (const scroll of [3, 4]) {
        const frame = machine.runField();
        assert.equal(frame.width, 256);
        assert.equal(frame.height, 224);
        for (let y = 0; y < 224; y++) {
            for (let x = 0; x < 256; x++) {
                const obj = y >= 64 && y < 72;
                const stripe = ((x + scroll) & 7) < 4 && (x < 24 || x > 39);
                const color = obj && x >= 40 && x < 48 ? 31 : obj && x >= 48 && x < 52 ? 32767 :
                    stripe ? 0x03e0 : y < 48 ? 0x7c00 : 0x7c1f;
                const got = frame.pixels[y*512+x];
                if (got !== color) assert.fail("Pixel " + x + "," + y + " expected " + color + " got " + got);
            }
        }
    }
    assert.deepEqual(trace.events.slice(0,2).map(e => [e.tick, e.address, e.port, e.value]),
        [[358488, 0xa001, 0x2132, 0x20], [423960, 0xa003, 0x2132, 0x3f]]);
});

function raster(mode, layers = 1) {
    const clock = new Timing(edge => {
        if (edge === "raster") ppu.finishLine();
        if (edge === "vblank") ppu.vblank();
    });
    const ppu = new Ppu(clock);
    const write = (port, ...values) => values.forEach(value => ppu.write(port, value));
    const word = (port, v) => write(port, v & 255, (v >>> 8) & 255);
    write(0, 15);
    write(5, mode);
    write(0x2c, layers);
    write(11, 0x21);
    write(12, 0x43);
    for (let i = 0; i < 4; i++) write(7+i, i*4);
    for (let i = 0; i < 128; i++) ppu.oam[4*i+1] = 240;
    for (let i = 0; i < 256; i++) ppu.cgram[i] = i;
    function draw() {
        const field = clock.fields;
        while (field === clock.fields) clock.advance(1364);
        return ppu.video.frame;
    }
    return {ppu, clock, write, word, draw, v:ppu.vram, o:ppu.oam, c:ppu.cgram};
}

test("Mode 0 selects each layer's own 32-color palette region", () => {
    const {draw, v} = raster(0, 15);
    for (let i = 0; i < 4; i++) v[(i+1)*4096+1] = 128 >> i;
    assert.deepEqual([...draw().pixels.slice(0,5)], [1,33,65,97,0]);
});

test("Mode 1 BG3 priority changes relative to high BG1", () => {
    const {draw, v, write} = raster(1, 5);
    v[0] = v[2048] = 0x2000;
    v[4097] = 0xff;
    v[12289] = 0xff00;
    assert.equal(draw().pixels[0], 1);
    write(5, 9);
    assert.equal(draw().pixels[0], 2);
});

test("Mode 2 BG3 offsets skip the first column, then select horizontal and vertical replacements", () => {
    const {draw, v} = raster(2);
    v[2048] = 0x2008;
    v[2048+32] = 0x2008;
    v[32+2] = 1;
    v[4097] = 0xff;
    v[4113] = 0xff00;
    const f = draw();
    assert.deepEqual([f.pixels[0], f.pixels[8], f.pixels[16]], [1,2,1]);
});

test("Mode 3 decodes all eight planes and combines palette bits for direct color", () => {
    const {draw, v, write} = raster(3);
    v[0] = 7 << 10;
    for (let i = 0; i < 4; i++) v[4097+i*8] = 0xffff;
    assert.equal(draw().pixels[0], 255);
    write(0x30, 1);
    assert.equal(draw().pixels[0], (28 << 10) | (30 << 5) | 30);
});

test("Mode 4 selects offset direction with bit 15", () => {
    const {draw, v} = raster(4);
    v[2048] = 0xa008;
    v[2049] = 0x2008;
    v[33] = 1;
    v[3] = 2;
    v[4097+32] = 0xff;
    v[4097+64] = 0xff00;
    const f = draw();
    assert.deepEqual([f.pixels[0], f.pixels[8], f.pixels[16]], [0,1,2]);
});

test("Mode 5 alternates sub and main half pixels and fetches two tiles per entry", () => {
    const {draw, v, write} = raster(5);
    write(0x2d, 1);
    v[4097] = 0x55aa;
    v[4113] = 0xffff;
    const f = draw();
    assert.equal(f.width, 512);
    assert.deepEqual([...f.pixels.slice(0,10)], [1,2,1,2,1,2,1,2,3,3]);
});

test("Mode 6 high resolution scrolls in whole pixels", () => {
    const {draw, v, word, write} = raster(6);
    write(0x2d, 1);
    word(13, 1);
    v[4097] = 0x0020;
    assert.deepEqual([...draw().pixels.slice(0,3)], [1,0,0]);
});

test("Mode 7 transforms signed coordinates, flips, wraps, clips and substitutes tile zero", () => {
    const {draw, v, word, write} = raster(7);
    word(0x1b, 256);
    word(0x1e, 256);
    v[0] = 3;
    v[3*64+8] = 11 << 8;
    v[3*64+9] = 12 << 8;
    v[15] = 5 << 8;
    v[31] = 3;
    assert.deepEqual([...draw().pixels.slice(0,2)], [11,12]);
    write(0x1a, 1);
    assert.equal(draw().pixels[7], 11);
    word(13, -1);
    v[127] = 3;
    v[3*64+15] = 13 << 8;
    write(0x1a, 0);
    assert.equal(draw().pixels[0], 13);
    write(0x1a, 128);
    assert.equal(draw().pixels[0], 0);
    write(0x1a, 192);
    assert.equal(draw().pixels[0], 5);
    word(13, 0);
    word(0x1b, 0);
    word(0x1c, 256);
    word(0x1d, -256);
    word(0x1e, 0);
    v[3*64+1] = 14 << 8;
    assert.equal(draw().pixels[0], 14);
});

test("Mode 7 EXTBG uses bit 7 as priority and seven palette bits", () => {
    const {draw, v, write} = raster(7, 3);
    write(0x33, 64);
    v[0] = 0x8500;
    assert.equal(draw().pixels[0], 5);
    write(0x33, 0);
    assert.equal(draw().pixels[0], 133);
});

test("Mosaic repeats the top left of each 4 by 4 block", () => {
    const {draw, v, write} = raster(1);
    write(6, 0x31);
    v[4097] = 128;
    const p = draw().pixels;
    assert.deepEqual([p[0], p[3], p[4], p[512*3+2], p[512*4]], [1,1,0,1,0]);
});

test("16 by 16 tiles flip both axes and scroll into the fourth tilemap screen", () => {
    const {draw, v, word, write} = raster(0x11);
    write(7, 3);
    word(13, 512);
    word(14, 512);
    v[3072] = 0xc000;
    v[4096 + 17*16 + 6] = 1;
    assert.deepEqual([...draw().pixels.slice(0,2)], [1,0]);
});

test("Window logic combines inclusive ranges and supports inversion", () => {
    const {draw, v, write} = raster(1);
    v[4097] = 255;
    write(0x23, 10);
    write(0x26, 1);
    write(0x27, 2);
    write(0x28, 2);
    write(0x29, 3);
    write(0x2e, 1);
    const expected = [[1,0,0,0,1], [1,1,0,1,1], [1,0,1,0,1], [0,1,0,1,0]];
    for (const [op, values] of expected.entries()) {
        write(0x2a, op);
        assert.deepEqual([...draw().pixels.slice(0,5)], values);
    }
    write(0x23, 3);
    assert.deepEqual([...draw().pixels.slice(0,5)], [0,1,1,0,0]);
});

test("Color window clipping, math prevention, saturation and half subtraction", () => {
    const {draw, c, write} = raster(1,0);
    c[0] = 31 + (9 << 5);
    write(0x32, 32+13, 64+15, 128+2);
    write(0x25, 0x20);
    write(0x26, 1);
    write(0x27, 3);
    write(0x30, 0x80);
    write(0x31, 32);
    assert.deepEqual([...draw().pixels.slice(0,2)], [31+24*32+2048,13+15*32+2048]);
    write(0x30, 0x20);
    write(0x31, 0xe0);
    assert.deepEqual([...draw().pixels.slice(0,2)], [9,31+9*32]);
});

test("Transparent subscreen falls back to fixed color without halving", () => {
    const {draw, c, v, write} = raster(1,0);
    c[0] = 30;
    c[1] = 20;
    v[4097] = 128;
    write(0x2d, 1);
    write(0x30, 2);
    write(0x31, 0x60);
    write(0x32, 33);
    assert.deepEqual([...draw().pixels.slice(0,2)], [25,31]);
    write(0x2f, 1);
    write(0x23, 2);
    assert.equal(draw().pixels[0], 31);
});

test("OBJ 32/33 range and 34/35 sliver limits latch independently in STAT77", () => {
    function flags(count, large) {
        const {clock, o, ppu} = raster(1, 16);
        for (let i = 0; i < count; i++) {
            o[i*4+1] = 0;
            if (i < large) o[512 + (i >> 2)] |= 2 << (2*(i&3));
        }
        clock.advance(1364*2);
        return ppu.read(0x3e,0,false,true) & 0xc0;
    }
    assert.equal(flags(32, 0), 0);
    assert.equal(flags(33, 0), 64);
    assert.equal(flags(32, 2), 0);
    assert.equal(flags(32, 3), 128);
    assert.equal(flags(33, 3), 192);
});

test("OBJ rotation, wrapping X, flipped tile and palette-specific color math", () => {
    const {draw, o, v, write} = raster(1,16);
    o.set([255,0,1,0x40, 0,0,2,8]);
    o[512] = 1;
    v[16] = 2;
    v[32] = 255;
    write(0x31, 16);
    write(0x32, 35);
    assert.deepEqual([...draw().pixels.slice(0,2)], [129,196]);
    write(2, 2);
    write(3, 128);
    assert.equal(draw().pixels[0], 196);
});

test("Timed brightness, forced blank and pseudo-hires writes preserve preceding pixels", () => {
    const {draw, clock, c, v, write} = raster(1);
    c[1] = 31;
    c[0] = 31 << 10;
    v[4097] = 255;
    clock.advance(1364+88+4*10);
    write(0, 5);
    clock.advance(4*10);
    write(0, 128);
    clock.advance(4*10);
    write(0x33, 8);
    write(0, 15);
    const {pixels, widths} = draw();
    assert.equal(widths[0], 512);
    assert.deepEqual([19,20,39,40,59,60,61].map(x => pixels[x]), [31,10,10,0,0,31<<10,31]);
});

test("Overscan ends after visible scanline 239", () => {
    const {draw, write, c} = raster(1,0);
    c[0] = 7;
    write(0x33, 4);
    const f = draw();
    assert.equal(f.height, 239);
    assert.equal(f.pixels[238*512], 7);
});

test("Interlace weaves consecutive fields and addresses separate high-resolution rows", () => {
    const {draw, write, v} = raster(5);
    write(0x33, 1);
    write(0x2d, 1);
    v[4098] = 255;
    v[4099] = 0xff00;
    const even = draw();
    assert.equal(even.height, 448);
    assert.equal(even.pixels[0], 1);
    const odd = draw();
    assert.equal(odd.pixels[0], 1);
    assert.equal(odd.pixels[512], 2);
});

test("A write at the HDMA request tick still changes the last two visible pixels", () => {
    const {draw, clock, write, c} = raster(1,0);
    c[0] = 31;
    clock.advance(1364+1104);
    write(0,128);
    assert.deepEqual([...draw().pixels.slice(253,256)], [31,0,0]);
});

test("Mode 6 offset columns span sixteen half pixels", () => {
    const {draw, v, write} = raster(6);
    write(0x2d,1);
    v[2048] = 0x2008;
    v[2] = 2;
    v[4097] = 255;
    v[4113] = 255;
    v[4129] = 0xff00;
    const p = draw().pixels;
    assert.deepEqual([p[0], p[8], p[15], p[16], p[17]], [1,1,1,2,2]);
});

test("Hiding objects leaves range evaluation active, forced blank inhibits it", () => {
    for (const blank of [false,true]) {
        const {o, ppu, clock, write} = raster(1,0);
        o.fill(0);
        if (blank) write(0,128);
        clock.advance(1364*2);
        assert.equal(ppu.read(0x3e,0,true,true) & 64, blank ? 0 : 64);
    }
});

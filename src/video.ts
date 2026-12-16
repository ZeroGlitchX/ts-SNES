import type { Timing } from "./timing.js";

// Raw BGR555. A game can switch resolutions between scanlines.
export class Frame {
    readonly pixels = new Uint16Array(512 * 478);
    readonly widths = new Uint16Array(478);
    height = 224;
    get width() {
        for (let y = 0; y < this.height; y++) if (this.widths[y] === 512) return 512;
        return 256;
    }
}

const depth = [[2,2,2,2], [4,4,2], [4,4], [8,4], [8,2], [4,2], [4]];
// Low/high BG pairs, followed by the four OBJ priorities. Higher wins.
// OBJ against OBJ is resolved separately in OAM order.
const ranks = [
    [8,11,7,10,2,5,1,4, 3,6,9,12],
    [6,9,5,8,1,3,0,0,   2,4,7,10],
    [3,7,1,5,0,0,0,0,   2,4,6,8],
    [3,7,1,5,0,0,0,0,   2,4,6,8],
    [3,7,1,5,0,0,0,0,   2,4,6,8],
    [3,7,1,5,0,0,0,0,   2,4,6,8],
    [2,5,0,0,0,0,0,0,   1,3,4,6],
    [3,3,1,5,0,0,0,0,   2,4,6,7]
];
const objWidth = [8,16, 8,32, 8,64, 16,32, 16,64, 32,64, 16,32, 16,32];
const objHeight = [8,16, 8,32, 8,64, 16,32, 16,64, 32,64, 32,64, 32,32];

function direct(pixel: number, palette: number) {
    return ((pixel & 7) << 2) | ((pixel & 56) << 4) | ((pixel & 192) << 7) |
        ((palette & 1) << 1) | ((palette & 2) << 5) | ((palette & 4) << 10);
}

function mix(a: number, b: number, subtract: boolean, half: number) {
    const sign = subtract ? -1 : 1;
    const r = ((a & 31) + sign * (b & 31)) >> half;
    const g = (((a >> 5) & 31) + sign * ((b >> 5) & 31)) >> half;
    const blue = ((a >> 10) + sign * (b >> 10)) >> half;
    return Math.min(31, Math.max(0, r)) | (Math.min(31, Math.max(0, g)) << 5) |
        (Math.min(31, Math.max(0, blue)) << 10);
}

function light(color: number, level: number) {
    if (level === 15) return color;
    return Math.round((color & 31) * level / 15) | (Math.round(((color >> 5) & 31) * level / 15) << 5) |
        (Math.round((color >> 10) * level / 15) << 10);
}

function clip(value: number) { return value & 0x2000 ? value | ~1023 : value & 1023; }
function signed13(value: number) { return value << 19 >> 19; }

export class Video {
    frame = new Frame();
    private drawing = new Frame();
    private lineStart = -1;
    private drawn = 0;
    private readonly scroll = new Uint16Array(8);
    private latch = 0;
    private readonly matrix = new Int16Array(8); // A B C D X Y H V
    private m7Latch = 0;
    private fixed = 0;
    overflow = 0;
    // Each candidate holds priority, color-math enable bit and BGR555.
    private readonly main = new Int32Array(256);
    private readonly sub = new Int32Array(256);
    private readonly masks = new Uint8Array(256);
    private readonly selected = new Uint8Array(32);

    constructor(private readonly clock: Timing, private readonly r: Uint8Array,
        private readonly vram: Uint16Array, private readonly oam: Uint8Array,
        private readonly cgram: Uint16Array) {}

    reset() {
        this.scroll.fill(0);
        this.matrix.fill(0);
        this.latch = this.m7Latch = this.fixed = this.overflow = 0;
        this.lineStart = -1;
        for (const buffer of [this.frame, this.drawing]) {
            buffer.pixels.fill(0);
            buffer.widths.fill(256);
            buffer.height = 224;
        }
    }

    get factor() { return this.matrix[0]; }

    write(port: number, value: number) {
        if (port >= 0x0d && port <= 0x14) {
            const i = port - 0x0d;
            const low = i & 1 ? this.latch : (this.latch & 248) | ((this.scroll[i] >> 8) & 7);
            this.scroll[i] = (value << 8) | low;
            this.latch = value;
        }
        if (port === 0x0d || port === 0x0e || (port >= 0x1b && port <= 0x20)) {
            this.matrix[port < 0x10 ? port - 7 : port - 0x1b] = (value << 8) | this.m7Latch;
            this.m7Latch = value;
        }
        if (port === 0x32) {
            const c = value & 31;
            if (value & 32) this.fixed = (this.fixed & ~31) | c;
            if (value & 64) this.fixed = (this.fixed & ~992) | (c << 5);
            if (value & 128) this.fixed = (this.fixed & ~31744) | (c << 10);
        }
    }

    publish() {
        const old = this.frame;
        this.frame = this.drawing;
        this.drawing = old;
        this.frame.height = (this.clock.blankLine - 1) * (this.clock.interlace ? 2 : 1);
        if (this.clock.interlace) {
            // Keep the opposite field for weaving.
            this.drawing.pixels.set(this.frame.pixels);
            this.drawing.widths.set(this.frame.widths);
        }
    }

    // Commit only the pixels before the bus write. HDMA uses the same path.
    render(end: number, firstObject: number) {
        const {line, lineStart, field, interlace} = this.clock;
        if (!line || this.clock.vblank || end <= 0) return;
        if (lineStart !== this.lineStart) {
            this.lineStart = lineStart;
            this.drawn = 0;
        }
        const start = this.drawn;
        end = Math.min(end, 256);
        if (start >= end) return;
        this.drawn = end;
        const r = this.r, mode = r[5] & 7;
        const row = interlace ? (line - 1) * 2 + field : line - 1;
        const offset = row * 512;
        const pixels = this.drawing.pixels, widths = this.drawing.widths;
        const wide = mode === 5 || mode === 6 || !!(r[0x33] & 8);
        if (!start) widths[row] = 256;
        if (wide && widths[row] !== 512) {
            for (let x = start - 1; x >= 0; x--) {
                pixels[offset + 2*x] = pixels[offset + 2*x + 1] = pixels[offset + x];
            }
            widths[row] = 512;
        }
        const scale = widths[row] >>> 8;
        if (r[0] & 128) {
            pixels.fill(0, offset + scale * start, offset + scale * end);
            return;
        }
        const backdrop = this.cgram[0] | (32 << 16);
        this.main.fill(backdrop, start, end);
        this.sub.fill(backdrop, start, end);
        this.windows(start, end);
        const enabled = r[0x2c] | r[0x2d];
        this.objects(start, end, line - 1, mode, firstObject);
        if (mode === 7) {
            if (enabled & 1) this.affine(start, end, line, 0);
            if (enabled & 2 && r[0x33] & 64) this.affine(start, end, line, 1);
        } else {
            for (let bg = 0; bg < depth[mode].length; bg++) {
                if (enabled & (1 << bg)) this.background(start, end, line, mode, bg);
            }
        }
        for (let x = start; x < end; x++) {
            const a = this.main[x], b = this.sub[x];
            const color = this.compose(a, b, x);
            if (scale === 2) pixels[offset + 2*x] = wide ? this.compose(b, x ? this.main[x-1] : backdrop, x) : color;
            pixels[offset + scale*(x+1) - 1] = color;
        }
    }

    private windows(start: number, end: number) {
        const r = this.r;
        this.masks.fill(0, start, end);
        for (let i = 0; i < 6; i++) {
            const config = r[0x23 + (i >> 1)] >> (4 * (i & 1));
            if (!(config & 10)) continue;
            const op = (r[0x2a + (i >> 2)] >> (2 * (i & 3))) & 3;
            for (let x = start; x < end; x++) {
                const a = (x >= r[0x26] && x <= r[0x27]) !== !!(config & 1);
                const b = (x >= r[0x28] && x <= r[0x29]) !== !!(config & 4);
                const covered = !(config & 2) ? b : !(config & 8) ? a :
                    op === 0 ? a || b : op === 1 ? a && b : op === 2 ? a !== b : a === b;
                if (covered) this.masks[x] |= 1 << i;
            }
        }
    }

    private compose(a: number, b: number, x: number) {
        const r = this.r, control = r[0x30], math = r[0x31];
        const window = this.masks[x] & 32 ? 2 : 1;
        const black = !!((control >> 6) & window);
        let color = black ? 0 : a & 32767;
        if ((math & (a >>> 16) & 63) && !((control >> 4) & window)) {
            const transparent = !(b >>> 24);
            const half = !black && (math & 64) && (!(control & 2) || !transparent) ? 1 : 0;
            color = mix(color, control & 2 && !transparent ? b & 32767 : this.fixed, !!(math & 128), half);
        }
        return light(color, r[0] & 15);
    }

    private plot(x: number, layer: number, pixel: number, screens = 3) {
        const r = this.r, mask = this.masks[x] & layer;
        if (screens & 1 && r[0x2c] & layer && !(r[0x2e] & mask) && pixel > this.main[x]) this.main[x] = pixel;
        if (screens & 2 && r[0x2d] & layer && !(r[0x2f] & mask) && pixel > this.sub[x]) this.sub[x] = pixel;
    }

    private map(bg: number, x: number, y: number) {
        const sc = this.r[7 + bg];
        let addr = ((sc & 252) << 8) + ((y & 31) << 5) + (x & 31);
        if (sc & 1 && x & 32) addr += 1024;
        if (sc & 2 && y & 32) addr += sc & 1 ? 2048 : 1024;
        return this.vram[addr & 32767];
    }

    private planar(addr: number, bpp: number, bit: number) {
        const ram = this.vram;
        const a = ram[addr & 32767] >>> bit;
        let index = (a & 1) | ((a >> 7) & 2);
        if (bpp >= 4) {
            const b = ram[(addr + 8) & 32767] >>> bit;
            index |= ((b & 1) << 2) | ((b >> 5) & 8);
            if (bpp === 8) {
                const c = ram[(addr + 16) & 32767] >>> bit, d = ram[(addr + 24) & 32767] >>> bit;
                index |= ((c & 1) << 4) | ((c >> 3) & 32) | ((d & 1) << 6) | ((d >> 1) & 128);
            }
        }
        return index;
    }

    private background(start: number, end: number, line: number, mode: number, bg: number) {
        const r = this.r, layer = 1 << bg;
        const bpp = depth[mode][bg], base = ((r[11 + (bg >> 1)] >> (4 * (bg & 1))) & 15) << 12;
        const big = !!(r[5] & (16 << bg)), hires = mode === 5 || mode === 6;
        const sx = big || hires ? 4 : 3, sy = big ? 4 : 3;
        const block = r[6] & layer ? (r[6] >> 4) + 1 : 1;
        line -= (line - 1) % block;
        if (hires && this.clock.interlace) line = 2 * line + (block === 1 ? this.clock.field : 0);
        const h = this.scroll[bg * 2], v = this.scroll[bg * 2 + 1];
        const opt = mode === 2 || mode === 4 || mode === 6;
        const low = ranks[mode][2*bg], high = mode === 1 && bg === 2 && r[5] & 8 ? 11 : ranks[mode][2*bg+1];
        const scale = hires ? 2 : 1;
        // Cache only the current eight-pixel sliver, never across a bus
        // write. No VRAM invalidation or decoded tile store is required.
        let last = -1, addr = 0, flip = 0, rank = 0, pal = 0;
        for (let i = start * scale; i < end * scale; i++) {
            const x = hires ? i >> 1 : i;
            const sample = r[6] & layer ? (x - x % block) * scale : i;
            let px = sample + h * scale, py = line + v;
            if (opt) {
                const fine = Math.floor(sample / scale) + (h & 7);
                if (fine >= 8) {
                    const tx = ((fine - 8 + (this.scroll[4] & ~7)) * scale) >> (hires || r[5] & 64 ? 4 : 3);
                    const shift = r[5] & 64 ? 4 : 3;
                    const a = this.map(2, tx, this.scroll[5] >> shift);
                    const b = mode === 4 ? a & 0x8000 ? a : 0 : this.map(2, tx, (this.scroll[5] + 8) >> shift);
                    if (a & (layer << 13) && !(mode === 4 && b)) px = (fine + (a & ~7)) * scale + (sample & (scale - 1));
                    if (b & (layer << 13)) py = line + b;
                }
            }
            const key = (px & 0x7f8) | ((py & 2047) << 11);
            if (key !== last) {
                last = key;
                const entry = this.map(bg, px >> sx, py >> sy);
                flip = entry & 0x4000 ? 0 : 7;
                const tx = entry & 0x4000 ? ~px : px;
                const ty = entry & 0x8000 ? ~py : py;
                const tile = (entry + (sx === 4 && tx & 8 ? 1 : 0) + (big && ty & 8 ? 16 : 0)) & 1023;
                addr = base + tile * bpp * 4 + (ty & 7);
                rank = entry & 0x2000 ? high : low;
                pal = (entry >> 10) & 7;
            }
            const value = this.planar(addr, bpp, flip ^ (px & 7));
            if (!value) continue;
            const color = bpp === 8 ? r[0x30] & 1 ? direct(value, pal) : this.cgram[value] :
                this.cgram[(mode ? 0 : bg * 32) + (pal << bpp) + value];
            this.plot(x, layer, (rank << 24) | (layer << 16) | color, hires ? i & 1 ? 1 : 2 : 3);
        }
    }

    private affine(start: number, end: number, line: number, bg: number) {
        const r = this.r, m = this.matrix, layer = 1 << bg;
        const cx = signed13(m[4]), cy = signed13(m[5]);
        const dx = clip(m[6] - cx), dy = clip(m[7] - cy);
        const size = (r[6] >> 4) + 1;
        if (r[6] & 1) line -= (line - 1) % size;
        if (r[0x1a] & 2) line ^= 255;
        const u = (m[0]*dx & ~63) + (m[1]*dy & ~63) + (m[1]*line & ~63) + (cx << 8);
        const v = (m[2]*dx & ~63) + (m[3]*dy & ~63) + (m[3]*line & ~63) + (cy << 8);
        const repeat = r[0x1a] >> 6;
        for (let x = start; x < end; x++) {
            let sample = r[6] & layer ? x - x % size : x;
            if (r[0x1a] & 1) sample ^= 255;
            const px = (u + m[0]*sample) >> 8, py = (v + m[2]*sample) >> 8;
            const outside = (px | py) & ~1023;
            if (outside && repeat === 2) continue;
            const tile = outside && repeat === 3 ? 0 : this.vram[((py & 1016) << 4) | ((px >> 3) & 127)] & 255;
            const raw = this.vram[tile * 64 + (py & 7) * 8 + (px & 7)] >> 8;
            const value = bg ? raw & 127 : raw;
            if (!value) continue;
            const rank = ranks[7][2 * bg + (raw >> 7)];
            const color = !bg && r[0x30] & 1 ? direct(value, 0) : this.cgram[value];
            this.plot(x, layer, (rank << 24) | (layer << 16) | color);
        }
    }

    private objects(start: number, end: number, y: number, mode: number, first: number) {
        const o = this.oam, r = this.r, sizes = (r[1] >> 5) * 2;
        const interlace = !!(r[0x33] & 2);
        let count = 0;
        for (let i = 0; i < 128; i++) {
            const id = (first + i) & 127;
            const attr = o[512 + (id >> 2)] >> ((id & 3) * 2);
            const size = sizes + ((attr >> 1) & 1);
            if (((y - o[id*4+1]) & 255) >= (objHeight[size] >> +interlace)) continue;
            const left = o[id*4] - ((attr & 1) << 8);
            if (left !== -256 && left + objWidth[size] <= 0) continue;
            if (count === 32) { this.overflow |= 64; break; }
            this.selected[count++] = id;
        }
        // Fetch slivers in reverse order. Earlier objects replace later
        // objects even when they have a lower background priority.
        let fetched = 0;
        while (count) {
            const id = this.selected[--count], pos = id * 4;
            const attr = o[512 + (id >> 2)] >> ((id & 3) * 2);
            const size = sizes + ((attr >> 1) & 1), width = objWidth[size];
            const left = o[pos] - ((attr & 1) << 8);
            const tile = o[pos+2], flags = o[pos+3], palette = (flags >> 1) & 7;
            const base = ((r[1] & 7) << 13) + (flags & 1 ? (((r[1] >> 3) & 3) + 1) << 12 : 0);
            const rank = ranks[mode][8 + ((flags >> 4) & 3)];
            let row = (y - o[pos+1]) & 255;
            if (interlace) row = row * 2 + this.clock.field;
            if (flags & 128) row ^= width - 1;
            for (let col = 0; col < width; col += 8) {
                const x0 = left + col;
                if (left !== -256 && (x0 <= -8 || x0 >= 256)) continue;
                if (++fetched > 34) { this.overflow |= 128; return; }
                if (!((r[0x2c] | r[0x2d]) & 16)) continue;
                const tx = flags & 64 ? width - 8 - col : col;
                const name = ((tile + (tx >> 3)) & 15) | ((tile + ((row >> 3) << 4)) & 240);
                const addr = base + 16 * name + (row & 7);
                for (let x = Math.max(start, x0); x < Math.min(end, x0+8); x++) {
                    const value = this.planar(addr, 4, flags & 64 ? x - x0 : 7 - (x - x0));
                    if (!value) continue;
                    const color = this.cgram[128 + (palette << 4) + value];
                    const pixel = (rank << 24) | (palette & 4 ? 16 << 16 : 0) | color;
                    if (r[0x2c] & 16 && !(r[0x2e] & this.masks[x] & 16)) this.main[x] = pixel;
                    if (r[0x2d] & 16 && !(r[0x2f] & this.masks[x] & 16)) this.sub[x] = pixel;
                }
            }
        }
    }
}

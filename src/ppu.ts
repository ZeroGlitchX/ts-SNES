import { Video } from "./video.js";
import type { Timing } from "./timing.js";

// Memory ports shared by the CPU, DMA and HDMA.
export class Ppu {
    readonly vram = new Uint16Array(32768);
    readonly cgram = new Uint16Array(256);
    readonly oam = new Uint8Array(544);
    readonly registers = new Uint8Array(0x34);
    readonly video: Video;
    private vm = 0;
    private buffer = 0;
    private cg = 0;
    private cgLatch = 0;
    private oa = 0;
    private oaLatch = 0;
    private h = 0;
    private v = 0;
    private latched = false;
    private highH = false;
    private highV = false;
    private ppu1 = 0;
    private ppu2 = 0;

    constructor(private readonly clock: Timing) {
        this.video = new Video(clock, this.registers, this.vram, this.oam, this.cgram);
        this.reset();
    }

    private get firstObject() { return this.registers[3] & 128 ? (this.oa >> 2) & 127 : 0; }

    finishLine() { this.video.render(256, this.firstObject); }

    vblank() {
        this.video.publish();
        if (!(this.registers[0] & 128)) this.reloadOam();
    }

    private reloadOam() {
        this.oa = (this.registers[2] << 1) | ((this.registers[3] & 1) << 9);
    }

    reset() {
        this.registers.fill(0);
        this.registers[0] = 128;
        this.video.reset();
        this.vm = this.buffer = this.cg = this.cgLatch = this.oa = this.oaLatch = 0;
        this.h = this.v = this.ppu1 = this.ppu2 = 0;
        this.latched = this.highH = this.highV = false;
        this.clock.overscan = this.clock.interlace = false;
    }

    latch() {
        this.h = this.clock.dot;
        this.v = this.clock.line;
        this.latched = true;
    }

    private get blank() { return !!(this.registers[0] & 128) || this.clock.vblank; }
    private get oamIndex() { return this.oa < 512 ? this.oa : 512 | (this.oa & 31); }
    private get word() {
        const bits = (this.registers[0x15] >>> 2) & 3;
        if (!bits) return this.vm & 0x7fff;
        // Rotate the low 8, 9 or 10 bits three places to the left.
        const mask = (1 << (7 + bits)) - 1;
        return ((this.vm & ~mask) | ((this.vm << 3) & mask) | ((this.vm >>> (4 + bits)) & 7)) & 0x7fff;
    }

    private prefetch() { this.buffer = this.blank ? this.vram[this.word] : 0; }
    private increment(high: boolean, reading: boolean) {
        const mode = this.registers[0x15];
        if (high !== !!(mode & 128)) return;
        if (reading) this.prefetch();
        const step = mode & 2 ? 128 : mode & 1 ? 32 : 1;
        this.vm = (this.vm + step) & 65535;
    }

    write(port: number, value: number) {
        if (port >= 0x34) return;
        const r = this.registers;
        if (port <= 0x14 || port >= 0x1a) {
            this.video.render((this.clock.h - 88) >> 2, this.firstObject);
            this.video.write(port, value);
        }
        if (!port && r[0] & 128 && this.clock.line === this.clock.blankLine) this.reloadOam();
        r[port] = value;
        switch (port) {
            case 0x02: case 0x03: this.reloadOam(); break;
            case 0x04:
                if (!(this.oa & 1)) this.oaLatch = value;
                if (this.blank) {
                    if (this.oa >= 512) this.oam[this.oamIndex] = value;
                    else if (this.oa & 1) {
                        this.oam[this.oa - 1] = this.oaLatch;
                        this.oam[this.oa] = value;
                    }
                }
                this.oa = (this.oa + 1) & 1023;
                break;
            case 0x16: this.vm = (this.vm & 0xff00) | value; this.prefetch(); break;
            case 0x17: this.vm = (this.vm & 255) | (value << 8); this.prefetch(); break;
            case 0x18: case 0x19: {
                const high = port === 0x19;
                if (this.blank) {
                    const addr = this.word, old = this.vram[addr];
                    this.vram[addr] = high ? (old & 255) | (value << 8) : (old & 0xff00) | value;
                }
                this.increment(high, false);
                break;
            }
            case 0x21: this.cg = value << 1; break;
            case 0x22:
                if (!(this.cg & 1)) this.cgLatch = value;
                else if (this.blank || this.clock.hblank) {
                    this.cgram[this.cg >>> 1] = this.cgLatch | ((value & 127) << 8);
                }
                this.cg = (this.cg + 1) & 511;
                break;
            case 0x33:
                this.clock.overscan = !!(value & 4);
                this.clock.interlace = !!(value & 1);
                break;
        }
    }

    read(port: number, mdr: number, peek: boolean, latchEnabled: boolean): number {
        let value: number;
        switch (port) {
            case 0x34: case 0x35: case 0x36: {
                // Also a general-purpose signed multiplier during forced blank.
                const product = this.video.factor * (this.registers[0x1c] << 24 >> 24);
                value = (product >> (8 * (port - 0x34))) & 255;
                break;
            }
            case 0x37:
                if (!peek && latchEnabled) this.latch();
                return mdr;
            case 0x38:
                value = this.oam[this.oamIndex];
                if (!peek) this.oa = (this.oa + 1) & 1023;
                break;
            case 0x39: case 0x3a:
                value = port === 0x39 ? this.buffer & 255 : this.buffer >>> 8;
                if (!peek) this.increment(port === 0x3a, true);
                break;
            case 0x3b:
                value = this.cgram[this.cg >>> 1];
                value = this.cg & 1 ? (this.ppu2 & 128) | (value >>> 8) : value & 255;
                if (!peek) this.cg = (this.cg + 1) & 511;
                break;
            case 0x3c:
                value = this.highH ? (this.ppu2 & 254) | (this.h >>> 8) : this.h & 255;
                if (!peek) this.highH = !this.highH;
                break;
            case 0x3d:
                value = this.highV ? (this.ppu2 & 254) | (this.v >>> 8) : this.v & 255;
                if (!peek) this.highV = !this.highV;
                break;
            case 0x3e: value = this.video.overflow | (this.ppu1 & 16) | 1; break;
            case 0x3f:
                value = (this.clock.field << 7) | ((!latchEnabled || this.latched) ? 64 : 0) | (this.ppu2 & 32) | (this.clock.pal ? 16 : 0) | 3;
                if (!peek) {
                    this.highH = this.highV = false;
                    if (latchEnabled) this.latched = false;
                }
                break;
            default: return mdr;
        }
        if (!peek) {
            if (port <= 0x3a || port === 0x3e) this.ppu1 = value;
            else this.ppu2 = value;
        }
        return value;
    }
}

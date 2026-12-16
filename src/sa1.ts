import { Cpu } from "./cpu.js";

// Nintendo Book II §1. The SA-1 is another 65C816 with a private bus.
// Register indexes below are offsets from $2200. The two CPUs see
// different ports, write masks and projections of the same memory.
const ROM = 1, BW = 2, IRAM = 3;
const signed = (n: number) => n << 16 >> 16;
const isRom = (a: number) => (a & 0x408000) === 0x8000 || a >= 0xc00000;
const accumulator = 2 ** 40;

export class Sa1 {
    readonly cpu: Cpu;
    private readonly iram = new Uint8Array(2048);
    private readonly r = new Uint8Array(0x5c);
    private residue = 0;
    private hostFlags = 0;
    private flags = 0;
    irqSample = false;
    nmiSample = false;
    nmiPending = false;

    // Clock time may lead the host by the tail of one CPU instruction.
    // Delay its writes until their actual bus strobes reach the host.
    ticks = 0;
    private target = 0;
    private resource = 0;
    private busyUntil = 0;
    private readonly writes = new Uint32Array(4);
    private readonly at = new Float64Array(4);
    private pending = 0;
    private h = 0;
    private v = 0;
    private latched = 0;
    pal = false;

    private result = 0;
    private overflow = 0;
    private product = 0;
    private ready = 0;
    private bit = 0;
    private remaining = 0;
    private transfer = 0;
    private convert = false;
    private row = 0;

    constructor(private readonly rom: (offset: number) => number, private readonly ram: Uint8Array) {
        this.cpu = new Cpu(this);
        this.reset(0);
    }

    reset(tick: number) {
        this.r.fill(0);
        this.r[0] = 0x20;
        this.r.set([0,1,2,3],0x20);
        this.r[0x28] = 15;
        this.ticks = this.target = tick;
        this.irqSample = this.nmiSample = this.nmiPending = this.convert = false;
        this.residue = this.hostFlags = this.flags = this.resource = this.busyUntil = 0;
        this.pending = this.h = this.v = this.latched = this.bit = 0;
        this.result = this.product = this.overflow = this.ready = 0;
        this.remaining = this.transfer = this.row = 0;
        this.at.fill(0);
        this.writes.fill(0);
        this.cpu.reset();
    }

    state(device: (owner: object, names: string) => void) {
        device(this,"iram r residue hostFlags flags irqSample nmiSample nmiPending ticks target resource busyUntil");
        device(this,"writes at pending h v latched result overflow product ready bit remaining transfer convert row");
    }

    validate(tick: number) {
        const cpu = this.cpu;
        if (this.target !== tick || this.ticks < tick || this.ticks > tick+96 ||
            this.pending < 0 || this.pending > this.writes.length ||
            this.at.some((at,i) => i < this.pending && (!Number.isSafeInteger(at) ||
                at <= tick || at > this.ticks || (i > 0 && at <= this.at[i-1]))) ||
            this.resource < 0 || this.resource > IRAM || this.busyUntil > tick+12 ||
            this.h < 0 || this.h >= 2048 || this.v < 0 || this.v >= 512 ||
            this.bit < 0 || this.bit > 0x7ffffff || this.row < 0 || this.row > 15 ||
            this.remaining < 0 || this.remaining > 65535 || this.transfer < 0 || this.transfer > 8 ||
            this.result < 0 || this.result >= accumulator || this.product < 0 || this.product >= accumulator ||
            this.ready > this.ticks+12 || (this.flags & ~0xf0) || (this.hostFlags & ~0xa0) ||
            [cpu.pc,cpu.s,cpu.d,cpu.a,cpu.x,cpu.y].some(v => v < 0 || v > 65535) ||
            [cpu.pb,cpu.db,cpu.p,this.residue].some(v => v < 0 || v > 255)) throw new Error("Invalid SA-1 state");
    }

    private word(i: number) { return this.r[i] | this.r[i+1] << 8; }
    private long(i: number) { return this.word(i) | this.r[i+2] << 16; }
    private increment(i: number) {
        this.r[i]++;
        if (!this.r[i]) {
            this.r[i+1]++;
            if (!this.r[i+1]) this.r[i+2]++;
        }
    }

    // Four 1 MiB windows. Bit 7 independently projects each selection
    // into its corresponding group of 32 half-banks.
    private program(a: number) {
        const linear = a >= 0xc00000;
        const offset = linear ? a & 0x3fffff :
            (a & 0x800000) >> 2 | (a & 0x3f0000) >> 1 | (a & 0x7fff);
        const page = this.r[0x20 + (offset >> 20)];
        return this.rom(linear || page & 128 ? (page & 7) << 20 | (offset & 0xfffff) : offset);
    }

    private writable(offset: number) {
        return !!((this.r[0x26] | this.r[0x27]) & 128) ||
            (offset & 0x3ffff) >= (256 << (this.r[0x28] & 15));
    }

    get irq() { return !!(this.hostFlags & this.r[1]); }
    get irqLine() { return !!(this.flags & this.r[10] & 0xe0); }

    hostRead(a: number, peek: boolean) {
        if (isRom(a)) {
            if ((a & ~1) === 0xffea && this.r[9] & 16) return this.r[12 + (a & 1)];
            if ((a & ~1) === 0xffee && this.r[9] & 64) return this.r[14 + (a & 1)];
            return this.program(a);
        }
        if (!(a & 0x400000)) {
            const addr = a & 65535;
            if (addr === 0x2300) return this.hostFlags | (this.r[9] & 0x5f);
            if ((addr & 0xf800) === 0x3000) return this.iram[a & 2047];
            if (addr < 0x6000) return;
            a = (this.r[0x24] & 31) << 13 | (a & 8191);
        } else if (a >= 0x500000) return;
        if (this.convert) return this.convertTile(a,peek);
        return this.ram[a & (this.ram.length-1)];
    }

    hostWrite(a: number, data: number) {
        const r = this.r;
        if (!(a & 0x400000)) {
            const addr = a & 65535;
            if ((addr & 0xff00) === 0x2200) {
                const i = addr & 255;
                if (i === 0) {
                    if (r[0] & 32 && !(data & 32)) {
                        r[0x2a] = 0;
                        this.ticks = this.target;
                        this.pending = 0;
                        this.at.fill(0);
                        this.writes.fill(0);
                        this.irqSample = this.nmiSample = this.nmiPending = false;
                        this.cpu.reset();
                    }
                    this.flags |= data & 0x90;
                    if (data & r[10] & 16) this.nmiPending = true;
                } else if (i === 2) this.hostFlags &= ~data;
                else if (i >= 0x31 && i <= 0x37) return this.setupDma(i,data);
                else if (i > 8 && !(i >= 0x20 && i <= 0x24 || i === 0x26 || i === 0x28 || i === 0x29)) return;
                r[i] = data;
                return;
            }
            if ((addr & 0xf800) === 0x3000) {
                if (r[0x29] & (1 << ((a >> 8) & 7))) this.iram[a & 2047] = data;
                return;
            }
            if (addr < 0x6000 || addr >= 0x8000) return;
            a = (r[0x24] & 31) << 13 | (a & 8191);
        } else if (a >= 0x500000) return;
        if (this.writable(a)) this.ram[a & (this.ram.length-1)] = data;
    }

    // Main CPU and DMA have priority when both buses need the same chip.
    occupy(a: number, duration: number) {
        this.resource = isRom(a) ? ROM : (a & 0x40f800) === 0x3000 ? IRAM :
            (a & 0x40e000) === 0x6000 || (a & 0xf00000) === 0x400000 ? BW : 0;
        this.busyUntil = this.target + duration;
    }

    private wait(chip: number) {
        return this.resource === chip && this.ticks < this.busyUntil ? chip === ROM ? 2 : 4 : 0;
    }

    private elapse(clocks: number) {
        this.ticks += clocks;
        const mode = this.r[0x10], span = mode & 128 ? 2048 : 1364;
        const h = this.h + clocks;
        const match = (mode & 1) ? (this.word(0x12) & 511) * 4 : 0;
        const line = this.word(0x14) & 511;
        if ((mode & 1) && this.h < match && match < span && h >= match &&
            (!(mode & 2) || this.v === line)) this.flags |= 64;
        this.h = h;
        if (h >= span) {
            this.h -= span;
            if (++this.v >= (mode & 128 ? 512 : this.pal ? 312 : 262)) this.v = 0;
            if ((mode & 3) && this.h >= match && (!(mode & 2) || this.v === line)) this.flags |= 64;
        }
    }

    private cycle(clocks: number) {
        this.irqSample = this.irqLine;
        this.nmiSample = this.nmiPending;
        this.elapse(clocks);
    }
    idle() { this.cycle(2); }

    // A nonsequential transfer discards the ROM word prefetch. Conditional
    // branches pay this cost only for an odd destination (Book II §1-5.6).
    jump(target: number) {
        if (isRom(target)) this.cycle(2 + this.wait(ROM));
    }

    advance(clocks: number) {
        const previous = this.target;
        this.target += clocks;
        // If the last instruction crossed a slice boundary, its concurrent
        // transfer must catch up before committing the instruction's writes.
        if (this.remaining && this.ticks > previous) this.parallel(Math.min(this.ticks,this.target)-previous);
        if (this.pending) this.commit();
        while (this.ticks < this.target) {
            const asleep = this.r[0] & 0x60 || this.cpu.stopped ||
                (this.cpu.waiting && !this.irqLine && !this.nmiPending && !(this.r[0x10] & 3));
            const start = this.ticks;
            if (this.remaining && (asleep || !this.concurrent)) {
                this.elapse(this.dmaByte(this.target-start));
            } else if (asleep) {
                this.elapse(Math.min(1364,this.target-start));
            } else {
                const copying = this.remaining;
                this.cpu.step();
                if (copying) this.parallel(Math.min(this.ticks,this.target)-start);
                if (this.pending) this.commit();
            }
        }
    }

    private bwAddress(a: number) {
        if (a & 0x400000) return a;
        const page = this.r[0x25];
        return (page & (page & 128 ? 127 : 31)) << 13 | (a & 8191) | (page & 128 ? 0x600000 : 0x400000);
    }

    read(a: number, kind = "read"): number {
        if (kind === "vector") {
            if ((a & ~1) === 0xfffc) return this.r[3 + (a & 1)];
            if ((a & 0xffee) === 0xffea) return this.r[5 + (a & 1)];
            if ((a & 0xffee) === 0xffee) return this.r[7 + (a & 1)];
        }
        if (isRom(a)) {
            this.cycle(2 + this.wait(ROM));
            return this.residue = this.program(a);
        }
        if ((a & 0x40f800) === 0 || (a & 0x40f800) === 0x3000) {
            this.cycle(2 + this.wait(IRAM));
            return this.residue = this.iram[a & 2047];
        }
        if ((a & 0x40e000) === 0x6000 || (a & 0xc00000) === 0x400000) {
            this.cycle(4 + this.wait(BW));
            const offset = this.bwAddress(a), mask = this.ram.length-1;
            if (!(offset & 0x200000)) return this.residue = this.ram[offset & mask];
            const bits = this.r[0x3f] & 128 ? 2 : 4;
            return this.residue = (this.ram[((offset * bits) >> 3) & mask] >> (offset * bits & 7)) & ((1 << bits)-1);
        }
        this.cycle(2);
        if ((a & 0x40ff00) === 0x2300) this.residue = this.status(a & 255);
        return this.residue;
    }

    write(a: number, data: number) {
        const chip = (a & 0x40e000) === 0x6000 || (a & 0xc00000) === 0x400000 ? BW :
            (a & 0x40f800) === 0 || (a & 0x40f800) === 0x3000 ? IRAM : 0;
        this.cycle(chip === BW ? 4+this.wait(BW) : chip ? 2+this.wait(chip) : 2);
        this.residue = data & 255;
        if (this.ticks <= this.target) return this.store(a,this.residue);
        this.at[this.pending] = this.ticks;
        this.writes[this.pending++] = (a << 8) | this.residue;
    }

    private commit() {
        while (this.pending && this.at[0] <= this.target) {
            const entry = this.writes[0];
            this.store(entry >>> 8, entry & 255);
            this.pending--;
            if (this.pending) {
                this.writes.copyWithin(0,1,this.pending+1);
                this.at.copyWithin(0,1,this.pending+1);
            }
            // Completed writes must leave identical slot bytes whether
            // the host ran a whole instruction or several shorter slices.
            this.at[this.pending] = this.writes[this.pending] = 0;
        }
    }

    private store(a: number, data: number) {
        if ((a & 0x40ff00) === 0x2200) return this.port(a & 255,data);
        if ((a & 0x40f800) === 0 || (a & 0x40f800) === 0x3000) {
            if (this.r[0x2a] & (1 << ((a >> 8) & 7))) this.iram[a & 2047] = data;
        } else if ((a & 0x40e000) === 0x6000 || (a & 0xc00000) === 0x400000) {
            let offset = this.bwAddress(a);
            if (offset & 0x200000) {
                const bits = this.r[0x3f] & 128 ? 2 : 4;
                const shift = (offset * bits) & 7, mask = ((1 << bits)-1) << shift;
                offset = offset * bits >> 3;
                data = (this.ram[offset & (this.ram.length-1)] & ~mask) | ((data << shift) & mask);
            }
            if (this.writable(offset)) this.ram[offset & (this.ram.length-1)] = data;
        }
    }

    private port(i: number, data: number) {
        const r = this.r;
        if (i >= 0x31 && i <= 0x37) return this.setupDma(i,data);
        if (!(i >= 9 && i <= 0x15 || i === 0x25 || i === 0x27 || i === 0x2a ||
            i === 0x30 || i === 0x38 || i === 0x39 || i >= 0x3f && i <= 0x54 ||
            i >= 0x58 && i <= 0x5b)) return;
        const before = r[i];
        r[i] = data;
        switch (i) {
            case 9: this.hostFlags |= data & 128; break;
            case 10:
                if (this.flags & data & ~before & 16) this.nmiPending = true;
                break;
            case 11:
                this.flags &= ~data;
                if (data & 16) this.nmiPending = false;
                break;
            case 0x11: this.h = this.v = 0; break;
            case 0x30:
                if (!(data & 128)) {
                    this.remaining = this.transfer = this.row = 0;
                    this.convert = false;
                }
                break;
            case 0x47: case 0x4f:
                if ((r[0x30] & 0xb0) === 0xa0) this.convertRow(i-7);
                break;
            case 0x50:
                if (data & 2) this.result = this.product = this.ready = this.overflow = 0;
                break;
            case 0x54: this.math(); break;
            case 0x58:
                if (!(data & 128)) this.nextBits();
                break;
            case 0x5b: this.bit = (this.long(0x59) & ~1) << 3; break;
        }
    }

    private status(i: number) {
        if (i === 1) return this.flags | (this.r[0] & 15);
        if (i >= 2 && i <= 5) {
            if (i === 2) this.latched = (this.v << 16) | (this.h >> 2);
            return (this.latched >> ((i-2)*8)) & 255;
        }
        if (i >= 6 && i <= 11) {
            if (this.ready && this.ticks >= this.ready) {
                this.result = this.product;
                this.ready = 0;
            }
            if (i === 11) return this.overflow;
            return i === 10 ? Math.floor(this.result / 0x100000000) : this.result >> ((i-6)*8) & 255;
        }
        if (i === 12 || i === 13) {
            const a = (this.bit >> 3) + (i-12);
            const value = (this.bitByte(a) | this.bitByte(a+1) << 8) >> (this.bit & 7);
            if (i === 13 && (this.r[0x58] & 128)) this.nextBits();
            return value & 255;
        }
        return this.residue;
    }

    private bitByte(a: number) {
        a &= 0xffffff;
        return this.program(isRom(a) ? a : 0x8000 | (a & 32767));
    }

    private nextBits() {
        this.bit = (this.bit + ((this.r[0x58] & 15) || 16)) & 0x7ffffff;
    }

    private math() {
        if (this.ticks >= this.ready) this.result = this.product;
        const mode = this.r[0x50], a = signed(this.word(0x51)), b = this.word(0x53);
        this.overflow = 0;
        if (mode & 2) {
            const sum = (this.result >= accumulator/2 ? this.result-accumulator : this.result) + a * signed(b);
            if (sum < -accumulator/2 || sum >= accumulator/2) this.overflow = 128;
            this.product = (sum + accumulator) % accumulator;
        } else if (mode & 1) {
            // The quotient is signed but the remainder is always nonnegative.
            const q = b ? Math.floor(a/b) : a < 0 ? 1 : -1;
            const rem = b ? a - q*b : Math.abs(a);
            this.product = rem * 65536 + (q & 65535);
            this.r[0x51] = this.r[0x52] = 0;
        } else this.product = (a * signed(b)) >>> 0;
        this.r[0x53] = this.r[0x54] = 0;
        this.ready = this.ticks + (mode & 2 ? 12 : 10);
    }

    private setupDma(i: number, data: number) {
        this.r[i] = data;
        if (i === 0x31 && data & 128) this.convert = false;
        const mode = this.r[0x30];
        if (!(mode & 128)) return;
        if (mode & 32) {
            if (i === 0x36 && mode & 16) {
                this.convert = true;
                this.hostFlags |= 32;
            }
        } else if (i === (mode & 4 ? 0x37 : 0x36)) {
            this.remaining = this.word(0x38);
            this.transfer = 0;
            if (!this.remaining) this.flags |= 32;
        }
    }

    // DPrio applies only to transfers between the two RAMs (Book II §1-9).
    // With CPU priority, data progresses alongside the instruction stream.
    private get concurrent() {
        const mode = this.r[0x30] & 0x47;
        return mode === 1 || mode === 6;
    }

    private parallel(clocks: number) {
        while (clocks > 0 && this.remaining) clocks -= this.dmaByte(clocks);
    }

    // Account for partial bytes even when the host reads a transfer in flight.
    private dmaByte(budget: number) {
        const mode = this.r[0x30], src = mode & 3, bw = !!(mode & 4);
        if (!this.transfer) {
            const from = src === 0 ? ROM : src === 1 ? BW : IRAM;
            this.transfer = (bw || src ? 4 : 2) + Math.max(this.wait(from),this.wait(bw ? BW : IRAM));
        }
        const elapsed = Math.min(budget,this.transfer);
        this.transfer -= elapsed;
        if (this.transfer) return elapsed;
        const a = this.long(0x32), b = this.long(0x35), mask = this.ram.length-1;
        if (!bw && src <= 1) this.iram[b & 2047] = src ? this.ram[a & mask] : this.program(a);
        if (bw && (src === 0 || src === 2)) this.ram[b & mask] = src ? this.iram[a & 2047] : this.program(a);
        this.increment(0x32);
        this.increment(0x35);
        if (!--this.remaining) this.flags |= 32;
        this.r[0x38] = this.remaining;
        this.r[0x39] = this.remaining >> 8;
        return elapsed;
    }

    private get depth() { return 8 >> Math.min(this.r[0x31] & 3,2); }

    // One output row per pair of bitplanes, most significant pixel first.
    private planar(dst: number, depth: number, src: number, packed: boolean, save: boolean) {
        let wanted = 0;
        for (let plane = 0; plane < depth; plane++) {
            let value = 0;
            for (let x = 0; x < 8; x++) {
                const bit = x*depth + plane;
                const pixel = packed ? this.ram[(src+(bit >> 3)) & (this.ram.length-1)] >> (bit & 7) :
                    this.r[src+x] >> plane;
                value = value << 1 | (pixel & 1);
            }
            const index = (dst + (plane >> 1)*16 + (plane & 1)) & 2047;
            if (save) this.iram[index] = value;
            if (!plane) wanted = value;
        }
        return wanted;
    }

    // Type 1: CPU DMA sees tiled data at a packed BW-RAM source.
    private convertTile(a: number, peek: boolean) {
        const depth = this.depth, size = depth*8, base = this.word(0x35);
        const offset = (a-this.long(0x32)) & (this.ram.length-1);
        if (!(offset & (size-1))) {
            const width = 1 << Math.min(this.r[0x31] >> 2 & 7,5);
            const tile = offset / size;
            const first = this.long(0x32) + (Math.floor(tile/width)*width*8 + tile%width)*depth;
            for (let y = 0; y < 8; y++) {
                const data = this.planar(base+2*y,depth,first+y*width*depth,true,!peek);
                if (peek) return data;
            }
        }
        return this.iram[(base + (offset & (size-1))) & 2047];
    }

    // Type 2: the two sets of eight pixel registers feed alternate rows.
    private convertRow(src: number) {
        const depth = this.depth, base = this.word(0x35) & ~(depth*16-1);
        const dst = base + (this.row & 8)*depth + (this.row & 7)*2;
        this.planar(dst,depth,src,false,true);
        this.row = (this.row+1) & 15;
    }
}

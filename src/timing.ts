export type Edge = "init" | "hdma" | "raster" | "vblank" | "nmi-line" | "irq-line" | "joy" | "field";

export type Region = "NTSC-J" | "NTSC-U" | "PAL";

export function regionFor(country: number): Region {
    if (country === 0) return "NTSC-J";
    return (country >= 2 && country <= 12) || country === 17 ? "PAL" : "NTSC-U";
}

// Separate chips, CPU revision 2. Master time never stops for bus stalls.
// All deadlines are absolute. Events at a tick precede the bus sample at that tick.
export class Timing {
    accelerator?: { advance(ticks: number): void };
    ticks = 0;
    lineStart = 0;
    line = 0;
    field = 0;
    fields = 0;
    overscan = false;
    interlace = false;
    soundCycles = 0;
    soundPhase = 0;
    private lineEnd = 1364;
    private refresh = 538;
    private hdma = 1104;
    private init = 18;
    private nmi = Infinity;
    private joy = Infinity;
    private irq = Infinity;
    private irqMode = 0;
    private htime = 511;
    private vtime = 511;
    private previousLength = 1364;

    constructor(private readonly edge: (event: Edge) => void, private readonly sound?: (cycles: number) => void,
        readonly region: Region = "NTSC-U") {}

    get pal() { return this.region === "PAL"; }
    get masterHz() { return this.pal ? 21281370 : 945000000 / 44; }

    get h() { return this.ticks - this.lineStart; }
    get dot() {
        const h = this.h;
        if (this.lineEnd - this.lineStart === 1360) return h >>> 2;
        // Dots 323 and 327 take six ticks each.
        return (h - (h >= 1296 ? 2 : 0) - (h >= 1314 ? 2 : 0)) >>> 2;
    }
    private get lines() { return (this.pal ? 312 : 262) + (this.interlace && !this.field ? 1 : 0); }
    get blankLine() { return this.overscan ? 240 : 225; }
    get vblank() { return this.line >= this.blankLine; }
    get hblank() { return this.h < 4 || this.h >= 1096; }
    get samples() { return Math.floor(this.soundCycles / 32); }

    timer(mode: number, htime: number, vtime: number) {
        this.irqMode = mode & 0x30;
        this.htime = htime;
        this.vtime = vtime;
        this.irq = Infinity;
        this.scheduleIrq();
    }

    private scheduleIrq() {
        if (!this.irqMode || (this.irqMode & 32 && this.line !== this.vtime)) return;
        const h = this.irqMode & 16 ? this.htime : 0;
        if (h > 339) return;
        // The H=153 comparison is lost on the short and final scanlines.
        if (h === 153 && (this.lineEnd - this.lineStart === 1360 || this.line === this.lines - 1)) return;
        const at = this.lineStart + (h ? 14 + h * 4 : 1374 - this.previousLength);
        if (at > this.ticks) this.irq = at;
    }

    nextJoy(delay: number) { this.joy = this.ticks + delay; }

    private newLine() {
        // Display writes have already committed pixels up to their dot.
        // Finish any untouched span before the vertical counter changes.
        if (this.line && !this.vblank) this.edge("raster");
        this.previousLength = this.lineEnd - this.lineStart;
        this.lineStart = this.ticks;
        if (++this.line >= this.lines) {
            this.line = 0;
            this.field ^= 1;
            this.fields++;
            this.init = this.ticks + 18;
            this.edge("field");
        }
        const short = !this.pal && this.field && this.line === 240 && !this.interlace;
        const long = this.pal && this.field && this.line === 311 && this.interlace;
        this.lineEnd += short ? 1360 : long ? 1368 : 1364;
        this.refresh = this.ticks + 538 - (this.ticks & 7);
        if (!this.vblank) this.hdma = this.ticks + 1104;
        if (this.line === this.blankLine) {
            this.edge("vblank");
            this.nmi = this.ticks + 2;
            // The first normal field polls at H=298, then on a 256-tick grid.
            this.joy = this.ticks + 130 + ((225 * 1364 + 168 - this.ticks) & 255);
        }
        if (this.irq === Infinity) this.scheduleIrq();
    }

    // Advance devices without granting CPU cycles (also used by timing probes).
    advance(clocks: number) {
        if (!Number.isSafeInteger(clocks) || clocks < 0 || !Number.isSafeInteger(this.ticks + clocks)) {
            throw new RangeError("Invalid clock interval");
        }
        const end = this.ticks + clocks;
        // Exact ratio of the independent 1.024 MHz sound clock to master time.
        const multiplier = this.pal ? 102400 : 5632, divisor = this.pal ? 2128137 : 118125;
        while (this.ticks < end) {
            const next = Math.min(end, this.lineEnd, this.init, this.hdma, this.nmi, this.irq, this.joy);
            const phase = this.soundPhase + (next - this.ticks) * multiplier;
            const cycles = Math.floor(phase / divisor);
            this.soundCycles += cycles;
            this.soundPhase = phase - cycles * divisor;
            this.accelerator?.advance(next - this.ticks);
            this.ticks = next;
            if (cycles) this.sound?.(cycles);
            if (next === this.lineEnd) this.newLine();
            if (next === this.init) { this.init = Infinity; this.edge("init"); }
            if (next === this.hdma) { this.hdma = Infinity; this.edge("hdma"); }
            if (next === this.nmi) { this.nmi = Infinity; this.edge("nmi-line"); }
            if (next === this.irq) {
                this.irq = Infinity;
                this.edge("irq-line");
                // A late H compare may have crossed into the next line.
                this.scheduleIrq();
            }
            if (next === this.joy) { this.joy = Infinity; this.edge("joy"); }
        }
    }

    // CPU and DMA request short slices of usable bus time. Refresh steals 40
    // ticks inside a line and can split either half of a data transfer.
    consume(clocks: number) {
        if (this.ticks < this.refresh + 40 && this.ticks + clocks > this.refresh) {
            clocks += this.refresh + 40 - Math.max(this.ticks, this.refresh);
        }
        this.advance(clocks);
    }
}

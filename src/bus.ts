import { Smp, type SoundOptions } from "./smp.js";
import type { Cartridge } from "./cartridge.js";
import { Timing, regionFor, type Region, type Edge } from "./timing.js";
import { CpuIo } from "./cpuIo.js";
import { Dma } from "./dma.js";
import { Ppu } from "./ppu.js";

type ReadKind = "vector" | "opcode" | "operand" | "read";
export type TraceEvent = { tick: number; clocks: number } & (
    | { kind: ReadKind | "write"; address: number; value: number }
    | { kind: "idle" }
    | { kind: Edge; line: number; h: number; field: number }
    | { kind: "dma" | "hdma"; channel: number; address: number; port: number; value: number; reverse: boolean }
    | { kind: "align" | "setup" | "resume"; channel: number }
    | { kind: "table"; channel: number; address: number; value: number }
    | { kind: "nmi" | "irq"; address: number; vector: number }
    | { kind: "instruction"; address: number; opcode: number; next: number }
);

// A bounded prefix is useful for boot traces. With recording off, the hot path
// never constructs event objects.
export class Trace {
    readonly events: TraceEvent[] = [];
    dropped = 0;

    constructor(readonly limit = 256, private readonly include?: (event: TraceEvent) => boolean) {
        if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid trace capacity");
    }
    record(event: TraceEvent) {
        if (this.include && !this.include(event)) return;
        if (this.events.length < this.limit) this.events.push(event);
        else this.dropped++;
    }
}

export class Bus {
    private readonly wram = new Uint8Array(128 * 1024);
    private wramAddress = 0;
    readonly smp: Smp;
    readonly clock: Timing;
    readonly io: CpuIo;
    readonly ppu: Ppu;
    readonly dma = new Dma(this);
    residue = 0;
    irqSample = false;
    nmiSample = false;

    constructor(readonly cartridge: Cartridge, readonly trace?: Trace, options?: SoundOptions & {region?: Region}) {
        this.smp = new Smp(options);
        this.clock = new Timing(edge => this.edge(edge), cycles => this.smp.run(cycles),
            options?.region ?? regionFor(cartridge.header.region));
        cartridge.connect(this.clock);
        this.io = new CpuIo(this.clock);
        this.ppu = new Ppu(this.clock);
    }

    get ticks() { return this.clock.ticks; }
    get irqLine() { return this.io.irq || !!this.cartridge.gsu?.irq || !!this.cartridge.sa1?.irq || !!this.cartridge.cx4?.irq; }
    get nmiPending() { return this.io.nmiPending; }
    set nmiPending(value: boolean) { this.io.nmiPending = value; }

    reset() {
        this.irqSample = this.nmiSample = false;
        this.wramAddress = this.residue = 0;
        this.io.reset();
        this.smp.reset();
        this.ppu.reset();
        this.dma.reset();
        this.cartridge.dsp1?.reset();
        this.cartridge.gsu?.reset();
        this.cartridge.sa1?.reset(this.ticks);
        this.cartridge.cx4?.reset();
    }

    private edge(kind: Edge) {
        const clock = this.clock, io = this.io;
        switch (kind) {
            case "init": this.dma.requestInit(); return;
            case "hdma": this.dma.requestLine(); return;
            case "raster": this.ppu.finishLine(); return;
            case "field":
                if (!(this.ppu.registers[0] & 128)) this.ppu.video.overflow = 0;
                io.nmi = false;
                break;
            case "vblank": this.ppu.vblank(); break;
            case "nmi-line":
                io.nmi = true;
                if (io.enable & 128) io.nmiPending = true;
                break;
            case "irq-line": io.irq = true; break;
            case "joy":
                if (!io.pads.busy && !(io.enable & 1)) return;
                io.pads.poll(clock, !!(io.enable & 1));
                break;
        }
        this.trace?.record({kind, tick: this.ticks, clocks: 0, field: clock.field, line: clock.line, h: clock.h});
    }

    isWram(address: number) {
        return (address & 0xfe0000) === 0x7e0000 || !(address & 0x40e000);
    }

    private duration(address: number) {
        if (address & 0x408000) return this.io.fast && address & 0x800000 ? 6 : 8;
        const addr = address & 0xffff;
        if (addr < 0x2000 || addr >= 0x6000) return 8;
        if (addr >= 0x4000 && addr < 0x4200) return 12;
        return 6;
    }

    private load(address: number, peek: boolean): number {
        const bank = address >>> 16, addr = address & 65535;
        if (this.isWram(address)) return this.wram[bank & 64 ? address & 0x1ffff : addr];
        if (!(bank & 64) && addr < 0x6000) {
            if (addr >= 0x2100 && addr < 0x2140) {
                return this.ppu.read(addr & 255, this.residue, peek, !!(this.io.port & 128));
            }
            if ((addr & 0xffc0) === 0x2140) return this.smp.output[addr & 3];
            if (addr === 0x2180) {
                const value = this.wram[this.wramAddress];
                if (!peek) this.wramAddress = (this.wramAddress + 1) & 0x1ffff;
                return value;
            }
            if (this.cartridge.sa1 && ((addr & 0xfe00) === 0x2200 || (addr & 0xf800) === 0x3000)) {
                return this.cartridge.sa1.hostRead(address,peek) ?? this.residue;
            }
            if (addr >= 0x3000 && addr < 0x3500 && this.cartridge.gsu) return this.cartridge.gsu.readIO(addr,peek);
            if (addr >= 0x4300 && addr <= 0x437f) return this.dma.read(addr, this.residue);
            return this.io.read(addr, this.residue, peek);
        }
        return this.cartridge.read(bank, addr, peek) ?? this.residue;
    }

    private store(address: number, value: number) {
        const bank = address >>> 16, addr = address & 65535;
        if (this.isWram(address)) this.wram[bank & 64 ? address & 0x1ffff : addr] = value;
        else if (!(bank & 64) && addr < 0x6000) {
            if (addr >= 0x2100 && addr < 0x2140) return this.ppu.write(addr & 255, value);
            if (this.cartridge.sa1 && ((addr & 0xfe00) === 0x2200 || (addr & 0xf800) === 0x3000)) {
                return this.cartridge.sa1.hostWrite(address,value);
            }
            if (addr >= 0x3000 && addr < 0x3500 && this.cartridge.gsu) return this.cartridge.gsu.writeIO(addr,value);
            if (addr >= 0x4300 && addr <= 0x437f) return this.dma.write(addr, value);
            if ((addr & 0xffc0) === 0x2140) {
                this.smp.input[addr & 3] = value;
                return;
            }
            switch (addr) {
                case 0x2180:
                    this.wram[this.wramAddress] = value;
                    this.wramAddress = (this.wramAddress + 1) & 0x1ffff;
                    return;
                case 0x2181: this.wramAddress = (this.wramAddress & 0x1ff00) | value; return;
                case 0x2182: this.wramAddress = (this.wramAddress & 0x100ff) | (value << 8); return;
                case 0x2183: this.wramAddress = (this.wramAddress & 65535) | ((value & 1) << 16); return;
                case 0x4201:
                    if (this.io.port & ~value & 128) this.ppu.latch();
                    break;
                case 0x420b: this.dma.request(value); return;
                case 0x420c: this.dma.enable(value); return;
            }
            this.io.write(addr, value);
        } else this.cartridge.write(bank, addr, value);
    }

    // DMA already owns the clock. A debugger peek never touches the latches.
    peek(address: number) { return this.load(address & 0xffffff, true); }
    dmaRead(address: number) { return this.residue = this.load(address, false); }
    dmaWrite(address: number, value: number) { this.store(address, this.residue = value); }

    private begin(speed: number) {
        this.dma.arbitrate(speed);
        this.irqSample = this.irqLine;
        this.nmiSample = this.io.nmiPending;
        return this.ticks;
    }

    read(address: number, kind: ReadKind = "read"): number {
        address &= 0xffffff;
        const speed = this.duration(address), tick = this.begin(speed);
        this.cartridge.sa1?.occupy(address,speed);
        this.clock.consume(speed - 4);
        const value = this.residue = this.load(address, false);
        this.clock.consume(4);
        this.io.math.cycle();
        this.trace?.record({kind, tick, clocks: this.ticks - tick, address, value});
        return value;
    }

    write(address: number, value: number) {
        address &= 0xffffff;
        value &= 255;
        const speed = this.duration(address), tick = this.begin(speed);
        this.io.math.cycle();
        this.cartridge.sa1?.occupy(address,speed);
        this.clock.consume(speed);
        this.store(address, this.residue = value);
        this.trace?.record({kind: "write", tick, clocks: this.ticks - tick, address, value});
    }

    idle() {
        const tick = this.begin(6);
        this.clock.consume(6);
        this.io.math.cycle();
        this.trace?.record({kind: "idle", tick, clocks: this.ticks - tick});
    }
}

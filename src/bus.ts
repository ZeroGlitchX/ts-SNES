import type { Cartridge } from "./cartridge.js";

type ReadKind = "vector" | "opcode" | "operand" | "read";
export type TraceEvent = { tick: number; clocks: number } & (
    | { kind: ReadKind | "write"; address: number; value: number }
    | { kind: "idle" }
    | { kind: "instruction"; address: number; opcode: number; next: number }
);

// A bounded prefix is useful for boot traces. With recording off, the hot path
// never constructs event objects.
export class Trace {
    readonly events: TraceEvent[] = [];
    dropped = 0;

    constructor(readonly limit = 256) {
        if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid trace capacity");
    }
    record(event: TraceEvent) {
        if (this.events.length < this.limit) this.events.push(event);
        else this.dropped++;
    }
}

export class Bus {
    private readonly wram = new Uint8Array(128 * 1024);
    ticks = 0;
    residue = 0;

    constructor(readonly cartridge: Cartridge, readonly trace?: Trace) {}

    private wramIndex(bank: number, addr: number) {
        if (bank === 0x7e || bank === 0x7f) return ((bank & 1) << 16) | addr;
        return !(bank & 0x40) && addr < 0x2000 ? addr : -1;
    }

    // Initial S-CPU speed map. FastROM is disabled on reset. MEMSEL, refresh
    // and external stalls join the scheduler in milestone 2.
    private duration(address: number) {
        if (address & 0x408000) return 8;
        const addr = address & 0xffff;
        if (addr < 0x2000 || addr >= 0x6000) return 8;
        if (addr >= 0x4000 && addr < 0x4200) return 12;
        return 6;
    }

    // No clock or latch changes. Unimplemented I/O currently floats.
    peek(address: number): number {
        const bank = (address >>> 16) & 0xff, addr = address & 0xffff;
        const index = this.wramIndex(bank, addr);
        if (index >= 0) return this.wram[index];
        return this.cartridge.read(bank, addr) ?? this.residue;
    }

    read(address: number, kind: ReadKind = "read"): number {
        address &= 0xffffff;
        const clocks = this.duration(address);
        const value = this.residue = this.peek(address);
        this.trace?.record({ kind, tick: this.ticks, clocks, address, value });
        this.ticks += clocks;
        return value;
    }

    write(address: number, value: number) {
        address &= 0xffffff;
        value &= 0xff;
        const bank = address >>> 16, addr = address & 0xffff;
        const clocks = this.duration(address);
        const index = this.wramIndex(bank, addr);
        if (index >= 0) this.wram[index] = value;
        else this.cartridge.write(bank, addr, value);
        this.residue = value;
        this.trace?.record({ kind: "write", tick: this.ticks, clocks, address, value });
        this.ticks += clocks;
    }

    idle() {
        this.trace?.record({ kind: "idle", tick: this.ticks, clocks: 6 });
        this.ticks += 6;
    }
}

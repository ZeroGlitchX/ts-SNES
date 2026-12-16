import type { Region } from "./timing.js";
import type { SoundOptions } from "./smp.js";
import { Bus, type Trace } from "./bus.js";
import { Cartridge, type Mapping } from "./cartridge.js";
import { Cpu } from "./cpu.js";

export interface MachineOptions extends SoundOptions {
    mapping?: Mapping;
    region?: Region;
    trace?: Trace;
}

export class Snes {
    readonly cartridge: Cartridge;
    readonly bus: Bus;
    readonly cpu: Cpu;

    constructor(image: Uint8Array, options: MachineOptions = {}) {
        this.cartridge = new Cartridge(image, options.mapping);
        this.bus = new Bus(this.cartridge, options.trace, options);
        this.cpu = new Cpu(this.bus);
    }

    reset() { this.bus.reset(); this.cpu.reset(); }
    setPad(port: 1 | 2, mask: number) { this.bus.io.pads.set(port, mask); }

    step() { return this.cpu.step(); }

    runField() {
        const clock = this.bus.clock, field = clock.fields;
        do this.cpu.step(); while (clock.fields === field);
        return this.bus.ppu.video.frame;
    }

    runUntil(stop: (machine: Snes) => boolean, limit: number): number {
        if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid instruction limit");
        for (let i = 0; i < limit; i++) {
            this.step();
            if (stop(this)) return i + 1;
        }
        throw new Error("Instruction limit reached (" + limit + ")");
    }
}

// A pending selection must never mutate or clear the live machine on failure.
export class Session {
    private revision = 0;
    private active?: Snes;
    get machine() { return this.active; }

    async select(read: () => Promise<Uint8Array>, options: MachineOptions = {},
        prepare?: (machine: Snes) => Promise<void>): Promise<Snes | undefined> {
        const ticket = ++this.revision;
        try {
            const image = await read();
            if (ticket !== this.revision) return;
            const candidate = new Snes(image, options);
            if (prepare) await prepare(candidate);
            if (ticket !== this.revision) return;
            this.active = candidate;
            return candidate;
        } catch (error) {
            if (ticket === this.revision) throw error;
            return;
        }
    }

    restore(current: Snes, replacement: Snes) {
        if (this.active !== current) return false;
        this.revision++;
        this.active = replacement;
        return true;
    }

    eject() {
        this.revision++;
        this.active = undefined;
    }
}

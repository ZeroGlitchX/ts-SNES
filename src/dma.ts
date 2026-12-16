import type { Bus } from "./bus.js";

const patterns = [
    [0], [0, 1], [0, 0], [0, 0, 1, 1],
    [0, 1, 2, 3], [0, 1, 0, 1], [0, 0], [0, 0, 1, 1]
];

function allowed(address: number) {
    if (address & 0x400000) return true;
    const a = address & 65535;
    return !(a >= 0x2100 && a <= 0x21ff || a >= 0x4000 && a <= 0x421f || a >= 0x4300 && a <= 0x437f);
}

// $43n0-$43nF are the live counters for both kinds of transfer. Offsets
// wrap independently of their bank, including the indirect HDMA pointer.
export class Dma {
    private readonly r = new Uint8Array(128).fill(255);
    private pending = 0;
    private delay = false;
    private enabled = 0;
    private active = 0;
    private transfer = 0;
    private terminated = 0;
    private init = false;
    private line = false;
    private started = -1;
    private patternIndex = 0;

    constructor(private readonly bus: Bus) {}

    reset() {
        this.pending = this.enabled = this.active = this.transfer = this.terminated = 0;
        this.init = this.line = this.delay = false;
        this.started = -1;
        this.patternIndex = 0;
    }

    read(addr: number, mdr: number) {
        const index = addr & 127;
        if ((index & 15) === 15) return this.r[index - 4];
        return (index & 15) <= 11 ? this.r[index] : mdr;
    }

    write(addr: number, value: number) {
        const index = addr & 127;
        if ((index & 15) === 15) this.r[index - 4] = value;
        else if ((index & 15) <= 11) this.r[index] = value;
    }

    request(mask: number) {
        this.pending = mask;
        this.delay = !!mask;
    }

    enable(mask: number) {
        // Fullsnes, "Starting HDMA midframe". With no channels enabled
        // the first HBlank clocks NLTR before reading any payload. A channel
        // added alongside another starts with the transfer latch set.
        const added = mask & ~this.active & ~this.terminated;
        this.active |= added;
        if (this.enabled) this.transfer |= added;
        this.enabled = mask;
    }

    requestInit() {
        this.line = false;
        this.active = this.enabled;
        this.terminated = 0;
        this.init = !!this.active;
        this.transfer = 0;
    }

    requestLine() { this.line = !!(this.active & this.enabled); }

    private word(index: number) { return this.r[index] | (this.r[index + 1] << 8); }
    private setWord(index: number, value: number) {
        this.r[index] = value;
        this.r[index + 1] = value >>> 8;
    }

    private byte(base: number, offset: number, address: number, hdma: boolean) {
        const bus = this.bus, tick = bus.ticks;
        const port = 0x2100 | ((this.r[base + 1] + offset) & 255);
        const reverse = !!(this.r[base] & 128);
        const conflict = port === 0x2180 && bus.isWram(address);
        const valid = allowed(address);
        if (valid) bus.cartridge.sa1?.occupy(address,8);
        bus.clock.consume(4);
        const value = reverse ? (conflict ? bus.residue : bus.dmaRead(port)) :
            valid ? bus.dmaRead(address) : 0;
        bus.clock.consume(4);
        if (reverse && valid) bus.dmaWrite(address, value);
        if (!reverse && !conflict) bus.dmaWrite(port, value);
        bus.trace?.record({kind: hdma ? "hdma" : "dma", tick, clocks: bus.ticks - tick,
            channel: base >>> 4, address, port, value, reverse});
    }

    private wait(kind: "align" | "setup" | "resume", clocks: number, channel = -1) {
        const tick = this.bus.ticks;
        this.bus.clock.consume(clocks);
        this.bus.trace?.record({kind, tick, clocks: this.bus.ticks - tick, channel});
    }

    // Called before a CPU cycle. MDMAEN permits one more cycle to complete.
    // A bounded grant permits a debugger or replay test to pause at a
    // completed byte. The ordinary CPU path drains the entire grant.
    arbitrate(speed: number, budget = Infinity) {
        const resuming = this.started >= 0;
        const start = resuming ? this.started : this.bus.ticks;
        const general = this.pending && !this.delay;
        this.delay = false;
        if (!general && !this.init && !this.line) return;
        if (!resuming) {
            this.wait("align", 8 - (start & 7));
            this.horizontal();
        }
        if (general && this.pending) {
            if (!resuming) this.wait("setup", 8);
            for (let channel = 0; channel < 8; channel++) {
                const bit = 1 << channel, base = channel << 4;
                if (!(this.pending & bit)) continue;
                if (this.started < 0 || this.patternIndex < 0) this.wait("setup", 8, channel);
                const mode = this.r[base], pattern = patterns[mode & 7];
                const step = mode & 8 ? 0 : mode & 16 ? -1 : 1;
                let index = Math.max(0,this.patternIndex);
                while (this.pending & bit) {
                    if (this.line || this.init) this.horizontal();
                    if (!(this.pending & bit)) break;
                    const addr = this.word(base + 2);
                    this.byte(base, pattern[index++ % pattern.length], (this.r[base + 4] << 16) | addr, false);
                    this.setWord(base + 2, addr + step);
                    const left = (this.word(base + 5) - 1) & 65535;
                    this.setWord(base + 5, left);
                    if (!left) this.pending &= ~bit;
                    if (--budget === 0 && this.pending) {
                        this.started = start;
                        // -1 marks the gap before the next channel setup.
                        this.patternIndex = left ? index % pattern.length : -1;
                        return;
                    }
                }
                this.started = -1;
                this.patternIndex = 0;
            }
            this.horizontal();
        }
        this.wait("resume", speed - ((this.bus.ticks - start) % speed));
    }

    private table(base: number) {
        const offset = this.word(base + 8);
        const address = (this.r[base + 4] << 16) | offset;
        this.setWord(base + 8, offset + 1);
        const tick = this.bus.ticks;
        if (allowed(address)) this.bus.cartridge.sa1?.occupy(address,8);
        this.bus.clock.consume(4);
        const value = allowed(address) ? this.bus.dmaRead(address) : 0;
        this.bus.clock.consume(4);
        this.bus.trace?.record({kind: "table", tick, clocks: this.bus.ticks - tick, channel: base >>> 4, address, value});
        return value;
    }

    private reload(base: number, bit: number) {
        const lines = this.r[base + 10] = this.table(base);
        if (!lines) {
            this.active &= ~bit;
            this.terminated |= bit;
            this.transfer &= ~bit;
        } else this.transfer |= bit;
        if (this.r[base] & 64) {
            // On termination the last indirect channel reads only one extra byte.
            const lo = lines || (this.active & this.enabled & ~(bit * 2 - 1)) ? this.table(base) : 0;
            this.setWord(base + 5, lo | (this.table(base) << 8));
        }
    }

    private horizontal() {
        if (!this.init && !this.line) return;
        const init = this.init, mask = this.active & this.enabled;
        this.init = this.line = false;
        if (!mask) return;
        this.pending &= ~mask; // HDMA owns a shared channel, even if MDMA was in progress.
        this.wait("setup", 8);
        if (!init) {
            // All active data transfers precede the line counter/table pass.
            for (let ch = 0; ch < 8; ch++) {
                if (!(mask & this.transfer & (1 << ch))) continue;
                const base = ch << 4, mode = this.r[base];
                const pointer = base + (mode & 64 ? 5 : 8);
                const bank = this.r[base + (mode & 64 ? 7 : 4)] << 16;
                for (const offset of patterns[mode & 7]) {
                    const addr = this.word(pointer);
                    this.byte(base, offset, bank | addr, true);
                    this.setWord(pointer, addr + 1);
                }
            }
        }
        for (let ch = 0; ch < 8; ch++) {
            const base = ch << 4, bit = 1 << ch;
            if (!(mask & bit)) continue;
            if (init) this.setWord(base + 8, this.word(base + 2));
            else {
                const remaining = --this.r[base + 10];
                if (remaining & 127) {
                    if (remaining & 128) this.transfer |= bit;
                    else this.transfer &= ~bit;
                    this.wait("setup", 8, ch);
                    continue;
                }
            }
            this.reload(base, bit);
        }
    }
}

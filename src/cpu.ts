import type { Bus } from "./bus.js";

const C = 1, Z = 2, I = 4, D = 8, X = 16, M = 32, V = 64, N = 128;
const branchFlags = [N, V, C, Z];

// The 5A22 and cartridge SA-1 share the instruction set, with separate buses.
type CpuBus = Pick<Bus, "ticks" | "read" | "write" | "idle" | "irqLine" | "irqSample" |
    "nmiPending" | "nmiSample"> & {readonly trace?: Bus["trace"]; jump?(target: number): void};

export class Cpu {
    a = 0;
    x = 0;
    y = 0;
    s = 0x01ff;
    d = 0;
    db = 0;
    pb = 0;
    pc = 0;
    p = I | M | X;
    emulation = true;
    waiting = false;
    stopped = false;
    private irq = false;

    constructor(private readonly bus: CpuBus) { this.reset(); }

    reset() {
        this.waiting = this.stopped = this.irq = false;
        this.emulation = true;
        this.pb = this.db = this.d = 0;
        this.status((this.p | I) & ~D);
        this.pc = this.vector(0xfffc);
    }

    get address() { return (this.pb << 16) | this.pc; }
    private get am() { return this.p & M ? 0xff : 0xffff; }
    private get xm() { return this.p & X ? 0xff : 0xffff; }
    private get sign() { return this.p & M ? 0x80 : 0x8000; }

    private fetch(kind: "opcode" | "operand" = "operand"): number {
        const value = this.bus.read(this.address, kind);
        this.pc = (this.pc + 1) & 0xffff;
        return value;
    }

    private word() { return this.fetch() | (this.fetch() << 8); }
    private long() { return this.word() | (this.fetch() << 16); }
    private imm(mask: number) { return mask === 255 ? this.fetch() : this.word(); }

    private status(value: number) {
        this.p = this.emulation ? value | M | X : value;
        this.x &= this.xm;
        this.y &= this.xm;
        this.fixStack();
    }

    private flag(bit: number, set: boolean) {
        this.p = set ? this.p | bit : this.p & ~bit;
    }

    private nz(value: number, mask: number) {
        value &= mask;
        this.p = (this.p & ~(N | Z)) | (!value ? Z : value & ((mask + 1) >>> 1) ? N : 0);
        return value;
    }

    private accumulator(value: number) {
        this.a = (this.a & ~this.am) | this.nz(value, this.am);
    }

    private compare(left: number, right: number, mask: number) {
        this.flag(C, left >= right);
        this.nz(left - right, mask);
    }

    private add(value: number, subtract: boolean) {
        const mask = this.am, a = this.a & mask, operand = subtract ? value ^ mask : value;
        let carry = this.p & C;
        let sum = a + operand + carry;
        if (this.p & D) {
            // Propagate a single decimal carry per digit, including invalid BCD.
            // Overflow sees the top digit before its final correction.
            sum = 0;
            for (let shift = 0; (mask >>> shift) !== 0; shift += 4) {
                let digit = ((a >>> shift) & 15) + ((operand >>> shift) & 15) + carry;
                if ((mask >>> shift) === 15) {
                    this.flag(V, !!(~(a ^ operand) & (a ^ (digit << shift)) & this.sign));
                }
                if (subtract) {
                    if (digit < 16) digit -= 6;
                } else if (digit > 9) digit += 6;
                carry = Number(digit >= 16);
                sum |= (digit & 15) << shift;
            }
            this.flag(C, !!carry);
        } else {
            this.flag(V, !!(~(a ^ operand) & (a ^ sum) & this.sign));
            this.flag(C, sum > mask);
        }
        this.accumulator(sum);
    }

    private read(addr: number, mask: number, wrap = 0xffffff) {
        const lo = this.bus.read(addr);
        return mask === 255 ? lo : lo | (this.bus.read((addr + 1) & wrap) << 8);
    }

    private write(addr: number, value: number, mask: number, wrap = 0xffffff) {
        this.bus.write(addr, value & 255);
        if (mask !== 255) this.bus.write((addr + 1) & wrap, value >>> 8);
    }

    private direct(index?: number) {
        const offset = this.fetch();
        if (this.d & 255) this.bus.idle();
        if (index !== undefined) {
            this.bus.idle();
            if (this.emulation && !(this.d & 255)) return this.d | ((offset + index) & 255);
        }
        return (this.d + offset + (index ?? 0)) & 0xffff;
    }

    private pointer(indexed: boolean) {
        const addr = this.direct(indexed ? this.x : undefined);
        const wrap = this.emulation && !(this.d & 255);
        const next = wrap ? (addr & 0xff00) | ((addr + 1) & 255) : (addr + 1) & 0xffff;
        return this.bus.read(addr) | (this.bus.read(next) << 8);
    }

    private longPointer(addr: number) {
        return this.read(addr, 65535, 65535) | (this.bus.read((addr + 2) & 65535) << 16);
    }

    private indexed(addr: number, index: number, store: boolean) {
        if (store || !(this.p & X) || ((addr ^ (addr + index)) & 0xff00)) this.bus.idle();
        return (this.db << 16) + addr + index;
    }

    // The eight accumulator families share the same fifteen addressing modes.
    private effective(mode: number, store: boolean): number {
        const bank = this.db << 16;
        switch (mode) {
            case 0x01: return bank | this.pointer(true);
            case 0x03: case 0x13: {
                const base = (this.s + this.fetch()) & 65535;
                this.bus.idle();
                if (mode === 3) return base;
                const ptr = this.read(base, 65535, 65535);
                this.bus.idle();
                return bank + ptr + this.y;
            }
            case 0x05: return this.direct();
            case 0x07: return this.longPointer(this.direct());
            case 0x0d: return bank | this.word();
            case 0x0f: return this.long();
            case 0x11: return this.indexed(this.pointer(false), this.y, store);
            case 0x12: return bank | this.pointer(false);
            case 0x15: return this.direct(this.x);
            case 0x17: return this.longPointer(this.direct()) + this.y;
            case 0x19: return this.indexed(this.word(), this.y, store);
            case 0x1d: return this.indexed(this.word(), this.x, store);
            case 0x1f: return this.long() + this.x;
            default: throw new Error("Invalid addressing mode");
        }
    }

    private alu(op: number, mode: number) {
        const group = op >>> 5, mask = this.am;
        const addr = mode === 9 ? 0 : this.effective(mode, group === 4);
        const wrap = mode === 3 || mode === 5 || mode === 0x15 ? 65535 : 0xffffff;
        if (group === 4) return this.write(addr, this.a, mask, wrap);
        const value = mode === 9 ? this.imm(mask) : this.read(addr, mask, wrap);
        switch (group) {
            case 0: this.accumulator(this.a | value); break;
            case 1: this.accumulator(this.a & value); break;
            case 2: this.accumulator(this.a ^ value); break;
            case 3: this.add(value, false); break;
            case 5: this.accumulator(value); break;
            case 6: this.compare(this.a & mask, value, mask); break;
            case 7: this.add(value, true); break;
        }
    }

    private modify(group: number, value: number) {
        const carry = this.p & C, sign = this.sign;
        switch (group) {
            case 0: case 1: // ASL, ROL
                this.flag(C, !!(value & sign));
                value = (value << 1) | (group & carry);
                break;
            case 2: case 3: // LSR, ROR
                this.flag(C, !!(value & 1));
                value = (value >>> 1) | ((group & carry) * sign);
                break;
            case 6: value--; break;
            case 7: value++; break;
        }
        return this.nz(value, this.am);
    }

    private rmw(op: number) {
        const direct = !(op & 8), bit = !(op & 2);
        const index = !bit && !!(op & 16);
        const addr = direct ? this.direct(index ? this.x : undefined)
            : index ? this.indexed(this.word(), this.x, true) : (this.db << 16) | this.word();
        const high = (addr + 1) & (direct ? 65535 : 0xffffff);
        let value = this.read(addr, this.am, direct ? 65535 : 0xffffff);
        this.bus.idle();
        if (bit) { // TSB, TRB
            this.flag(Z, !(value & this.a));
            value = op & 16 ? value & ~this.a : value | this.a;
        } else value = this.modify(op >>> 5, value);
        if (!(this.p & M)) this.bus.write(high, value >>> 8);
        this.bus.write(addr, value & 255);
    }

    // New 816 stack operations can cross the page even in emulation mode.
    private fixStack() { if (this.emulation) this.s = 0x100 | (this.s & 255); }
    private push(value: number, full = false) {
        this.bus.write(this.s, value & 255);
        this.s = (this.s - 1) & 65535;
        if (!full) this.fixStack();
    }
    private pull(full = false) {
        this.s = (this.s + 1) & 65535;
        if (!full) this.fixStack();
        return this.bus.read(this.s);
    }
    private pushWord(value: number, full = false) {
        this.push(value >>> 8, full);
        this.push(value, full);
        this.fixStack();
    }
    private pullWord(full = false) { return this.pull(full) | (this.pull(full) << 8); }

    private vector(addr: number) {
        return this.bus.read(addr, "vector") | (this.bus.read(addr + 1, "vector") << 8);
    }

    private interrupt(vector: number, hardware: boolean) {
        if (hardware) {
            this.bus.read(this.address, "opcode");
            this.bus.idle();
        } else this.fetch();
        if (!this.emulation) this.push(this.pb);
        this.pushWord(this.pc);
        this.push(this.emulation && hardware ? this.p & ~X : this.p);
        this.p = (this.p | I) & ~D;
        this.pb = 0;
        this.pc = this.vector(vector);
    }

    private execute(op: number) {
        const bus = this.bus, am = this.am, xm = this.xm, mode = op & 31;
        if (((op & 1) && mode !== 0x0b && mode !== 0x1b && op !== 0x89) || mode === 0x12) {
            return this.alu(op, mode);
        }
        if ((op & 0x1f) === 0x10 || op === 0x80) {
            const displacement = (this.fetch() << 24) >> 24;
            if (op === 0x80 || !!(this.p & branchFlags[op >>> 6]) === !!(op & 32)) {
                const target = (this.pc + displacement) & 65535;
                bus.idle();
                if (this.emulation && ((target ^ this.pc) & 0xff00)) bus.idle();
                this.pc = target;
                if (target & 1) bus.jump?.(this.address);
            }
            return;
        }
        switch (op) {
            case 0x00: this.interrupt(this.emulation ? 0xfffe : 0xffe6, false); break;
            case 0x02: this.interrupt(this.emulation ? 0xfff4 : 0xffe4, false); break;
            case 0x40:
                bus.idle(); bus.idle();
                this.status(this.pull());
                this.pc = this.pullWord();
                if (!this.emulation) this.pb = this.pull();
                bus.jump?.(this.address);
                break;
            case 0x18: bus.idle(); this.p &= ~C; break;
            case 0x38: bus.idle(); this.p |= C; break;
            case 0x58: bus.idle(); this.p &= ~I; break;
            case 0x78: bus.idle(); this.p |= I; break;
            case 0xb8: bus.idle(); this.p &= ~V; break;
            case 0xd8: bus.idle(); this.p &= ~D; break;
            case 0xf8: bus.idle(); this.p |= D; break;
            case 0xea: bus.idle(); break;
            case 0x42: bus.idle(); this.pc = (this.pc + 1) & 65535; break; // WDM
            case 0xcb: bus.idle(); bus.idle(); this.waiting = true; break;
            case 0xdb: bus.idle(); bus.idle(); this.stopped = true; break;
            case 0xfb: {
                bus.idle();
                const previous = this.emulation;
                this.emulation = !!(this.p & C);
                this.status((this.p & ~C) | Number(previous));
                break;
            }
            case 0xc2: case 0xe2: {
                const mask = this.fetch();
                bus.idle();
                this.status(op === 0xc2 ? this.p & ~mask : this.p | mask);
                break;
            }
            case 0xeb:
                bus.idle(); bus.idle();
                this.a = ((this.a & 255) << 8) | this.nz(this.a >>> 8, 255);
                break;
            case 0x1b: bus.idle(); this.s = this.a; this.fixStack(); break;
            case 0x3b: bus.idle(); this.a = this.nz(this.s, 65535); break;
            case 0x5b: bus.idle(); this.d = this.nz(this.a, 65535); break;
            case 0x7b: bus.idle(); this.a = this.nz(this.d, 65535); break;
            case 0x8a: bus.idle(); this.accumulator(this.x); break;
            case 0x98: bus.idle(); this.accumulator(this.y); break;
            case 0x9a: bus.idle(); this.s = this.x; this.fixStack(); break;
            case 0xba: bus.idle(); this.x = this.nz(this.s, xm); break;
            case 0x9b: bus.idle(); this.y = this.nz(this.x, xm); break;
            case 0xbb: bus.idle(); this.x = this.nz(this.y, xm); break;
            case 0xaa: bus.idle(); this.x = this.nz(this.a, xm); break;
            case 0xa8: bus.idle(); this.y = this.nz(this.a, xm); break;
            case 0x88: bus.idle(); this.y = this.nz(this.y - 1, xm); break;
            case 0xc8: bus.idle(); this.y = this.nz(this.y + 1, xm); break;
            case 0xca: bus.idle(); this.x = this.nz(this.x - 1, xm); break;
            case 0xe8: bus.idle(); this.x = this.nz(this.x + 1, xm); break;
            case 0x1a: bus.idle(); this.accumulator(this.a + 1); break;
            case 0x3a: bus.idle(); this.accumulator(this.a - 1); break;
            case 0x0a: case 0x2a: case 0x4a: case 0x6a:
                bus.idle();
                this.accumulator(this.modify(op >>> 5, this.a & am));
                break;
            case 0x04: case 0x0c: case 0x14: case 0x1c:
            case 0x06: case 0x0e: case 0x16: case 0x1e:
            case 0x26: case 0x2e: case 0x36: case 0x3e:
            case 0x46: case 0x4e: case 0x56: case 0x5e:
            case 0x66: case 0x6e: case 0x76: case 0x7e:
            case 0xc6: case 0xce: case 0xd6: case 0xde:
            case 0xe6: case 0xee: case 0xf6: case 0xfe:
                this.rmw(op);
                break;
            case 0x89: this.flag(Z, !(this.a & this.imm(am))); break;
            case 0x24: case 0x2c: case 0x34: case 0x3c: {
                const value = this.read(this.effective(mode + 1, false), am, op & 8 ? 0xffffff : 65535);
                this.flag(Z, !(value & this.a));
                this.p = (this.p & ~(N | V)) | ((value >>> (am === 255 ? 0 : 8)) & 0xc0);
                break;
            }
            case 0x64: this.write(this.direct(), 0, am, 65535); break;
            case 0x74: this.write(this.direct(this.x), 0, am, 65535); break;
            case 0x9c: this.write((this.db << 16) | this.word(), 0, am); break;
            case 0x9e: this.write(this.indexed(this.word(), this.x, true), 0, am); break;
            case 0x84: case 0x86: case 0x8c: case 0x8e: case 0x94: case 0x96:
            case 0xa4: case 0xa6: case 0xac: case 0xae: case 0xb4: case 0xb6: case 0xbc: case 0xbe: {
                const x = !!(op & 2), store = !(op & 32);
                const index = op & 16 ? (x ? this.y : this.x) : undefined;
                const addr = !(op & 8) ? this.direct(index) : index === undefined ?
                    (this.db << 16) | this.word() : this.indexed(this.word(), index, store);
                const wrap = op & 8 ? 0xffffff : 65535;
                if (store) this.write(addr, x ? this.x : this.y, xm, wrap);
                else if (x) this.x = this.nz(this.read(addr, xm, wrap), xm);
                else this.y = this.nz(this.read(addr, xm, wrap), xm);
                break;
            }
            case 0xa0: this.y = this.nz(this.imm(xm), xm); break;
            case 0xa2: this.x = this.nz(this.imm(xm), xm); break;
            case 0xc0: case 0xc4: case 0xcc: case 0xe0: case 0xe4: case 0xec: {
                const value = mode === 0 ? this.imm(xm) : mode === 4 ?
                    this.read(this.direct(), xm, 65535) : this.read((this.db << 16) | this.word(), xm);
                this.compare(op & 32 ? this.x : this.y, value, xm);
                break;
            }
            case 0x08: bus.idle(); this.push(this.p); break;
            case 0x0b: bus.idle(); this.pushWord(this.d, true); break;
            case 0x4b: bus.idle(); this.push(this.pb); break;
            case 0x8b: bus.idle(); this.push(this.db); break;
            case 0x48: case 0x5a: case 0xda: {
                bus.idle();
                const value = op === 0x48 ? this.a : op === 0xda ? this.x : this.y;
                if ((op === 0x48 ? am : xm) === 255) this.push(value);
                else this.pushWord(value);
                break;
            }
            case 0x28: bus.idle(); bus.idle(); this.status(this.pull()); break;
            case 0x2b:
                bus.idle(); bus.idle();
                this.d = this.nz(this.pullWord(true), 65535);
                this.fixStack();
                break;
            case 0xab:
                bus.idle(); bus.idle();
                this.db = this.nz(this.pull(true), 255);
                this.fixStack();
                break;
            case 0x68: case 0x7a: case 0xfa: {
                bus.idle(); bus.idle();
                const value = (op === 0x68 ? am : xm) === 255 ? this.pull() : this.pullWord();
                if (op === 0x68) this.accumulator(value);
                else if (op === 0xfa) this.x = this.nz(value, xm);
                else this.y = this.nz(value, xm);
                break;
            }
            case 0xf4: this.pushWord(this.word(), true); break;
            case 0xd4: this.pushWord(this.read(this.direct(), 65535, 65535), true); break;
            case 0x62: case 0x82: {
                const offset = this.word();
                const target = (this.pc + offset) & 65535;
                bus.idle();
                if (op === 0x62) this.pushWord(target, true);
                else {
                    this.pc = target;
                    if (target & 1) bus.jump?.(this.address);
                }
                break;
            }
            case 0x4c: this.pc = this.word(); bus.jump?.(this.address); break;
            case 0x6c: this.pc = this.read(this.word(), 65535, 65535); bus.jump?.(this.address); break;
            case 0x5c: case 0xdc: {
                const target = op === 0xdc ? this.longPointer(this.word()) : this.long();
                this.pc = target & 65535;
                this.pb = target >>> 16;
                bus.jump?.(this.address);
                break;
            }
            case 0x7c: case 0xfc: {
                const low = this.fetch();
                if (op === 0xfc) this.pushWord(this.pc, true);
                const ptr = (low | (this.fetch() << 8)) + this.x;
                bus.idle();
                const bank = this.pb << 16;
                this.pc = bus.read(bank | (ptr & 65535)) | (bus.read(bank | ((ptr + 1) & 65535)) << 8);
                bus.jump?.(this.address);
                break;
            }
            case 0x20: {
                const target = this.word();
                bus.idle();
                this.pushWord(this.pc - 1);
                this.pc = target;
                bus.jump?.(this.address);
                break;
            }
            case 0x22: {
                const target = this.word();
                this.push(this.pb, true);
                bus.idle();
                this.pb = this.fetch();
                this.pushWord(this.pc - 1, true);
                this.pc = target;
                bus.jump?.(this.address);
                break;
            }
            case 0x60: case 0x6b:
                bus.idle(); bus.idle();
                this.pc = (this.pullWord(op === 0x6b) + 1) & 65535;
                if (op === 0x60) bus.idle();
                else {
                    this.pb = this.pull(true);
                    this.fixStack();
                }
                bus.jump?.(this.address);
                break;
            case 0x44: case 0x54: {
                // One byte per step. An interrupt may interpose before the re-fetch.
                const delta = op === 0x54 ? 1 : -1;
                this.db = this.fetch();
                const src = this.fetch();
                bus.write((this.db << 16) | this.y, bus.read((src << 16) | this.x));
                bus.idle(); bus.idle();
                this.x = (this.x + delta) & xm;
                this.y = (this.y + delta) & xm;
                this.a = (this.a - 1) & 65535;
                if (this.a !== 65535) this.pc = (this.pc - 3) & 65535;
                break;
            }
            default: throw new Error("Invalid opcode " + op);
        }
    }

    step(): number {
        const bus = this.bus, tick = bus.ticks, address = this.address;
        if (this.stopped || (this.waiting && !bus.nmiPending && !bus.irqLine)) {
            bus.idle();
            return bus.ticks - tick;
        }
        const nmi = this.waiting ? bus.nmiPending : bus.nmiSample;
        const irq = this.waiting ? bus.irqLine && !(this.p & I) : this.irq;
        if (this.waiting) {
            bus.idle();
            bus.idle();
        }
        this.waiting = this.irq = false;
        if (nmi || irq) {
            if (nmi) bus.nmiPending = false;
            const vector = nmi ? (this.emulation ? 0xfffa : 0xffea) : (this.emulation ? 0xfffe : 0xffee);
            this.interrupt(vector, true);
            bus.trace?.record({kind: nmi ? "nmi" : "irq", tick, clocks: bus.ticks - tick, address, vector});
        } else {
            const old = this.p;
            const opcode = this.fetch("opcode");
            this.execute(opcode);
            // CLI, SEI, REP, SEP and PLP only commit I during their last cycle.
            this.irq = bus.irqSample && !((opcode === 0x40 ? this.p : old) & I);
            bus.trace?.record({kind: "instruction", tick, clocks: bus.ticks - tick, address, opcode, next: this.address});
        }
        return bus.ticks - tick;
    }
}

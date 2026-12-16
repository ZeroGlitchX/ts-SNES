import type { Bus } from "./bus.js";

const C = 0x01, Z = 0x02, I = 0x04, X = 0x10, M = 0x20, N = 0x80;

export class UnsupportedOpcode extends Error {
    constructor(readonly address: number, readonly opcode: number, readonly tick: number) {
        const code = opcode.toString(16).padStart(2, "0").toUpperCase();
        const pc = address.toString(16).padStart(6, "0").toUpperCase();
        super("Unimplemented opcode $" + code + " at $" + pc + " (master tick " + tick + ")");
    }
}

export class Cpu {
    // Deterministic initial values for registers with unspecified power-on contents.
    a = 0;
    x = 0;
    y = 0;
    s = 0x01ff;
    d = 0;
    db = 0;
    pb = 0;
    pc: number;
    p = I | M | X;
    emulation = true;
    fault?: UnsupportedOpcode;

    constructor(private readonly bus: Bus) {
        // The milestone 1 timeline begins at the reset-vector fetch.
        this.pc = bus.read(0xfffc, "vector") | (bus.read(0xfffd, "vector") << 8);
    }

    get address() { return (this.pb << 16) | this.pc; }

    private fetch(kind: "opcode" | "operand" = "operand"): number {
        const value = this.bus.read(this.address, kind);
        this.pc = (this.pc + 1) & 0xffff;
        return value;
    }

    private word() { return this.fetch() | (this.fetch() << 8); }
    private long() { return this.word() | (this.fetch() << 16); }

    private status(value: number) {
        this.p = this.emulation ? value | M | X : value;
        if (this.p & X) {
            this.x &= 0xff;
            this.y &= 0xff;
        }
        if (this.emulation) this.s = 0x100 | (this.s & 0xff);
    }

    private load(value: number, width: number) {
        this.p &= ~(N | Z);
        if (!value) this.p |= Z;
        if (value & (this.p & width ? 0x80 : 0x8000)) this.p |= N;
        return value;
    }

    private accumulator(value: number) {
        // B survives 8-bit loads even though the flag calculation only sees A.
        this.a = (this.p & M ? this.a & 0xff00 : 0) | this.load(value, M);
    }

    private store(address: number, value: number) {
        this.bus.write(address, value);
        if (!(this.p & M)) this.bus.write(address + 1, value >>> 8);
    }

    step(): number {
        if (this.fault) throw this.fault;
        const bus = this.bus;
        const tick = bus.ticks, address = this.address;
        const opcode = this.fetch("opcode");
        switch (opcode) {
            case 0x78: bus.idle(); this.p |= I; break; // SEI
            case 0x18: bus.idle(); this.p &= ~C; break; // CLC
            case 0x38: bus.idle(); this.p |= C; break; // SEC
            case 0xea: bus.idle(); break; // NOP
            case 0xfb: { // XCE
                bus.idle();
                const carry = !!(this.p & C);
                const previous = this.emulation;
                this.emulation = carry;
                this.status((this.p & ~C) | Number(previous));
                break;
            }
            case 0xc2: // REP
            case 0xe2: { // SEP
                const mask = this.fetch();
                bus.idle();
                this.status(opcode === 0xc2 ? this.p & ~mask : this.p | mask);
                break;
            }
            case 0xa9: this.accumulator(this.p & M ? this.fetch() : this.word()); break; // LDA #
            case 0xa2: this.x = this.load(this.p & X ? this.fetch() : this.word(), X); break; // LDX #
            case 0xa0: this.y = this.load(this.p & X ? this.fetch() : this.word(), X); break; // LDY #
            case 0xaf: { // LDA long
                const addr = this.long();
                const lo = bus.read(addr);
                this.accumulator(this.p & M ? lo : lo | (bus.read(addr + 1) << 8));
                break;
            }
            case 0x8f: this.store(this.long(), this.a); break; // STA long
            case 0x8d: this.store((this.db << 16) | this.word(), this.a); break; // STA abs
            case 0x9c: this.store((this.db << 16) | this.word(), 0); break; // STZ abs
            case 0x4c: this.pc = this.word(); break; // JMP
            case 0x5c: { // JML
                const target = this.long();
                this.pb = target >>> 16;
                this.pc = target & 0xffff;
                break;
            }
            case 0x80: { // BRA, relative to the next instruction in the same bank
                const displacement = (this.fetch() << 24) >> 24;
                const target = (this.pc + displacement) & 0xffff;
                if (this.emulation && ((target ^ this.pc) & 0xff00)) bus.idle();
                bus.idle();
                this.pc = target;
                break;
            }
            default:
                this.fault = new UnsupportedOpcode(address, opcode, tick);
                throw this.fault;
        }
        const clocks = bus.ticks - tick;
        bus.trace?.record({kind: "instruction", tick, clocks, address, opcode, next: this.address});
        return clocks;
    }
}

// The SPC700 and DSP share audio RAM. Yield one bus request at a time so a
// main CPU port write can land between any two cycles of an instruction.
export interface SpcBus {
    read(address: number): number;
    write(address: number, value: number): void;
}

const C = 1, Z = 2, I = 4, H = 8, B = 16, P = 32, V = 64, N = 128;
const conditions = [N,V,C,Z];
const idle = -1;
type Sequence<T = void> = Generator<number, T, number>;

// Nonnegative requests hold a 16-bit address and, for stores, a flag and data.
function store(addr: number, byte: number) {
    return (addr & 65535) | 0x10000 | ((byte & 255) << 17);
}

export class Spc700 {
    pc = 0xffc0;
    a = 0;
    x = 0;
    y = 0;
    sp = 0xef;
    psw = Z;
    halted = false;
    private sequence?: Sequence;
    private request = idle;
    private haltRead = true;
    // The generator lives across sound clocks. Record its starting registers,
    // opcode and completed replies so loading can rebuild it without bus I/O.
    private readonly start = new Uint16Array(6);
    private readonly replies = new Uint8Array(16);
    private progress = 0;

    resumeInstruction() {
        this.sequence = undefined;
        if (!this.progress) return;
        if (this.progress > this.replies.length || this.progress < 0 || this.halted) {
            throw new Error("Invalid SPC700 progress");
        }
        const expected = [this.pc, this.a, this.x, this.y, this.sp, this.psw];
        [this.pc, this.a, this.x, this.y, this.sp, this.psw] = this.start;
        this.next();
        this.sequence = this.execute(this.replies[0]);
        let request = idle;
        for (let i = 0; i < this.progress; i++) {
            const result = this.sequence.next(i ? this.replies[i] : 0);
            if (result.done) throw new Error("Invalid SPC700 instruction");
            request = result.value;
        }
        if (request !== this.request ||
            [this.pc,this.a,this.x,this.y,this.sp,this.psw].some((v,i) => v !== expected[i])) {
            throw new Error("Inconsistent SPC700 state");
        }
    }

    constructor(private readonly bus: SpcBus) {}

    get boundary() { return !this.sequence; }
    private get ya() { return this.a | (this.y << 8); }

    cycle() {
        if (this.halted) {
            if (this.haltRead) this.bus.read(this.pc);
            this.haltRead = !this.haltRead;
            return;
        }
        let value = 0;
        if (!this.sequence) {
            this.start[0] = this.pc;
            this.start[1] = this.a;
            this.start[2] = this.x;
            this.start[3] = this.y;
            this.start[4] = this.sp;
            this.start[5] = this.psw;
            this.replies[0] = this.bus.read(this.next());
            this.sequence = this.execute(this.replies[0]);
        } else if (this.request !== idle) {
            if (this.request & 0x10000) this.bus.write(this.request & 65535, this.request >>> 17);
            else value = this.bus.read(this.request);
        }
        if (this.progress) this.replies[this.progress] = value;
        this.progress++;
        const result = this.sequence.next(value);
        if (result.done) {
            this.sequence = undefined;
            this.progress = 0;
        }
        else this.request = result.value;
    }

    private next() {
        const addr = this.pc;
        this.pc = (addr + 1) & 65535;
        return addr;
    }

    private dp(offset: number) { return ((this.psw & P) << 3) | (offset & 255); }
    private *word(): Sequence<number> { return (yield this.next()) | ((yield this.next()) << 8); }
    private push(value: number) {
        const addr = 256 | this.sp;
        this.sp = (this.sp - 1) & 255;
        return store(addr, value);
    }
    private pop() {
        this.sp = (this.sp + 1) & 255;
        return 256 | this.sp;
    }

    private flag(bit: number, set: boolean) {
        this.psw = set ? this.psw | bit : this.psw & ~bit;
    }

    private nz(value: number, mask = 255) {
        value &= mask;
        this.flag(N, !!(value & ((mask + 1) >>> 1)));
        this.flag(Z, !value);
        return value;
    }

    private compare(left: number, right: number, mask = 255) {
        this.flag(C, left >= right);
        this.nz(left - right, mask);
    }

    private add(left: number, right: number, carry: number, mask = 255) {
        const sum = left + right + carry;
        this.flag(C, sum > mask);
        this.flag(H, !!((sum ^ left ^ right) & ((mask + 1) >>> 4)));
        this.flag(V, !!(~(left ^ right) & (sum ^ left) & ((mask + 1) >>> 1)));
        return this.nz(sum, mask);
    }

    private alu(group: number, left: number, right: number) {
        switch (group) {
            case 0: return this.nz(left | right);
            case 1: return this.nz(left & right);
            case 2: return this.nz(left ^ right);
            case 3: this.compare(left, right); return left;
            case 4: return this.add(left, right, this.psw & C);
            case 5: return this.add(left, right ^ 255, this.psw & C);
            default: return this.nz(right);
        }
    }

    private modify(group: number, data: number) {
        const carry = this.psw & C;
        if (group < 2) {
            this.flag(C, !!(data & 128));
            return this.nz((data << 1) | (group & carry));
        }
        if (group < 4) {
            this.flag(C, !!(data & 1));
            return this.nz((data >>> 1) | ((group & carry) << 7));
        }
        return this.nz(data + (group === 4 ? -1 : 1));
    }

    private *branch(take: boolean): Sequence {
        const offset = yield this.next();
        if (take) {
            yield idle;
            yield idle;
            this.pc = (this.pc + ((offset << 24) >> 24)) & 65535;
        }
    }

    private *address(mode: number, writing: boolean): Sequence<number> {
        switch (mode) {
            case 4: return this.dp(yield this.next());
            case 5: return yield* this.word();
            case 6: yield this.pc; return this.dp(this.x);
            case 7: case 23: {
                const offset = (yield this.next()) + (mode === 7 ? this.x : 0);
                if (!writing || mode === 7) yield idle;
                const ptr = (yield this.dp(offset)) | ((yield this.dp(offset + 1)) << 8);
                if (writing && mode === 23) yield idle;
                return (ptr + (mode === 23 ? this.y : 0)) & 65535;
            }
            case 20: {
                const addr = this.dp((yield this.next()) + this.x);
                yield idle;
                return addr;
            }
            case 21: case 22: {
                const addr = yield* this.word();
                yield idle;
                return (addr + (mode === 21 ? this.x : this.y)) & 65535;
            }
            default: throw new Error("Invalid SPC addressing mode");
        }
    }

    private *execute(op: number): Sequence {
        const group = op >>> 5, mode = op & 31, low = op & 15;
        if (low >= 4 && low <= 7) {
            const addr = yield* this.address(mode, group === 6);
            const value = yield addr; // MOV stores also read their destination.
            if (group === 6) yield store(addr, this.a);
            else this.a = this.alu(group, this.a, value);
            return;
        }
        if (mode === 8 && group !== 6) {
            this.a = this.alu(group, this.a, yield this.next());
            return;
        }
        if (group < 6 && (mode === 9 || mode === 24 || mode === 25)) {
            let src: number, addr: number;
            if (mode === 25) {
                yield this.pc;
                src = yield this.dp(this.y);
                addr = this.dp(this.x);
            } else {
                const first = yield this.next();
                src = mode === 9 ? yield this.dp(first) : first;
                addr = this.dp(yield this.next());
            }
            const result = this.alu(group, yield addr, src);
            yield group === 3 ? idle : store(addr, result);
            return;
        }
        if (group < 6 && (low === 11 || low === 12)) {
            if (mode === 28) {
                yield this.pc;
                this.a = this.modify(group, this.a);
            } else {
                const addr = yield* this.address(mode === 12 ? 5 : mode === 11 ? 4 : 20, false);
                const data = yield addr;
                yield store(addr, this.modify(group, data));
            }
            return;
        }
        if (mode === 16) {
            yield* this.branch(!!(this.psw & conditions[group >>> 1]) === !!(group & 1));
            return;
        }
        if (low === 1) { // TCALL
            const vector = 0xffde - ((op >>> 4) << 1);
            yield this.pc;
            yield idle;
            yield this.push(this.pc >>> 8);
            yield this.push(this.pc);
            yield idle;
            this.pc = (yield vector) | ((yield vector + 1) << 8);
            return;
        }
        if (low === 2 || low === 3) {
            const mask = 1 << group;
            const addr = this.dp(yield this.next());
            const data = yield addr;
            if (low === 2) yield store(addr, op & 16 ? data & ~mask : data | mask);
            else {
                yield idle;
                yield* this.branch(!!(data & mask) !== !!(op & 16));
            }
            return;
        }
        if (mode === 10) {
            const operand = yield* this.word();
            const addr = operand & 0x1fff, mask = 1 << (operand >>> 13);
            const data = yield addr;
            const bit = !!(data & mask), carry = !!(this.psw & C);
            switch (group) {
                case 0: case 1: yield idle; this.flag(C, carry || (group ? !bit : bit)); break;
                case 2: case 3: this.flag(C, carry && (group === 2 ? bit : !bit)); break;
                case 4: yield idle; this.flag(C, carry !== bit); break;
                case 5: this.flag(C, bit); break;
                case 6: yield idle; yield store(addr, carry ? data | mask : data & ~mask); break;
                case 7: yield store(addr, data ^ mask); break;
            }
            return;
        }
        if (mode === 26 && op !== 0xfa) {
            const dp = yield this.next();
            const lo = this.dp(dp), hi = this.dp(dp + 1);
            const first = yield lo;
            if (group < 2) {
                const next = first + (group ? 1 : -1);
                yield store(lo, next);
                const second = yield hi;
                this.nz((second << 8) + next, 65535);
                yield store(hi, second + (next >> 8));
            } else if (op === 0xda) {
                yield store(lo, this.a);
                yield store(hi, this.y);
            } else {
                if (op !== 0x5a) yield idle;
                const word = first | ((yield hi) << 8);
                if (op === 0x5a) this.compare(this.ya, word, 65535);
                else {
                    const result = op === 0xba ? this.nz(word, 65535) :
                        this.add(this.ya, op === 0x7a ? word : word ^ 65535, Number(op === 0x9a), 65535);
                    this.a = result & 255;
                    this.y = result >>> 8;
                }
            }
            return;
        }
        switch (op) {
            case 0x00: yield this.pc; break;
            case 0x0d: case 0x2d: case 0x4d: case 0x6d:
                yield this.pc;
                yield this.push(op === 13 ? this.psw : op === 45 ? this.a : op === 77 ? this.x : this.y);
                yield idle;
                break;
            case 0x8e: case 0xae: case 0xce: case 0xee: {
                yield this.pc;
                yield idle;
                const value = yield this.pop();
                if (op === 0x8e) this.psw = value;
                if (op === 0xae) this.a = value;
                if (op === 0xce) this.x = value;
                if (op === 0xee) this.y = value;
                break;
            }
            case 0x0e: case 0x4e: {
                const addr = yield* this.word();
                const value = yield addr;
                this.nz(this.a - value);
                yield addr;
                yield store(addr, op === 0x0e ? value | this.a : value & ~this.a);
                break;
            }
            case 0x0f: // BRK
                yield this.pc;
                yield this.push(this.pc >>> 8);
                yield this.push(this.pc);
                yield this.push(this.psw);
                yield idle;
                this.psw = (this.psw | B) & ~I;
                this.pc = (yield 0xffde) | ((yield 0xffdf) << 8);
                break;
            case 0x1d: case 0x3d: yield this.pc; this.x = this.nz(this.x + (op & 32 ? 1 : -1)); break;
            case 0xdc: case 0xfc: yield this.pc; this.y = this.nz(this.y + (op & 32 ? 1 : -1)); break;
            case 0x1e: case 0x3e: case 0x5e: case 0x7e: {
                const addr = op & 32 ? this.dp(yield this.next()) : yield* this.word();
                this.compare(op & 64 ? this.y : this.x, yield addr);
                break;
            }
            case 0x1f: {
                const ptr = ((yield* this.word()) + this.x) & 65535;
                yield idle;
                this.pc = (yield ptr) | ((yield (ptr + 1) & 65535) << 8);
                break;
            }
            case 0x20: yield this.pc; this.psw &= ~P; break;
            case 0x40: yield this.pc; this.psw |= P; break;
            case 0x60: yield this.pc; this.psw &= ~C; break;
            case 0x80: yield this.pc; this.psw |= C; break;
            case 0xa0: yield this.pc; yield idle; this.psw |= I; break;
            case 0xc0: yield this.pc; yield idle; this.psw &= ~I; break;
            case 0xe0: yield this.pc; this.psw &= ~(V | H); break;
            case 0xed: yield this.pc; yield idle; this.psw ^= C; break;
            case 0x2e: case 0xde: {
                const addr = yield* this.address(op === 0xde ? 20 : 4, false);
                const value = yield addr;
                yield idle;
                yield* this.branch(value !== this.a);
                break;
            }
            case 0x2f: yield* this.branch(true); break;
            case 0x3f: case 0x4f: {
                const addr = op === 0x4f ? 0xff00 | (yield this.next()) : yield* this.word();
                yield idle;
                yield this.push(this.pc >>> 8);
                yield this.push(this.pc);
                yield idle;
                if (op === 0x3f) yield idle;
                this.pc = addr;
                break;
            }
            case 0x5f: this.pc = yield* this.word(); break;
            case 0x6e: {
                const addr = this.dp(yield this.next());
                const value = ((yield addr) - 1) & 255;
                yield store(addr, value);
                yield* this.branch(value !== 0);
                break;
            }
            case 0x6f: case 0x7f:
                yield this.pc;
                yield idle;
                if (op === 0x7f) this.psw = yield this.pop();
                this.pc = (yield this.pop()) | ((yield this.pop()) << 8);
                break;
            case 0x5d: yield this.pc; this.x = this.nz(this.a); break;
            case 0x7d: yield this.pc; this.a = this.nz(this.x); break;
            case 0x9d: yield this.pc; this.x = this.nz(this.sp); break;
            case 0xbd: yield this.pc; this.sp = this.x; break;
            case 0xdd: yield this.pc; this.a = this.nz(this.y); break;
            case 0xfd: yield this.pc; this.y = this.nz(this.a); break;
            case 0x8d: this.y = this.nz(yield this.next()); break;
            case 0xcd: this.x = this.nz(yield this.next()); break;
            case 0x8f: case 0xfa: {
                const operand = yield this.next();
                const value = op === 0xfa ? yield this.dp(operand) : operand;
                const addr = this.dp(yield this.next());
                if (op === 0x8f) yield addr;
                yield store(addr, value);
                break;
            }
            case 0x9e: { // DIV YA,X, including the hardware overflow path and X=0
                yield this.pc;
                for (let i = 0; i < 10; i++) yield idle;
                const ya = this.ya, x = this.x;
                this.flag(H, (this.y & 15) >= (x & 15));
                this.flag(V, this.y >= x);
                if (this.y < x * 2) {
                    this.a = this.nz(Math.floor(ya / x));
                    this.y = ya % x;
                } else {
                    const excess = ya - x * 512;
                    this.a = this.nz(255 - Math.floor(excess / (256 - x)));
                    this.y = x + excess % (256 - x);
                }
                break;
            }
            case 0x9f:
                yield this.pc; yield idle; yield idle; yield idle;
                this.a = this.nz((this.a >>> 4) | (this.a << 4));
                break;
            case 0xad: case 0xc8: this.compare(op === 0xad ? this.y : this.x, yield this.next()); break;
            case 0xaf: case 0xbf:
                yield this.pc;
                if (op === 0xaf) {
                    yield idle;
                    yield store(this.dp(this.x), this.a);
                } else {
                    this.a = this.nz(yield this.dp(this.x));
                    yield idle;
                }
                this.x = (this.x + 1) & 255;
                break;
            case 0xbe: case 0xdf: {
                yield this.pc;
                yield idle;
                const add = op === 0xdf;
                if (add ? (this.psw & C) || this.a > 0x99 : !(this.psw & C) || this.a > 0x99) {
                    this.a = (this.a + (add ? 96 : -96)) & 255;
                    this.flag(C, add);
                }
                if (!!(this.psw & H) === add || (this.a & 15) > 9) this.a += add ? 6 : -6;
                this.a = this.nz(this.a);
                break;
            }
            case 0xc9: case 0xcb: case 0xcc: case 0xd8: case 0xd9: case 0xdb:
            case 0xe9: case 0xeb: case 0xec: case 0xf8: case 0xf9: case 0xfb: {
                const x = low === 8 || low === 9;
                let addr: number;
                if (mode === 9 || mode === 12) addr = yield* this.word();
                else {
                    const offset = yield this.next();
                    const indexed = mode === 25 || mode === 27;
                    if (indexed) yield idle;
                    addr = this.dp(offset + (indexed ? (x ? this.y : this.x) : 0));
                }
                const data = yield addr;
                if (group === 6) yield store(addr, x ? this.x : this.y);
                else if (x) this.x = this.nz(data);
                else this.y = this.nz(data);
                break;
            }
            case 0xcf: {
                yield this.pc;
                for (let i = 0; i < 7; i++) yield idle;
                const result = this.y * this.a;
                this.a = result & 255;
                this.y = this.nz(result >>> 8);
                break;
            }
            case 0xfe:
                yield this.pc;
                yield idle;
                this.y = (this.y - 1) & 255;
                yield* this.branch(!!this.y);
                break;
            case 0xef: case 0xff:
                yield this.pc;
                yield idle;
                this.halted = this.haltRead = true;
                break;
            default: throw new Error("Invalid SPC opcode " + op);
        }
    }
}

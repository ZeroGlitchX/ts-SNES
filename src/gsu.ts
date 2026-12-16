// Super FX Graphics Support Unit. Nintendo Book II §2, chapters 3–9.
// Time is in SNES master ticks, including during DMA, refresh and WAI.
const Z = 2, C = 4, S = 8, V = 16, GO = 32, R = 64, ALT = 0x300, B = 0x1000, IRQ = 0x8000;
const RAM = 8, ROM = 16; // SCMR grants
const byte = (v: number) => (v << 24) >> 24;
const word = (v: number) => (v << 16) >> 16;
const vectors = [0,1,0,1,4,1,0,1,0,1,8,1,0,1,12,1];

export class Gsu {
    private readonly r = new Uint16Array(16);
    private latch = 0;
    private sfr = 0;
    private pbr = 0;
    private rombr = 0;
    private rambr = 0;
    private scbr = 0;
    private scmr = 0;
    private clsr = 0;
    private cfgr = 0;
    private color = 0;
    private mode = 0;
    private src = 0;
    private dst = 0;
    private readonly cache = new Uint8Array(512);
    private valid = 0;
    private cbr = 0;
    private pipe = 1;
    private operand = 0;
    private bytes = 0;
    private fetch = 0;
    private stall = 0;
    private romWait = 0;
    private romData = 0;
    private ramWait = 0;
    private ramData = 0;
    private ramAddress = 0;
    private writePhase = 0;

    // Two eight-pixel rows. Store bits in plane order so a complete row
    // can go straight to character RAM without a read/modify/write.
    private readonly rows = new Uint16Array(2);
    private readonly dirty = new Uint8Array(2);
    private readonly planes = new Uint8Array(16);

    constructor(private readonly readRom: (address: number) => number, private readonly ram: Uint8Array) {}

    get irq() { return !!(this.sfr & IRQ); }
    private get speed() { return 2 - this.clsr; }
    private get access() { return 6 - this.clsr; }

    reset() {
        this.latch = this.sfr = this.pbr = this.rombr = this.rambr = this.scbr = this.scmr = this.clsr = this.cfgr = 0;
        this.color = this.mode = this.src = this.dst = this.cbr = this.valid = 0;
        this.operand = this.bytes = this.fetch = this.stall = this.romWait = this.ramWait = 0;
        this.ramData = this.ramAddress = this.romData = 0;
        this.writePhase = 0;
        this.pipe = 1;
        for (const a of [this.r,this.cache,this.rows,this.dirty,this.planes]) a.fill(0);
    }

    state(device: (owner: object, names: string) => void) {
        device(this,"r latch sfr pbr rombr rambr scbr scmr clsr cfgr color mode src dst cache valid cbr");
        device(this,"pipe operand bytes fetch stall romWait romData ramWait ramData ramAddress writePhase rows dirty planes");
    }

    validate() {
        const fits = (v: number, mask: number) => (v & mask) === v;
        if (![this.operand,this.ramData,this.ramAddress].every(v => fits(v,65535)) ||
            ![this.latch,this.pipe,this.scbr,this.romData,this.color].every(v => fits(v,255)) ||
            !fits(this.sfr,0x937e) || !fits(this.cfgr,0xa0) || !fits(this.scmr,63) || !fits(this.mode,31) ||
            !fits(this.clsr,1) || !fits(this.rambr,1) || !fits(this.pbr,127) || !fits(this.rombr,127) ||
            !fits(this.cbr,0xfff0) || !fits(this.src,15) || !fits(this.dst,15) || (this.valid | 0) !== this.valid ||
            this.bytes < 0 || this.bytes > this.operands(this.pipe) || this.writePhase < 0 || this.writePhase > 2 ||
            this.fetch < 0 || this.fetch > 96 || this.stall < 0 || this.stall > 240 ||
            this.romWait < 0 || this.romWait > 6 || this.ramWait < 0 || this.ramWait > 6 ||
            !!this.romWait !== !!(this.sfr & R) || (this.writePhase && !this.ramWait)) {
            throw new Error("Invalid Super FX state");
        }
    }

    // The 65C816 sees a LoROM window, a linear ROM mirror and shared
    // game pak RAM. When ROM is busy the chip drives fixed WRAM vectors.
    private ramOffset(bank: number, addr: number) {
        if (bank < 0x40 && addr >= 0x6000 && addr < 0x8000) return addr & 0x1fff;
        if (bank === 0x70 || bank === 0x71) return ((bank << 16) | addr) & (this.ram.length - 1);
        return -1;
    }

    private program(bank: number, addr: number) {
        const offset = bank < 0x40 ? (bank << 15) | (addr & 32767) : ((bank & 31) << 16) | addr;
        return bank < 0x60 ? this.readRom(offset) : 0;
    }

    read(bank: number, addr: number) {
        bank &= 127;
        const offset = this.ramOffset(bank,addr);
        if (offset >= 0) return this.sfr & GO && this.scmr & RAM ? undefined : this.ram[offset];
        if (bank >= 0x60 || (bank < 0x40 && addr < 0x8000)) return;
        return this.sfr & GO && this.scmr & ROM ? vectors[addr & 15] : this.program(bank,addr);
    }

    write(bank: number, addr: number, data: number) {
        if (this.sfr & GO && this.scmr & RAM) return;
        const offset = this.ramOffset(bank & 127,addr);
        if (offset >= 0) this.ram[offset] = data;
    }

    // $302x mirrors $303x. All non-cache register windows repeat at
    // 64-byte intervals. CBR maps to $3100 + (CBR & $1ff) on the CPU.
    private port(addr: number) {
        if (addr >= 0x3100 && addr < 0x3300) return 256 + ((addr - 0x3100 - this.cbr) & 511);
        return addr & 32 ? 48 | (addr & 15) : addr & 31;
    }

    readIO(addr: number, peek: boolean) {
        addr = this.port(addr);
        if (addr === 0x30) return this.sfr & 255;
        if (addr === 0x31) {
            const status = this.sfr >> 8;
            if (!peek) this.sfr &= ~IRQ;
            return status;
        }
        if (addr === 0x3b) return 4;
        if (this.sfr & GO) return 0;
        if (addr < 32) return this.r[addr >> 1] >> ((addr & 1) * 8) & 255;
        if (addr >= 256) return this.cache[addr - 256];
        switch (addr) {
            case 0x34: return this.pbr;
            case 0x36: return this.rombr;
            case 0x3c: return this.rambr;
            case 0x3e: return this.cbr & 255;
            case 0x3f: return this.cbr >> 8;
            default: return 0;
        }
    }

    writeIO(addr: number, data: number) {
        addr = this.port(addr);
        if (addr === 0x3a) { this.scmr = data & 63; return; }
        if (addr === 0x30) {
            this.sfr = (this.sfr & ~0x3e) | (data & 0x3e);
            if (!(data & GO)) {
                this.valid = this.cbr = this.fetch = this.stall = this.bytes = this.operand = 0;
                this.pipe = 1;
                this.clearPrefix();
            }
            return;
        }
        if (this.sfr & GO) return;
        if (addr < 32) {
            if (!(addr & 1)) { this.latch = data; return; }
            this.r[addr >> 1] = this.latch | (data << 8);
            if (addr === 29) this.requestRom();
            if (addr === 31) this.sfr |= GO;
        } else if (addr >= 256) {
            const index = addr - 256;
            this.cache[index] = data;
            if ((index & 15) === 15) this.valid |= 1 << (index >> 4);
        } else switch (addr) {
            case 0x34: this.pbr = data & 127; this.valid = 0; break;
            case 0x37: this.cfgr = data & 0xa0; break;
            case 0x38: this.scbr = data; break;
            case 0x39: this.clsr = data & 1; break;
        }
    }

    private requestRom() {
        this.sfr |= R;
        this.romWait = this.access;
    }

    // R14 starts an independent ROM read. RAM writes drain low byte
    // first, then the other byte in the same aligned word, even on odd addresses.
    private drain(ticks: number) {
        if (this.romWait && this.scmr & ROM) {
            this.romWait = Math.max(0,this.romWait - ticks);
            if (!this.romWait) {
                this.sfr &= ~R;
                this.romData = this.program(this.rombr,this.r[14]);
            }
        }
        if (this.ramWait && this.scmr & RAM) {
            while (this.ramWait && ticks >= this.ramWait) {
                ticks -= this.ramWait;
                const index = ((this.rambr << 16) | this.ramAddress) & (this.ram.length - 1);
                if (this.writePhase === 2) this.ram[index ^ 1] = this.ramData >> 8;
                else this.ram[index] = this.ramData;
                this.writePhase = this.writePhase === 1 ? 2 : 0;
                this.ramWait = this.writePhase ? this.access : 0;
            }
            if (this.ramWait) this.ramWait -= ticks;
        }
    }

    private store(addr: number, value: number, pair: boolean) {
        this.ramAddress = addr;
        this.ramData = value;
        this.writePhase = pair ? 1 : 0;
        this.ramWait = this.access;
        if (pair) this.stall = this.access;
    }

    private load(addr: number, pair: boolean) {
        this.ramAddress = addr;
        const offset = ((this.rambr << 16) | addr) & (this.ram.length - 1);
        this.stall = this.access * (pair ? 2 : 1);
        return this.ram[offset] | (pair ? this.ram[offset ^ 1] << 8 : 0);
    }

    private operands(op: number) {
        if (op >= 0xf0) return 2;
        return (op >= 5 && op < 16) || (op >> 4) === 10 ? 1 : 0;
    }

    // One byte is always in the pipe. A branch changes R15 after the
    // following opcode was fetched, so its delay slot executes once.
    advance(ticks: number) {
        while (ticks > 0) {
            if (!(this.sfr & GO)) {
                if (this.ramWait || this.romWait) this.drain(ticks);
                return;
            }
            if (this.stall) {
                const elapsed = Math.min(this.stall,ticks);
                this.drain(elapsed);
                ticks -= elapsed;
                this.stall -= elapsed;
                continue;
            }
            const pc = this.r[15], offset = (pc - this.cbr) & 65535;
            const hit = offset < 512 && !!(this.valid & (1 << (offset >> 4)));
            const ramCode = this.pbr >= 0x60;
            const op = this.pipe, group = op >> 4;
            const execute = this.operands(op) === this.bytes;
            const ramOp = execute && ((op >= 0x30 && op < 0x3c) || (op >= 0x40 && op <= 0x4c) ||
                op === 0x90 || ((group === 10 || group === 15) && !!(this.sfr & ALT)));
            const romOp = execute && (op === 0xef || (op === 0xdf && (this.sfr & ALT) !== 0x200));
            const grant = (hit ? 0 : ramCode ? RAM : ROM) | (ramOp ? RAM : 0) |
                (romOp && this.romWait ? ROM : 0);
            if ((this.scmr & grant) !== grant) {
                this.drain(ticks);
                return;
            }
            if (!this.fetch) {
                let cost = hit ? this.speed : this.access * (offset < 512 ? 16 : 1);
                if (offset >= 512) cost += ramCode ? this.ramWait : this.romWait;
                if (ramOp || (op === 0xdf && (this.sfr & ALT) === 0x200)) cost = Math.max(cost,this.ramWait);
                if (romOp) cost = Math.max(cost,this.romWait);
                this.fetch = cost;
            }
            const elapsed = Math.min(this.fetch,ticks);
            this.drain(elapsed);
            ticks -= elapsed;
            this.fetch -= elapsed;
            if (this.fetch) return;

            let next: number;
            if (offset < 512) {
                if (!hit) {
                    const base = offset & ~15;
                    for (let i = 0; i < 16; i++) this.cache[base+i] = this.code((pc & ~15)+i);
                    this.valid |= 1 << (base >> 4);
                }
                next = this.cache[offset];
            } else next = this.code(pc);

            if (!execute) {
                this.operand |= next << (this.bytes * 8);
                this.bytes++;
                this.r[15]++;
                continue;
            }
            const arg = this.operand;
            this.operand = this.bytes = 0;
            this.pipe = next;
            this.execute(op,arg);
        }
    }

    private code(addr: number) {
        if (this.pbr < 0x60) return this.program(this.pbr,addr);
        if ((this.pbr & 0x7e) === 0x70) return this.ram[((this.pbr << 16) | addr) & (this.ram.length - 1)];
        return 0;
    }

    private setColor(value: number) {
        const high = this.color & 240;
        this.color = this.mode & 4 ? high | ((value >> 4) & 15)
            : this.mode & 8 ? high | (value & 15) : value & 255;
    }

    private get depth() {
        const mode = this.scmr & 3;
        return mode === 3 ? 8 : mode ? 4 : 2;
    }

    private pixelAddress(row: number) {
        const y = row >> 5, x = row & 31;
        const height = this.mode & 16 ? 3 : ((this.scmr >> 4) & 2) | ((this.scmr >> 2) & 1);
        // Normal screens are columns of 16, 20 or 24 characters. Object
        // screens contain four 16-by-16 grids in SNES sprite order.
        const tile = height === 3 ? (y & 128) * 4 + (x & 16) * 16 + (y & 120) * 2 + (x & 15)
            : x * (16 + height * 4) + (y >> 3);
        return (this.scbr << 10) + tile * 8 * this.depth + (y & 7) * 2;
    }

    private flush(row: number) {
        const mask = this.dirty[row];
        if (!mask) return;
        const base = this.pixelAddress(this.rows[row]);
        for (let n = 0; n < this.depth; n++) {
            const index = (base + (n >> 1) * 16 + (n & 1)) & (this.ram.length - 1);
            this.ram[index] = (this.ram[index] & ~mask) | (this.planes[row * 8 + n] & mask);
        }
        this.dirty[row] = 0;
        this.stall += this.access * this.depth * (mask === 255 ? 1 : 2);
    }

    private rotateRow() {
        this.flush(1);
        this.planes.copyWithin(8,0,8);
        this.rows[1] = this.rows[0];
        this.dirty[1] = this.dirty[0];
        this.dirty[0] = 0;
    }

    private plot(x: number, y: number) {
        let value = this.color;
        const mask = this.depth === 8 && !(this.mode & 8) ? 255 : 15;
        if (!(this.mode & 1) && !(value & mask)) return;
        if (this.mode & 2 && this.depth < 8 && ((x ^ y) & 1)) value >>= 4;
        const row = (y << 5) | (x >> 3);
        if (this.rows[0] !== row) {
            this.rotateRow();
            this.rows[0] = row;
        }
        const bit = 128 >> (x & 7);
        for (let i = 0; i < this.depth; i++) {
            this.planes[i] = (this.planes[i] & ~bit) | ((value >> i) & 1 ? bit : 0);
        }
        this.dirty[0] |= bit;
        if (this.dirty[0] === 255) this.rotateRow();
    }

    private readPixel(x: number, y: number) {
        this.flush(1);
        this.flush(0);
        const base = this.pixelAddress((y << 5) | (x >> 3));
        let value = 0;
        for (let n = 0; n < this.depth; n++) {
            const addr = (base + (n >> 1) * 16 + (n & 1)) & (this.ram.length - 1);
            if (this.ram[addr] & (128 >> (x & 7))) value |= 1 << n;
        }
        this.stall += this.depth * this.access;
        return value;
    }

    private clearPrefix() {
        this.sfr &= ~(B | ALT);
        this.src = this.dst = 0;
    }

    private flag(bit: number, set: boolean) {
        this.sfr = set ? this.sfr | bit : this.sfr & ~bit;
    }

    private nz(value: number, sign = 0x8000) {
        this.flag(S,!!(value & sign));
        this.flag(Z,!(value & 65535));
        return value;
    }

    private branch(op: number) {
        switch (op >> 1) {
            case 2: return true;
            case 3: return !!(this.sfr & S) === !!(this.sfr & V) ? op === 6 : op === 7;
            case 4: return !!(this.sfr & Z) === !!(op & 1);
            case 5: return !!(this.sfr & S) === !!(op & 1);
            case 6: return !!(this.sfr & C) === !!(op & 1);
            default: return !!(this.sfr & V) === !!(op & 1);
        }
    }

    private execute(op: number, arg: number) {
        const r = this.r, n = op & 15, group = op >> 4;
        const s = r[this.src], alt = (this.sfr & ALT) >> 8, carry = (this.sfr >> 2) & 1;
        const operand = alt & 2 ? n : r[n];
        let pc = r[15] + 1, target = this.dst, result: number | undefined;

        // Branches keep register and ALT selections. WITH changes TO and
        // FROM into actual transfers, otherwise those bytes are prefixes.
        if (op >= 5 && op < 16) {
            r[15] = this.branch(op) ? r[15] + byte(arg) : pc;
            return;
        }
        if (group === 2 || ((group === 1 || group === 11) && !(this.sfr & B))) {
            if (group !== 1) this.src = n;
            if (group !== 11) this.dst = n;
            if (group === 2) this.sfr |= B;
            r[15] = pc;
            return;
        }
        if (op >= 0x3d && op <= 0x3f) {
            this.sfr = (this.sfr & ~B) | ((op & 3) << 8);
            r[15] = pc;
            return;
        }

        switch (op) {
            case 0: // STOP discards the prefetched instruction but retains cache.
                if (!(this.cfgr & 128)) this.sfr |= IRQ;
                this.sfr &= ~GO;
                this.pipe = 1;
                break;
            case 1: break;
            case 2:
                if (this.cbr !== (r[15] & ~15)) {
                    this.cbr = r[15] & ~15;
                    this.valid = 0;
                }
                break;
            case 3:
                this.flag(C,!!(s & 1));
                result = this.nz(s >> 1);
                break;
            case 4:
                this.flag(C,!!(s & 32768));
                result = this.nz((s << 1) | carry);
                break;
            case 0x3c: // LOOP also has a delay slot.
                if (this.nz(--r[12])) pc = r[13];
                break;
            case 0x4c:
                if (alt & 1) result = this.nz(this.readPixel(r[1] & 255,r[2] & 255));
                else this.plot(r[1]++ & 255,r[2] & 255);
                break;
            case 0x4d: result = this.nz((s << 8) | (s >> 8)); break;
            case 0x4e:
                if (alt & 1) this.mode = s & 31;
                else this.setColor(s);
                break;
            case 0x4f: result = this.nz(~s); break;
            case 0x70: // MERGE tests both bytes in parallel.
                result = (r[7] & 0xff00) | (r[8] >> 8);
                this.flag(V,!!(result & 0xc0c0));
                this.flag(S,!!(result & 0x8080));
                this.flag(C,!!(result & 0xe0e0));
                this.flag(Z,!!(result & 0xf0f0));
                break;
            case 0x90: this.store(this.ramAddress,s,true); break;
            case 0x95: result = this.nz(byte(s)); break;
            case 0x96:
                this.flag(C,!!(s & 1));
                result = this.nz(alt & 1 && s === 65535 ? 0 : word(s) >> 1);
                break;
            case 0x97:
                this.flag(C,!!(s & 1));
                result = this.nz((s >> 1) | (carry << 15));
                break;
            case 0x9e: result = this.nz(s & 255,128); break;
            case 0x9f: {
                const product = word(s) * word(r[6]);
                this.flag(C,!!(product & 32768));
                if (alt & 1) r[4] = product;
                result = this.nz(product >> 16);
                this.stall = (this.cfgr & 32 ? 3 : 7) * this.speed;
                break;
            }
            case 0xc0: result = this.nz(s >> 8,128); break;
            case 0xdf:
                if (alt === 3) this.rombr = s & 127;
                else if (alt === 2) this.rambr = s & 1;
                else this.setColor(this.romData);
                break;
            case 0xef:
                if (!alt) result = this.romData;
                if (alt === 1) result = (this.romData << 8) | (s & 255);
                if (alt === 2) result = (s & 0xff00) | this.romData;
                if (alt === 3) result = byte(this.romData);
                break;
            default: switch (group) {
                case 1: target = n; result = s; break;
                case 3: this.store(r[n],s,!(alt & 1)); break;
                case 4: result = this.load(r[n],!(alt & 1)); break;
                case 5: {
                    const sum = s + operand + (alt & carry);
                    this.flag(C,sum > 65535);
                    this.flag(V,!!(~(s ^ operand) & (sum ^ s) & 32768));
                    result = this.nz(sum);
                    break;
                }
                case 6: {
                    const rhs = alt === 3 ? r[n] : operand;
                    const diff = s - rhs - (alt === 1 ? 1 - carry : 0);
                    this.flag(C,diff >= 0);
                    this.flag(V,!!((s ^ rhs) & (diff ^ s) & 32768));
                    this.nz(diff);
                    if (alt !== 3) result = diff;
                    break;
                }
                case 7: result = this.nz(s & (alt & 1 ? ~operand : operand)); break;
                case 8:
                    result = this.nz(alt & 1 ? (s & 255) * (operand & 255) : byte(s) * byte(operand));
                    if (!(this.cfgr & 32)) this.stall = this.speed;
                    break;
                case 9:
                    if (n <= 4) r[11] = r[15] + n;
                    else if (alt & 1) {
                        this.pbr = r[n] & 127;
                        pc = s;
                        this.cbr = s & ~15;
                        this.valid = 0;
                    } else pc = r[n];
                    break;
                case 10: case 15: {
                    const addr = group === 10 ? arg << 1 : arg;
                    target = n;
                    if (alt & 1) result = this.load(addr,true);
                    else if (alt === 2) this.store(addr,r[n],true);
                    else result = group === 10 ? byte(arg) : arg;
                    break;
                }
                case 11:
                    result = this.nz(r[n]);
                    this.flag(V,!!(result & 128));
                    break;
                case 12: result = this.nz(alt & 1 ? s ^ operand : s | operand); break;
                case 13: case 14:
                    target = n;
                    result = this.nz(r[n] + (group === 13 ? 1 : -1));
                    break;
            }
        }
        r[15] = pc;
        if (result !== undefined) {
            r[target] = result;
            if (target === 14) this.requestRom();
        }
        this.clearPrefix();
    }
}

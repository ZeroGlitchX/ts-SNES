// Capcom Cx4 (HG51B169). The cartridge supplies 16-bit instructions.
// The only internal ROM is a set of six fixed-point mathematical tables.
const MASK = 0xffffff, SIGN = 0x800000;
const V = 1, C = 2, Z = 4, N = 8;
const shifts = [0,1,8,16];
const conditions = [0,Z,C,N,V];
const constants = [0,MASK,0xff00,0xff0000,0xffff,0xffff00,SIGN,SIGN-1,
    0x8000,0x7fff,0xff7fff,0xffff7f,0x10000,0xfeffff,0x100,0xfeff];
const signed = (n: number) => n << 8 >> 8;
const isRom = (a: number) => (a & 0x408000) === 0x8000 || a >= 0xc00000;
const isRam = (a: number) => (a & 0xf88000) === 0x700000;

let tables: Uint32Array | undefined;
function mathRom() {
    if (tables) return tables;
    const t = new Uint32Array(1024);
    for (let i = 0; i < 256; i++) {
        t[i] = i ? SIGN / i : MASK;
        t[256+i] = 0x100000 * Math.sqrt(i);
    }
    for (let i = 0; i < 128; i++) {
        const angle = i * Math.PI / 256;
        t[512+i] = 0x1000000 * Math.sin(angle);
        t[640+i] = 0x1000000 * Math.asin(i/128) / Math.PI;
        // tan(pi/4) is exactly one, which truncation can miss by one unit.
        t[768+i] = i === 64 ? 65536 : 65536 * Math.tan(angle);
        t[896+i] = i ? 0x1000000 * Math.cos(angle) : MASK;
    }
    return tables = t;
}

export class Cx4 {
    private readonly ram = new Uint8Array(3072);
    private readonly io = new Uint8Array(64); // $7f40–7f7f
    private readonly gpr = new Uint32Array(16);
    private readonly stack = new Uint32Array(8);
    private readonly cache = new Uint8Array(1024);
    private readonly tags = new Int32Array(2);
    private a = 0;
    private p = 0;
    private bank = 0;
    private pc = 0;
    private flags = 0;
    private lo = 0;
    private hi = 0;
    private mar = 0;
    private mdr = 0;
    private dpr = 0;
    private data = 0;
    private lookup = 0;

    pal = false;
    private phase = 0;
    private halted = true;
    private locked = false;
    private suspend = 0;
    private stall = 0;
    private interrupt = false;
    irq = false;
    private fill = 0;
    private dma = 0;
    private transfer = 0;
    private pending = 0;
    private writing = false;
    private address = 0;

    constructor(private readonly rom: (offset: number) => number) {
        mathRom();
        this.reset();
    }

    reset() {
        this.io.fill(0);
        this.io[16] = 0x33;
        this.io[18] = 1;
        this.gpr.fill(0);
        this.stack.fill(0);
        this.tags.fill(-1);
        this.cache.fill(0);
        this.a = this.p = this.bank = this.pc = this.flags = this.lo = this.hi = 0;
        this.mar = this.mdr = this.dpr = this.data = this.lookup = 0;
        this.phase = this.suspend = this.stall = this.fill = this.dma = 0;
        this.transfer = this.pending = this.address = 0;
        this.irq = this.interrupt = this.locked = this.writing = false;
        this.halted = true;
    }

    state(device: (owner: object, names: string) => void) {
        device(this,"ram io gpr stack cache tags a p bank pc flags lo hi mar mdr dpr data lookup");
        device(this,"phase halted locked suspend stall interrupt irq fill dma transfer pending writing address");
    }

    validate() {
        const invalid = (value: number) => value < 0 || value > MASK;
        if ([this.a,this.lo,this.hi,this.mar,this.mdr,this.dpr,this.data,this.lookup,this.address].some(invalid) ||
            this.gpr.some(invalid) || this.stack.some(v => v > 0x7fffff) ||
            this.tags.some(v => v < -1 || v > MASK) || this.io[8] > 1 || this.io[14] > 127 ||
            this.io[12] > 3 || (this.io[16] & 0x88) || this.io[17] > 1 || this.io[18] > 1 ||
            (this.fill && this.tags[this.io[8]] === -1) ||
            this.pc < 0 || this.pc > 255 || this.bank < 0 || this.bank > 32767 || this.p < 0 || this.p > 32767 ||
            this.flags < 0 || this.flags > 15 || this.phase < 0 || this.phase >= this.divisor ||
            this.suspend < -1 || this.suspend > 224 || this.stall < 0 || this.stall > 7 ||
            this.fill < 0 || this.fill > 512 || this.dma < 0 || this.dma > 65535 ||
            this.transfer < 0 || this.transfer > 16 || this.pending < 0 || this.pending > 7) {
            throw new Error("Invalid Cx4 state");
        }
    }

    private get busy() { return !!(this.fill || this.dma || this.pending); }
    private word(i: number) { return this.io[i] | this.io[i+1] << 8; }
    private long(i: number) { return this.word(i) | this.io[i+2] << 16; }

    // The host sees the vector registers in place of the ROM header
    // while the DSP owns the external bus. Its own reads bypass that gate.
    read(a: number, internal = false): number | undefined {
        if (isRom(a)) {
            const offset = ((a & 0x3f0000) >> 1) | (a & 32767);
            if (internal || !this.busy) return this.rom(offset);
            if ((offset & ~63) === 0x7fc0) return this.port(offset & 63);
            return;
        }
        if (isRam(a)) return 0;
        if ((a & 0x40e000) !== 0x6000) return;
        const addr = a & 4095;
        if (addr < 3072) return this.ram[addr];
        if (addr < 0xf40) return 0;
        return this.port(addr-0xf40);
    }

    private port(i: number) {
        if (i >= 64) {
            const n = i & 63;
            return n >= 48 ? 0 : (this.gpr[Math.floor(n/3)] >> (8*(n%3))) & 255;
        }
        if (i < 19 || i >= 32) return this.io[i];
        if (i === 24 || i === 26) return 0;
        return (this.suspend ? 1 : 0) | (this.interrupt ? 2 : 0) |
            (this.busy || !this.halted ? 64 : 0) | (this.busy ? 128 : 0);
    }

    write(a: number, value: number) {
        if ((a & 0x40e000) !== 0x6000) return;
        const addr = a & 4095;
        if (addr < 3072) { this.ram[addr] = value; return; }
        const i = addr - 0xf40;
        if (i < 0) return;
        if (i >= 64) {
            const n = i & 63, shift = 8*(n%3), reg = Math.floor(n/3);
            if (n < 48) this.gpr[reg] = (this.gpr[reg] & ~(255 << shift)) | (value << shift);
            return;
        }
        if (i === 8 && this.fill) {
            if (!this.halted) return;
            this.tags[this.io[8]] = -1;
        }
        if (i < 19 || i >= 32) this.io[i] = value;
        switch (i) {
            case 7:
                if (this.halted) {
                    this.dma = this.word(3);
                    this.transfer = 0;
                }
                break;
            case 8:
                this.io[8] &= 1;
                if (this.halted) {
                    this.bank = this.word(13);
                    this.prefetch();
                }
                break;
            case 12: this.io[12] &= 3; break;
            case 14: this.io[14] &= 127; break;
            case 15:
                if (this.halted) {
                    this.bank = this.word(13);
                    this.pc = value;
                    this.halted = false;
                }
                break;
            case 16: this.io[16] &= 0x77; break;
            case 17:
                this.io[17] &= 1;
                if (value & 1) this.irq = this.interrupt = false;
                break;
            case 18: this.io[18] &= 1; break;
            case 19:
                if (this.fill) this.tags[this.io[8]] = -1;
                this.locked = false;
                this.halted = true;
                this.dma = this.fill = this.transfer = this.stall = 0;
                break;
            case 21: this.suspend = -1; break;
            case 29: this.suspend = 0; break;
            case 30: this.interrupt = false; break;
            default: if (i >= 22 && i <= 28) this.suspend = (i-21)*32;
        }
    }

    private halt() {
        this.halted = true;
        if (!this.io[17]) this.interrupt = this.irq = true;
    }

    private get base() { return (this.long(9) + this.bank*512) & MASK; }
    private prefetch() {
        this.tags[this.io[8]] = this.base;
        this.fill = 512;
        this.transfer = 0;
    }

    private selectPage() {
        let page = this.io[8];
        if (this.tags[page] === this.base) return true;
        page ^= 1;
        if (this.tags[page] === this.base) {
            this.io[8] = page;
            return true;
        }
        if (this.io[12] & (1 << page)) page ^= 1;
        if (this.io[12] & (1 << page)) this.halt();
        else {
            this.io[8] = page;
            this.prefetch();
        }
        return false;
    }

    private cost(a: number) {
        return isRom(a) ? 1+(this.io[16] >> 4) : isRam(a) ? 1+(this.io[16] & 7) : 0;
    }

    private copyByte() {
        if (this.fill) {
            const index = 512-this.fill, page = this.io[8], a = (this.tags[page]+index) & MASK;
            if (!this.transfer) this.transfer = Math.max(1,this.cost(a));
            if (--this.transfer) return;
            this.cache[page*512+index] = this.read(a,true) ?? 0;
            this.fill--;
            return;
        }
        const offset = this.word(3)-this.dma;
        const src = (this.long(0)+offset) & MASK, dst = (this.long(5)+offset) & MASK;
        if (!this.transfer) {
            if (isRom(src) && isRom(dst) || isRam(src) && isRam(dst)) {
                this.locked = true;
                return;
            }
            this.transfer = Math.max(1,this.cost(src)+this.cost(dst));
        }
        if (--this.transfer) return;
        this.dma--;
        this.write(dst,this.read(src,true) ?? 0);
    }

    // Exact 20 MHz / master frequency ratios. The oscillator keeps its
    // phase while halted. No per-cycle loop is needed for idle periods.
    private get divisor() { return this.pal ? 2128137 : 189; }
    advance(ticks: number) {
        const total = this.phase + ticks * (this.pal ? 2000000 : 176);
        let cycles = Math.floor(total/this.divisor);
        this.phase = total - cycles*this.divisor;
        while (cycles-- > 0) {
            if (this.pending && !--this.pending) {
                if (this.writing) this.write(this.address,this.mdr & 255);
                else this.mdr = this.read(this.address,true) ?? 0;
            }
            if (this.locked || this.suspend === -1) {
                if (!this.pending) return;
            } else if (this.suspend) this.suspend--;
            else if (this.stall) this.stall--;
            else if (this.fill || this.dma) this.copyByte();
            else if (this.halted) {
                if (!this.pending) return;
            } else if (this.selectPage()) {
                const i = this.io[8]*512 + this.pc*2;
                const op = this.cache[i] | this.cache[i+1] << 8;
                this.next();
                this.execute(op);
            } else if (this.fill) this.copyByte();
        }
    }

    private next() {
        if (++this.pc < 256) return;
        this.pc = 0;
        if (this.io[8] || this.io[12] & 2) return this.halt();
        this.io[8] = 1;
        this.bank = this.p;
    }

    private request(reg: number, writing: boolean) {
        this.address = this.mar;
        this.writing = writing;
        this.pending = Math.max(1,reg === 0x2e ? this.io[16] >> 4 : this.io[16] & 7);
    }

    private load(reg: number) {
        if (reg >= 0x60) return this.gpr[reg & 15];
        if (reg >= 0x50) return constants[reg & 15];
        switch (reg) {
            case 1: return this.hi;
            case 2: return this.lo;
            case 3: return this.mdr;
            case 8: return this.lookup;
            case 12: return this.data;
            case 0x13: return this.mar;
            case 0x1c: return this.dpr;
            case 0x20: return this.pc;
            case 0x28: return this.p;
            case 0x2e: case 0x2f: this.request(reg,false);
        }
        return 0;
    }

    private store(reg: number, value: number) {
        if (reg >= 0x60) this.gpr[reg & 15] = value;
        switch (reg) {
            case 1: this.hi = value; break;
            case 2: this.lo = value; break;
            case 3: this.mdr = value; break;
            case 8: this.lookup = value; break;
            case 12: this.data = value; break;
            case 0x13: this.mar = value; break;
            case 0x1c: this.dpr = value; break;
            case 0x20: this.pc = value & 255; break;
            case 0x28: this.p = value & 32767; break;
            case 0x2e: case 0x2f: this.request(reg,true); break;
        }
    }

    private nz(value: number) {
        const result = value & MASK;
        this.flags = (this.flags & (C|V)) | (result & SIGN ? N : !result ? Z : 0);
        return result;
    }

    private alu(code: number, y: number) {
        const group = code & 0xf8;
        const x = (this.a << shifts[code & 3]) & MASK;
        if (group < 0x98) {
            const reverse = group === 0x48 || group === 0x88;
            const left = reverse ? y : x, right = reverse ? x : y;
            const add = group === 0x80;
            const result = add ? left + right : left - right;
            this.flags = (add ? result > MASK : result >= 0) ? C : 0;
            // HG51B uses the same overflow test for ADD and SUB in ares.
            if (~(left ^ right) & (left ^ result) & SIGN) this.flags |= V;
            const value = this.nz(result);
            if (group >= 0x80) this.a = value;
            return;
        }
        if (group === 0x98) {
            // All signed 24 x 24 products are exact JavaScript integers.
            const product = signed(this.a) * signed(y);
            this.lo = product & MASK;
            this.hi = Math.floor(product/0x1000000) & MASK;
            return;
        }
        const n = (y & 31) > 24 ? 0 : y & 31;
        switch (group) {
            case 0xa0: this.a = this.nz(~(x ^ y)); break;
            case 0xa8: this.a = this.nz(x ^ y); break;
            case 0xb0: this.a = this.nz(x & y); break;
            case 0xb8: this.a = this.nz(x | y); break;
            case 0xc0: this.a = this.nz(this.a >>> n); break;
            case 0xc8: this.a = this.nz(signed(this.a) >> n); break;
            case 0xd0: this.a = this.nz(this.a >>> n | this.a << (24-n)); break;
            case 0xd8: this.a = this.nz(this.a << n); break;
        }
    }

    private execute(op: number) {
        const code = op >>> 8, mode = code & 3, imm = op & 255, reg = op & 127;
        if (code >= 0x80 && code < 0xe0 || code >= 0x48 && code < 0x58) {
            this.alu(code,code & 4 ? imm : this.load(reg));
            return;
        }
        if (code < 0x40) {
            const kind = code & 0x1c;
            if (kind === 0x1c) {
                if (code < 0x20) { this.stall = this.pending; return; } // WAIT
                this.bank = this.stack[0] >>> 8;
                this.pc = this.stack[0] & 255;
                this.stack.copyWithin(0,1);
                this.stack[7] = 0;
                this.stall = 2;
            } else if (kind >= 8) {
                const flag = conditions[(kind >> 2)-2];
                if (flag && !(this.flags & flag)) return;
                if (code & 0x20) {
                    this.stack.copyWithin(1,0,7);
                    this.stack[0] = this.bank << 8 | this.pc;
                }
                if (code & 2) this.bank = this.p;
                this.pc = imm;
                this.stall = 2;
            } else if (code >= 0x24 && ((this.flags >> mode) & 1) === (op & 1)) {
                this.next();
                this.stall = 1;
            }
            return;
        }
        switch (code & 0xfc) {
            case 0x40: this.mar = (this.mar+1) & MASK; break;
            case 0x58:
                if (mode === 1) this.a = this.nz(this.a << 24 >> 24);
                if (mode === 2) this.a = this.nz(this.a << 16 >> 16);
                break;
            case 0x60: case 0x64: {
                const value = code & 4 ? imm : mode === 3 ? this.gpr[op & 15] : this.load(reg);
                if (mode === 0) this.a = value;
                if (mode === 1) this.mdr = value;
                if (mode === 2) this.mar = value;
                if (mode === 3) this.p = value & 32767;
                break;
            }
            case 0x68: case 0x6c: case 0xe8: case 0xec: {
                if (mode === 3) break;
                let addr = (code & 4 ? this.dpr + imm : this.a) & 4095;
                if (addr >= 3072) addr -= 1024;
                const shift = 8*mode;
                if (code & 0x80) this.ram[addr] = this.data >> shift;
                else this.data = (this.data & ~(255 << shift)) | this.ram[addr] << shift;
                break;
            }
            case 0x70: case 0x74: this.lookup = mathRom()[(code & 4 ? op : this.a) & 1023]; break;
            case 0x7c:
                if (!mode) this.p = (this.p & 0x7f00) | imm;
                if (mode === 1) this.p = (this.p & 255) | (imm & 127) << 8;
                break;
            case 0xe0:
                if (mode < 2) this.store(reg,mode ? this.mdr : this.a);
                break;
            case 0xf0: {
                const tmp = this.gpr[op & 15];
                this.gpr[op & 15] = this.a;
                this.a = tmp;
                break;
            }
            case 0xf8: this.a = this.p = this.data = this.dpr = 0; break;
            case 0xfc: this.halt(); break;
        }
    }
}

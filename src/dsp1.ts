// Cartridge DSP-1. Nintendo Book II, chapter 3 gives the word protocol,
// operation order and processing cycles. All port words are little-endian.
import type { Timing } from "./timing.js";

const dspHz = 7_600_000;

const signed = (value: number) => (value << 16) >> 16;
const mul = (a: number, b: number) => (a * b) >> 15;
const sine = new Int16Array(192);
for (let i = 0; i < sine.length; i++) {
    sine[i] = i === 64 ? 32767 : Math.sin(i * Math.PI / 128) * 32768;
}

// Interpolate between angle nodes with the chip's truncated fine step.
// A cosine is evaluated separately because its rounding is asymmetric.
function trig(angle: number): [number, number] {
    if (angle === -32768) return [0, -32768];
    const phase = Math.abs(angle), index = phase >> 8;
    const fine = Math.floor((phase & 255) * 355 / 113);
    const a = sine[index], b = sine[index + 64];
    const sin = Math.min(32767, a + mul(b, fine));
    const cos = b - mul(a, fine);
    return [angle < 0 ? -sin : sin, cos < -32768 ? -32767 : cos];
}

// Count redundant sign bits in a signed 16-bit word or 31-bit product.
function leading(value: number) {
    return Math.clz32(value < 0 ? ~value : value);
}

function normalize(word: number, exponent = 0): [number, number] {
    const x = signed(word), shift = leading(x) - 17;
    return [signed(x << shift), exponent - shift];
}

function product(value: number): [number, number] {
    const x = (value << 1) >> 1, shift = leading(x) - 2;
    return [(x << shift) >> 15, shift];
}

function scaled(value: number, exponent: number) {
    const [fraction, power] = normalize(value, exponent);
    if (power > 0) return Math.sign(fraction) * 32767;
    if (power < -15) return 0;
    return fraction >> -power;
}

// Use a rounded seven-bit reciprocal estimate and two fixed-point
// refinements. Negative exact powers of two use a different exponent.
function reciprocal(word: number, power: number): [number, number] {
    const x = signed(word);
    if (!x) return [32767, 47];
    const [mantissa, exponent] = normalize(Math.min(32767, Math.abs(x)), power);
    if (mantissa === 16384) return x < 0 ? [-16384, 2 - exponent] : [32767, 1 - exponent];
    let r = Math.min(32767, Math.round(4194304 / (mantissa >> 7)));
    for (let i = 0; i < 2; i++) r = signed((r + mul(-r, mul(r, mantissa))) << 1);
    return [x < 0 ? -r : r, 1 - exponent];
}

function distance(squared: number) {
    if (!squared) return 0;
    let [value, shift] = product(squared);
    if (shift & 1) value >>= 1;
    const index = value >> 9;
    const a = rootNode(index);
    return (a + (((rootNode(index + 1) - a) * (value & 511)) >> 9)) >> (shift >> 1);
}

function rootNode(index: number) {
    // The last interior node rounds up. The lower adjacent range is
    // addressed on overflow of the signed squared length.
    if (index < 16) return Math.round(4194304 / (240 + index));
    return index === 63 ? 32510 : Math.floor(32767 * Math.sqrt(index / 64));
}

function rotate(angle: number, x: number, y: number): [number, number] {
    const [s, c] = trig(angle);
    return [signed(mul(x,c) + mul(y,s)), signed(mul(y,c) - mul(x,s))];
}

function gyrate(input: Int16Array, output: Int16Array) {
    const [z, x, y, u, f, l] = input;
    const [sy, cy] = trig(y), [sx, cx] = trig(x);
    const [sec, exponent] = reciprocal(cx, 0);
    const [a, az] = product(u * cy - f * sy);
    const [b, ay] = product(u * cy + f * sy);
    const [sin, exp] = normalize(sx, exponent - ay);
    output[0] = z + scaled(mul(a, sec), exponent - az);
    output[1] = x + mul(u, sy) + mul(f, cy);
    output[2] = y + scaled(-mul(b, mul(sec, sin)), exp) + l;
}

// Attitude matrices A, B and C occupy consecutive sets of nine words.
// Apply the scale before composing rotations, preserving each truncation.
function attitude(matrix: Int16Array, base: number, input: Int16Array) {
    const [scale, z, y, x] = input;
    const [sz, cz] = trig(z), [sy, cy] = trig(y), [sx, cx] = trig(x);
    const k = scale >> 1, a = mul(k, cz), b = mul(k, sz);
    const ac = mul(a,cx), as = mul(a,sx), bc = mul(b,cx), bs = mul(b,sx);
    matrix.set([
        mul(a,cy), bc + mul(as,sy), bs - mul(ac,sy),
        -mul(b,cy), ac - mul(bs,sy), as + mul(bc,sy),
        mul(k,sy), -mul(mul(k,sx),cy), mul(mul(k,cx),cy)
    ], base);
}

// Zenith limits indexed by the number of leading sign bits of the height.
const horizon = [14516,14519,14522,14526,14528,14532,14535,14538,
    14542,14544,14548,14551,14554,14557,14560,14564];

class Camera {
    // Origin, screen normal, right and up vectors in world space.
    readonly axes = new Int16Array(12);
    readonly lens = new Int16Array(11);
    readonly center = new Int16Array(2);

    set(input: Int16Array, output: Int16Array) {
        const [x,y,z,eye,focal,azimuth,zenith] = input;
        const [sa,ca] = trig(azimuth), [sz,cz] = trig(zenith);
        const nx = mul(sz,-sa), ny = mul(sz,ca), nz = mul(cz,32767);
        const fx = x + mul(eye,nx), fy = y + mul(eye,ny), fz = z + mul(eye,nz);
        this.axes.set([fx - mul(focal,nx), fy - mul(focal,ny), fz - mul(focal,nz),
            nx,ny,nz, mul(ca,32767),mul(sa,32767),0, mul(cz,-sa),mul(cz,ca),mul(-sz,32767)]);
        const [height, exp] = normalize(fz);
        const limit = horizon[-exp] * (zenith < 0 ? -1 : 1);
        const angle = zenith < 0 ? Math.max(zenith, limit + 1) : Math.min(zenith, limit);
        let [sin, cos] = trig(angle);
        const [sec, power] = reciprocal(cos, 0);
        const offset = mul(scaled(mul(height,sec), exp + power), sin);
        output[2] = fx + mul(offset,sa);
        output[3] = fy - mul(offset,ca);

        // Smooth the transition when the horizon enters the screen. Target
        // uses the initial secant, while raster uses the corrected one.
        output[0] = 0;
        if (zenith !== angle || zenith === limit) {
            const excess = Math.max(-32767,zenith) - limit;
            const t = signed(~((excess - Number(excess >= 0)) << 2));
            const t2 = mul(t,t);
            output[0] = -mul(mul(25736 + mul(mul(t,5292),t),t),focal);
            cos = signed(cos + mul(mul(t2,10106 + mul(t2,2598)),cos));
        }
        const line = mul(focal,cos);
        const [csc, shift] = reciprocal(sin, 0);
        const [v, ve] = normalize(line, shift);
        const [m, e] = normalize(mul(v,csc), ve);
        output[1] = m === -32768 ? scaled(16384,e + 1) : scaled(-m,e);
        const [adjusted, ae] = reciprocal(cos, 0);
        this.lens.set([sa,ca,sz,line,height,exp,sec,power,adjusted,ae,focal]);
        this.center.set(output.subarray(2));
    }

    ground(row: number, column: number, output: Int16Array, target: boolean) {
        const [sa,ca,sz,line,height,exp,s1,e1,s2,e2] = this.lens;
        const [inv, shift] = reciprocal(line + mul(row,sz), target ? 8 : 7);
        const factor = mul(height,inv);
        let u = scaled(factor,exp + shift);
        let v = scaled(mul(factor,target ? s1 : s2),exp + shift + (target ? e1 : e2));
        if (target) {
            u = mul(u,signed(column << 8));
            v = mul(v,signed(row << 8));
            output[0] = this.center[0] + mul(u,ca) + mul(v,-sa);
            output[1] = this.center[1] - mul(u,sa) + mul(v,ca);
        } else {
            output[0] = mul(u,ca);
            output[1] = mul(v,-sa);
            output[2] = mul(u,sa);
            output[3] = mul(v,ca);
        }
    }

    project(input: Int16Array, output: Int16Array) {
        const axes = this.axes, focal = this.lens[10];
        const [u,eu] = product(input[0] - axes[0]);
        const [v,ev] = product(input[1] - axes[1]);
        const [w,ew] = product(input[2] - axes[2]);
        const shift = Math.min(eu,ev,ew);
        const aligned = (c: number, e: number) => e === shift ? mul(c >> 1,32767) :
            e - shift > 15 ? 0 : (c >> 1) >> (e - shift);
        const x = aligned(u,eu), y = aligned(v,ev), z = aligned(w,ew);
        const dot = (i: number) => signed(mul(x,axes[i]) + mul(y,axes[i+1]) + mul(z,axes[i+2]));
        const power = 17 - shift;
        let depth = signed(-dot(3));
        depth = power >= 0 ? depth << power : depth >> -power;
        const [den, de] = product((focal & 65535) + (depth === -1 ? 0 : depth >> 1));
        const [inverse, ie] = reciprocal(den,0);
        const [length, le] = normalize(focal);
        const ratio = mul(inverse,length), exponent = le + de - 15;
        output[0] = scaled(mul(dot(6),ratio), exponent + power);
        output[1] = scaled(mul(dot(9),ratio), exponent + power);
        output[2] = scaled(ratio, exponent + ie - 7);
    }
}

// Processing cycles following each input and output word (Book II §3-5).
// Commands themselves take six cycles. Raster has a separate repeat delay.
type Command = { code: number; input: number[]; output: number[] };
const commands: (Command | undefined)[] = [];
function register(code: number, input: number[], output: number[], ...aliases: number[]) {
    const spec = {code, input, output};
    for (const id of [code, ...aliases]) commands[id] = spec;
}
register(0x00, [12,4], [4], 0x20);
register(0x10, [13,73], [2,4], 0x30);
register(0x04, [12,34], [3,4], 0x24);
register(0x08, [14,4,4], [2,4]);
register(0x18, [12,4,4,8], [4], 0x38);
register(0x28, [15,4,127], [4]);
register(0x0c, [12,3,37], [2,4], 0x2c);
register(0x1c, [13,3,2,2,2,107], [6,2,4], 0x3c);
register(0x02, [11,2,2,3,3,4,839], [2,10,5,5], 0x12,0x22,0x32);
register(0x0a, [211], [3,3,3,7], 0x1a);
register(0x06, [12,4,596], [3,2,4], 0x16,0x26,0x36);
register(0x0e, [11,203], [4,4], 0x1e,0x2e,0x3e);
register(0x14, [14,2,2,2,2,406], [2,4,4], 0x34);
register(0x0f, [14], [4], 0x07);
register(0x2f, [14], [4], 0x27);
for (let n = 0; n < 64; n += 16) {
    register(n+1, [13,4,4,137], [], n+5);
    register(n+3, [13,4,7], [5,5,4]);
    register(n+13, [14,4,7], [5,5,4], n+9);
    register(n+11, [15,4,7], [4]);
}

export class Dsp1 {
    private readonly input = new Int16Array(7);
    private readonly output = new Int16Array(4);
    private readonly matrices = new Int16Array(27);
    private readonly camera = new Camera();
    private opcode = -1;
    private writing = false;
    private index = 0;
    private high = false;
    private data = 0x80;
    private ready = 0;

    constructor(private readonly clock: Timing) {}

    reset() {
        this.opcode = -1;
        this.high = this.writing = false;
        this.ready = this.index = 0;
        this.data = 0x80;
        this.input.fill(0);
        this.output.fill(0);
        this.matrices.fill(0);
        this.camera.axes.fill(0);
        this.camera.lens.fill(0);
        this.camera.center.fill(0);
    }

    state(device: (owner: object, names: string) => void) {
        device(this, "opcode writing index high data ready input output matrices");
        device(this.camera, "axes lens center");
    }

    validate() {
        const op = commands[this.opcode];
        const idle = this.opcode === -1;
        if (this.ready < 0 || this.ready > this.clock.ticks + this.duration(839) ||
            this.data < 0 || this.data > 65535 || this.index < 0 ||
            (idle ? this.index || this.high || this.writing :
                !op || this.index >= (this.writing ? op.input : op.output).length)) {
            throw new Error("Invalid DSP-1 transfer");
        }
    }

    private duration(cycles: number) {
        return Math.ceil(cycles * this.clock.masterHz / dspHz);
    }

    private wait(cycles: number) {
        this.ready = this.clock.ticks + this.duration(cycles);
    }

    status() {
        return (this.clock.ticks >= this.ready ? 128 : 0) | (this.opcode === -1 ? 4 : 0) | (this.high ? 16 : 0);
    }

    read(peek: boolean) {
        // Keep the previous word on DR while processing. Peeking at a
        // pending response must neither latch it nor consume a byte.
        const ready = this.clock.ticks >= this.ready;
        const data = ready && !this.writing && this.opcode !== -1 && !this.high
            ? this.output[this.index] & 65535 : this.data;
        const value = this.high ? data >>> 8 : data & 255;
        if (!peek && ready && this.opcode !== -1) {
            this.data = data;
            this.advance();
        }
        return value;
    }

    write(value: number) {
        // Allow a low byte just before RQM when a CPU word write spans
        // the deadline. The high byte must arrive after processing ends.
        const remaining = this.ready - this.clock.ticks;
        if (remaining > 0 && (!this.writing || this.high || remaining > 8)) return;
        if (this.opcode === -1) {
            if (!commands[value]) return;
            this.opcode = value;
            this.writing = true;
            this.wait(6);
            return;
        }
        this.data = this.high ? (this.data & 255) | (value << 8) : (this.data & 0xff00) | value;
        this.advance(true);
    }

    private advance(write = false) {
        this.high = !this.high;
        if (this.high) return;
        const op = commands[this.opcode]!;
        if (this.writing) {
            this.input[this.index] = this.data;
            this.wait(op.input[this.index++]);
            if (this.index < op.input.length) return;
            this.execute(op.code);
            this.writing = false;
            this.index = 0;
        } else {
            this.wait(op.output[this.index++]);
            // The CPU can replace the fourth raster word with $8000 to stop.
            // A 16-bit status poll can echo RQM in both bytes of the stop
            // word. Only treat that pattern as a stop on a host write.
            const end = this.data === 0x8000 || (write && this.data === 0x8080);
            if (op.code === 0x0a && this.index === 4 && !end) {
                this.index = 0;
                this.input[0]++;
                this.execute(op.code);
                this.wait(this.opcode === 0x0a ? 200 : 199);
            }
        }
        if (this.index === op.output.length) {
            this.opcode = -1;
            this.index = 0;
            this.data = 0x80;
        }
    }

    private execute(code: number) {
        const p = this.input, out = this.output;
        const a = p[0], b = p[1], c = p[2];
        switch (code) {
            case 0x00: out[0] = mul(a,b) + (this.opcode >> 5); return;
            case 0x10: out.set(reciprocal(a,b)); return;
            case 0x04: {
                const [sin,cos] = trig(a);
                out[0] = mul(b,sin);
                out[1] = mul(b,cos);
                return;
            }
            case 0x08: case 0x18: case 0x28: {
                const squared = a*a + b*b + c*c;
                if (code === 0x08) {
                    out[0] = squared << 1;
                    out[1] = squared >> 15;
                } else if (code === 0x18) out[0] = ((squared - p[3]*p[3]) >> 15) + (this.opcode >> 5);
                else out[0] = distance(squared);
                return;
            }
            case 0x0c: out.set(rotate(a,b,c)); return;
            case 0x1c: {
                const [x,y] = rotate(a,p[3],p[4]);
                const [z,rx] = rotate(b,p[5],x);
                out[0] = rx;
                out.set(rotate(c,y,z),1);
                return;
            }
            case 0x02: this.camera.set(p,out); return;
            case 0x0a: this.camera.ground(a,0,out,false); return;
            case 0x06: this.camera.project(p,out); return;
            case 0x0e: this.camera.ground(b,a,out,true); return;
            case 0x14: gyrate(p,out); return;
            case 0x0f: out[0] = 0; return;
            case 0x2f: out[0] = 256; return;
        }

        const m = this.matrices, base = ((code >> 4) % 3) * 9;
        if ((code & 15) === 1) return attitude(m,base,p);
        if ((code & 15) === 11) {
            out[0] = (a*m[base] + b*m[base+3] + c*m[base+6]) >> 15;
            return;
        }
        const row = (code & 15) === 3, step = row ? 1 : 3;
        for (let i = 0; i < 3; i++) {
            const j = base + i * (row ? 3 : 1);
            out[i] = mul(a,m[j]) + mul(b,m[j+step]) + mul(c,m[j+2*step]);
        }
    }
}

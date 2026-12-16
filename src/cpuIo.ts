import type { Timing } from "./timing.js";

// Two standard pads share a latch. Automatic polling clocks the same shift
// registers as $4016/$4017, including interference from manual reads.
export class Controllers {
    private readonly buttons = new Uint16Array(2);
    private readonly shift = new Uint16Array(2);
    readonly result = new Uint16Array(4);
    private strobe = false;
    private phase = 0;
    get busy() { return this.phase !== 0; }

    set(port: number, mask: number) {
        if (port !== 1 && port !== 2) throw new RangeError("Expected controller port 1 or 2");
        this.buttons[port - 1] = mask & 0xfff0;
    }

    reset() {
        this.strobe = false;
        this.phase = 0;
        this.shift.fill(0);
        this.result.fill(0);
    }

    latch(high: boolean) {
        if (this.strobe && !high) this.shift.set(this.buttons);
        this.strobe = high;
    }

    serial(index: number, peek: boolean) {
        if (this.strobe) return this.buttons[index] >>> 15;
        const bit = this.shift[index] >>> 15;
        if (!peek) this.shift[index] = (this.shift[index] << 1) | 1;
        return bit;
    }

    poll(clock: Timing, enabled: boolean) {
        if (!this.phase) {
            if (!enabled) return;
            this.latch(true);
            this.result.fill(0);
            this.phase = 1;
            clock.nextJoy(128);
        } else if (this.phase === 1) {
            this.latch(false);
            this.phase++;
            clock.nextJoy(128);
        } else if (this.phase <= 17) {
            for (let i = 0; i < 2; i++) this.result[i] = (this.result[i] << 1) | this.serial(i, false);
            this.phase++;
            clock.nextJoy(this.phase === 18 ? 128 : 256);
        } else this.phase = 0;
    }
}

// A bit per CPU cycle. The partial result is visible through $4214-$4217.
class Arithmetic {
    a = 255;
    dividend = 65535;
    quotient = 0;
    result = 0;
    private shift = 0;
    private multiply = 0;
    private divide = 0;

    startMultiply(value: number) {
        this.result = 0;
        if (this.multiply || this.divide) return;
        this.quotient = (value << 8) | this.a;
        this.shift = value;
        this.multiply = 8;
    }

    startDivide(value: number) {
        this.result = this.dividend;
        if (this.multiply || this.divide) return;
        this.shift = value << 16;
        this.divide = 16;
    }

    cycle() {
        if (this.multiply) {
            if (this.quotient & 1) this.result = (this.result + this.shift) & 65535;
            this.quotient >>>= 1;
            this.shift <<= 1;
            this.multiply--;
        } else if (this.divide) {
            this.quotient = (this.quotient << 1) & 65535;
            this.shift >>>= 1;
            if (this.result >= this.shift) {
                this.result -= this.shift;
                this.quotient |= 1;
            }
            this.divide--;
        }
    }
}

export class CpuIo {
    readonly pads = new Controllers();
    math = new Arithmetic();
    fast = false;
    irq = false;
    nmi = false;
    nmiPending = false;
    enable = 0;
    port = 255;
    private htime = 511;
    private vtime = 511;

    constructor(private readonly clock: Timing) {}

    reset() {
        this.fast = this.irq = this.nmi = this.nmiPending = false;
        this.enable = 0;
        this.port = 255;
        this.htime = this.vtime = 511;
        this.clock.timer(0, 511, 511);
        this.math = new Arithmetic();
        this.pads.reset();
    }

    read(addr: number, mdr: number, peek: boolean) {
        switch (addr) {
            case 0x4016: return (mdr & 0xfc) | this.pads.serial(0, peek);
            case 0x4017: return (mdr & 0xe0) | 0x1c | this.pads.serial(1, peek);
            case 0x4210: {
                const value = (mdr & 0x70) | (this.nmi ? 128 : 0) | 2;
                if (!peek) this.nmi = false;
                return value;
            }
            case 0x4211: {
                const value = (mdr & 127) | (this.irq ? 128 : 0);
                if (!peek) this.irq = false;
                return value;
            }
            case 0x4212: return (mdr & 0x3e) | (this.clock.vblank ? 128 : 0) |
                (this.clock.hblank ? 64 : 0) | Number(this.pads.busy);
            case 0x4213: return this.port;
            case 0x4214: return this.math.quotient & 255;
            case 0x4215: return this.math.quotient >>> 8;
            case 0x4216: return this.math.result & 255;
            case 0x4217: return this.math.result >>> 8;
        }
        if (addr >= 0x4218 && addr <= 0x421f) {
            return (this.pads.result[(addr - 0x4218) >>> 1] >>> ((addr & 1) * 8)) & 255;
        }
        return mdr;
    }

    write(addr: number, value: number) {
        switch (addr) {
            case 0x4016: this.pads.latch(!!(value & 1)); return;
            case 0x4200:
                if (this.nmi && (value & 128) && !(this.enable & 128)) this.nmiPending = true;
                if (!(value & 0x30)) this.irq = false;
                this.enable = value;
                break;
            case 0x4201: this.port = value; return;
            case 0x4202: this.math.a = value; return;
            case 0x4203: this.math.startMultiply(value); return;
            case 0x4204: this.math.dividend = (this.math.dividend & 0xff00) | value; return;
            case 0x4205: this.math.dividend = (this.math.dividend & 255) | (value << 8); return;
            case 0x4206: this.math.startDivide(value); return;
            case 0x4207: this.htime = (this.htime & 256) | value; break;
            case 0x4208: this.htime = (this.htime & 255) | ((value & 1) << 8); break;
            case 0x4209: this.vtime = (this.vtime & 256) | value; break;
            case 0x420a: this.vtime = (this.vtime & 255) | ((value & 1) << 8); break;
            case 0x420d: this.fast = !!(value & 1); return;
            default: return;
        }
        this.clock.timer(this.enable, this.htime, this.vtime);
    }
}

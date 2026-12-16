import { Spc700 } from "./spc700.js";
import { Dsp, type SampleSink } from "./dsp.js";

// Original SPC700 program implementing the upload protocol. All acknowledgements
// below are executed by the CPU, so polling and transfer delays cost real cycles.
const bootstrap = Uint8Array.of(
    0xe8,0x00,0xcd,0xef,0xbd,          // A = 0, X = SP = $ef
    0xd4,0x00,0x1d,0xd0,0xfb,          // Clear direct RAM with X-indexed stores
    0xe8,0xaa,0x8d,0xbb,0xda,0xf4,     // Announce ready with MOVW $f4,YA
    0xe4,0xf4,0x68,0xcc,0xd0,0xfa,     // Wait for initial command $cc
    0xba,0xf6,0xda,0x00,               // command: copy destination word to $00
    0xba,0xf4,0xc4,0xf4,               // Read command and acknowledge its token
    0xdd,0xf0,0x19,0x8d,0x00,          // Zero command jumps to entry. Otherwise Y = 0
    0xe4,0xf4,0xd0,0xfc,               // Wait for first byte
    0xe4,0xf5,0xd7,0x00,0xcb,0xf4,     // Store at [$00]+Y and acknowledge Y
    0xfc,0xd0,0x02,0xab,0x01,          // Advance high address when Y wraps
    0x7e,0xf4,0xf0,0xf1,0x10,0xfa,     // Equal index gets data, older index waits
    0x2f,0xdc,                         // A forward skip signals a new command
    0x1f,0x00,0x00,0x00,0xc0,0xff      // JMP [$0000+X], padding and reset vector
);

export interface SoundOptions {
    ipl?: Uint8Array;
    sample?: SampleSink;
}

export class Smp {
    readonly ram = new Uint8Array(65536);
    readonly input = new Uint8Array(4);
    readonly output = new Uint8Array(4);
    readonly externalIpl: boolean;
    readonly dsp: Dsp;
    cpu = new Spc700(this);
    cycles = 0;
    private readonly ipl: Uint8Array;
    private readonly aux = new Uint8Array(2);
    private readonly target = new Uint8Array(3);
    private readonly divider = new Uint8Array(3);
    private readonly result = new Uint8Array(3);
    private test = 0x0a;
    private control = 128;
    private index = 0;
    private waits = 0;

    constructor(options: SoundOptions = {}) {
        if (options.ipl && options.ipl.length !== 64) throw new RangeError("Expected a 64-byte IPL");
        this.externalIpl = !!options.ipl;
        this.ipl = options.ipl ? new Uint8Array(options.ipl) : bootstrap;
        this.dsp = new Dsp(this.ram, options.sample);
    }

    copyIpl() { return this.ipl.slice(); }

    reset() {
        this.cpu = new Spc700(this);
        this.input.fill(0);
        this.output.fill(0);
        this.control = 128;
        this.test = 10;
        this.index = this.waits = 0;
        this.divider.fill(0);
        this.result.fill(0);
        this.dsp.reset();
    }

    private timer(n: number) {
        if (!(this.control & (1 << n))) return;
        // Typed byte rollover makes a target of zero divide by 256.
        this.divider[n]++;
        if (this.divider[n] === this.target[n]) {
            this.divider[n] = 0;
            this.result[n] = (this.result[n] + 1) & 15;
        }
    }

    run(count: number) {
        for (let i = 0; i < count; i++) {
            this.cycles++;
            this.dsp.cycle();
            if (!(this.cycles & 15) && (this.test & 9) === 8) {
                this.timer(2);
                if (!(this.cycles & 127)) {
                    this.timer(0);
                    this.timer(1);
                }
            }
            if (this.waits) this.waits--;
            else this.cpu.cycle();
        }
    }

    private delay(address: number) {
        const internal = (address & 0xfff0) === 0xf0 || (address >= 0xffc0 && (this.control & 128));
        const mode = (this.test >>> (internal ? 6 : 4)) & 3;
        this.waits = mode * mode;
    }

    read(address: number) {
        if (this.test & 0xf0) this.delay(address);
        if (address >= 0xffc0 && (this.control & 128)) return this.ipl[address & 63];
        if ((address & 0xfff0) !== 0xf0) return this.test & 4 ? 0x5a : this.ram[address];
        if (address === 0xf2) return this.index;
        if (address === 0xf3) return this.dsp.read(this.index & 127);
        if (address >= 0xf4 && address <= 0xf7) return this.input[address & 3];
        if (address === 0xf8 || address === 0xf9) return this.aux[address & 1];
        if (address >= 0xfd) {
            const index = address - 0xfd, value = this.result[index];
            this.result[index] = 0;
            return value;
        }
        return 0;
    }

    write(address: number, value: number) {
        if (this.test & 0xf0) this.delay(address);
        // Even I/O and overlay writes reach physical ARAM, visible to the DSP.
        if ((this.test & 6) === 2) this.ram[address] = value;
        switch (address) {
            case 0xf0:
                if (!(this.cpu.psw & 32)) this.test = value;
                break;
            case 0xf1:
                for (let i = 0; i < 3; i++) {
                    if (value & ~this.control & (1 << i)) this.divider[i] = this.result[i] = 0;
                }
                if (value & 16) this.input.fill(0,0,2);
                if (value & 32) this.input.fill(0,2,4);
                this.control = value;
                break;
            case 0xf2: this.index = value; break;
            case 0xf3: if (this.index < 128) this.dsp.write(this.index, value); break;
            case 0xf4: case 0xf5: case 0xf6: case 0xf7: this.output[address & 3] = value; break;
            case 0xf8: case 0xf9: this.aux[address & 1] = value; break;
            case 0xfa: case 0xfb: case 0xfc: this.target[address - 0xfa] = value; break;
        }
    }
}

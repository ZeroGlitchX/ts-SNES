// Hardware coefficients from Fullsnes, SNES APU DSP BRR Pitch. Preserve
// rounding errors in the four-tap sums (2047..2049) and intermediate wrap.
const gaussian = Int16Array.of(
    0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,
    1,1,1,1,1,1,1,1,1,1,1,2,2,2,2,2,
    2,2,3,3,3,3,3,4,4,4,4,4,5,5,5,5,
    6,6,6,6,7,7,7,8,8,8,9,9,9,10,10,10,
    11,11,11,12,12,13,13,14,14,15,15,15,16,16,17,17,
    18,19,19,20,20,21,21,22,23,23,24,24,25,26,27,27,
    28,29,29,30,31,32,32,33,34,35,36,36,37,38,39,40,
    41,42,43,44,45,46,47,48,49,50,51,52,53,54,55,56,
    58,59,60,61,62,64,65,66,67,69,70,71,73,74,76,77,
    78,80,81,83,84,86,87,89,90,92,94,95,97,99,100,102,
    104,106,107,109,111,113,115,117,118,120,122,124,126,128,130,132,
    134,137,139,141,143,145,147,150,152,154,156,159,161,163,166,168,
    171,173,175,178,180,183,186,188,191,193,196,199,201,204,207,210,
    212,215,218,221,224,227,230,233,236,239,242,245,248,251,254,257,
    260,263,267,270,273,276,280,283,286,290,293,297,300,304,307,311,
    314,318,321,325,328,332,336,339,343,347,351,354,358,362,366,370,
    374,378,381,385,389,393,397,401,405,410,414,418,422,426,430,434,
    439,443,447,451,456,460,464,469,473,477,482,486,491,495,499,504,
    508,513,517,522,527,531,536,540,545,550,554,559,563,568,573,577,
    582,587,592,596,601,606,611,615,620,625,630,635,640,644,649,654,
    659,664,669,674,678,683,688,693,698,703,708,713,718,723,728,732,
    737,742,747,752,757,762,767,772,777,782,787,792,797,802,806,811,
    816,821,826,831,836,841,846,851,855,860,865,870,875,880,884,889,
    894,899,904,908,913,918,923,927,932,937,941,946,951,955,960,965,
    969,974,978,983,988,992,997,1001,1005,1010,1014,1019,1023,1027,1032,1036,
    1040,1045,1049,1053,1057,1061,1066,1070,1074,1078,1082,1086,1090,1094,1098,1102,
    1106,1109,1113,1117,1121,1125,1128,1132,1136,1139,1143,1146,1150,1153,1157,1160,
    1164,1167,1170,1174,1177,1180,1183,1186,1190,1193,1196,1199,1202,1205,1207,1210,
    1213,1216,1219,1221,1224,1227,1229,1232,1234,1237,1239,1241,1244,1246,1248,1251,
    1253,1255,1257,1259,1261,1263,1265,1267,1269,1270,1272,1274,1275,1277,1279,1280,
    1282,1283,1284,1286,1287,1288,1290,1291,1292,1293,1294,1295,1296,1297,1297,1298,
    1299,1300,1300,1301,1302,1302,1303,1303,1303,1304,1304,1304,1304,1304,1305,1305,
);

const rates = [0,2048,1536,1280,1024,768,640,512,384,320,256,192,160,128,96,80,64,48,40,32,24,20,16,12,10,8,6,5,4,3,2,1];
const offsets = [536,0,1040];
const release = 0, attack = 1, decay = 2, sustain = 3;
const signed = (n: number) => (n << 16) >> 16;
const clamp = (n: number) => n < -32768 ? -32768 : n > 32767 ? 32767 : n;

function fires(counter: number, rate: number) {
    return rate !== 0 && (counter + (rate >= 30 ? 0 : offsets[rate % 3])) % rates[rate] === 0;
}

// One signed nibble and two previous, left-aligned 15-bit samples.
export function brr(header: number, nibble: number, last: number, prior: number) {
    const shift = header >>> 4, old = last >> 1, older = prior >> 1;
    let value = shift < 13 ? (nibble << shift) >> 1 : nibble < 0 ? -2048 : 0;
    switch ((header >>> 2) & 3) {
        case 1: value += old + (-old >> 4); break;
        case 2: value += last + ((-3 * old) >> 5) - older + (older >> 4); break;
        case 3: value += last + ((-13 * old) >> 6) - older + ((3 * older) >> 4); break;
    }
    return signed(clamp(value) * 2);
}

class Voice {
    private readonly history = new Int16Array(12);
    private cursor = 0;
    private position = 0;
    private offset = 1;
    private address = 0;
    private first = 0;
    private header = 0;
    private hidden = 0;
    private stage = release;
    private level = 0;
    private delay = 0;
    private pointer = 0;
    private adsr = 0;
    source = 0;
    pitch = 0;
    output = 0;
    envx = 0;
    ended = false;

    constructor(readonly base: number) {}

    directory(ram: Uint8Array, regs: Uint8Array, page: number) {
        const ptr = (page * 256 + this.source * 4 + (this.delay ? 0 : 2)) & 65535;
        this.pointer = ram[ptr] | (ram[ptr + 1] << 8);
        this.adsr = regs[this.base + 5];
        this.pitch = regs[this.base + 2];
    }

    fetch(ram: Uint8Array) {
        this.header = ram[this.address];
        this.first = ram[(this.address + this.offset) & 65535];
    }

    private interpolate() {
        const i = (this.position >>> 4) & 255;
        const pos = (this.cursor + (this.position >>> 12)) % 12;
        const h = this.history;
        const sum = (h[pos] * gaussian[255 - i] >> 11) +
            (h[(pos + 1) % 12] * gaussian[511 - i] >> 11) +
            (h[(pos + 2) % 12] * gaussian[256 + i] >> 11);
        return clamp(signed(sum) + (h[(pos + 3) % 12] * gaussian[i] >> 11)) & ~1;
    }

    private envelope(regs: Uint8Array, counter: number) {
        if (this.stage === release) {
            this.level = Math.max(0, this.level - 8);
            return;
        }
        const adsr = !!(this.adsr & 128);
        const control = regs[this.base + (adsr ? 6 : 7)];
        let next = this.level, rate = control & 31;
        if (adsr) {
            if (this.stage === attack) {
                rate = (this.adsr & 15) * 2 + 1;
                next += rate === 31 ? 1024 : 32;
            } else {
                if (this.stage === decay) rate = 16 + ((this.adsr >>> 3) & 14);
                next -= 1 + ((next - 1) >> 8);
            }
        } else if (control < 128) {
            rate = 31;
            next = control * 16;
        } else {
            switch ((control >>> 5) & 3) {
                case 0: next -= 32; break;
                case 1: next -= 1 + ((next - 1) >> 8); break;
                case 2: next += 32; break;
                case 3: next += (this.hidden >>> 0) >= 0x600 ? 8 : 32; break;
            }
        }
        if (this.stage === decay && (next >> 8) === (control >>> 5)) this.stage = sustain;
        this.hidden = next;
        if ((next < 0 || next > 2047) && this.stage === attack) this.stage = decay;
        if (fires(counter, rate)) this.level = Math.max(0, Math.min(2047, next));
    }

    render(regs: Uint8Array, counter: number, noise: number | undefined, modulation: number, on: boolean, off: boolean) {
        this.pitch += ((modulation >> 5) * this.pitch) >> 10;
        if (this.delay) {
            if (this.delay === 5) {
                this.address = this.pointer;
                this.cursor = this.header = 0;
                this.offset = 1;
            }
            this.level = this.hidden = this.pitch = 0;
            // Prefill three groups of four samples during key-on.
            this.position = (--this.delay & 3) ? 0x4000 : 0;
        }
        const wave = noise ?? this.interpolate();
        this.output = (wave * this.level >> 11) & ~1;
        this.envx = this.level >> 4;
        if ((regs[0x6c] & 128) || (this.header & 3) === 1) {
            this.stage = release;
            this.level = 0;
        }
        if (off) this.stage = release;
        if (on) {
            this.delay = 5;
            this.stage = attack;
        }
        if (!this.delay) this.envelope(regs, counter);
    }

    decode(ram: Uint8Array) {
        this.ended = false;
        if (this.position >= 0x4000) {
            const data = (this.first << 8) | ram[(this.address + this.offset + 1) & 65535];
            for (let i = 0; i < 4; i++) {
                const sample = (data << (16 + 4 * i)) >> 28;
                const pos = this.cursor, h = this.history;
                h[pos] = brr(this.header, sample, h[(pos + 11) % 12], h[(pos + 10) % 12]);
                this.cursor = (pos + 1) % 12;
            }
            this.offset += 2;
            if (this.offset > 8) {
                this.offset = 1;
                this.ended = !!(this.header & 1);
                this.address = this.ended ? this.pointer : (this.address + 9) & 65535;
            }
        }
        this.position = Math.min(0x7fff, (this.position & 0x3fff) + this.pitch);
    }

    get starting() { return this.delay === 5; }
}

export type SampleSink = (left: number, right: number) => void;

// Phase numbers follow the Fullsnes DSP RAM timing table T1 ... T31, T0.
// A voice spans multiple phases, with voice zero split across the echo pass.
export class Dsp {
    private readonly r = new Uint8Array(128);
    private readonly volume = new Int8Array(this.r.buffer);
    private voices: Voice[] = [];
    private readonly mix = new Int32Array(2);
    private readonly send = new Int32Array(2);
    private readonly filtered = new Int32Array(2);
    private readonly history = new Int16Array(16);
    private readonly stereo = new Int16Array(2);
    private phase = 0;
    private counter = 0;
    private noise = 0x4000;
    private poll = true;
    private keyRequest = 0;
    private kon = 0;
    private koff = 0;
    private pmon = 0;
    private non = 0;
    private eon = 0;
    private dir = 0;
    private esa = 0;
    private offset = 0;
    private length = 0;
    private echoAddress = 0;
    private echoEnabled = false;
    private head = 0;
    private flags = 0;
    private envLatch = 0;
    private outLatch = 0;

    constructor(private readonly ram: Uint8Array, public sample?: SampleSink) { this.reset(); }

    reset() {
        this.r.fill(0);
        this.r[0x6c] = 0xe0;
        this.voices = Array.from({length:8}, (_, i) => new Voice(i * 16));
        this.phase = this.counter = this.keyRequest = this.kon = this.koff = 0;
        this.pmon = this.non = this.eon = this.dir = this.esa = this.flags = 0;
        this.head = this.offset = this.length = this.echoAddress = 0;
        this.envLatch = this.outLatch = 0;
        this.echoEnabled = false;
        this.poll = true;
        this.noise = 0x4000;
        for (const a of [this.history,this.mix,this.send,this.filtered,this.stereo]) a.fill(0);
    }

    read(index: number) { return this.r[index & 127]; }
    write(index: number, value: number) {
        // A write can replace the pending value before it reaches the
        // register array, even if a different voice is being processed.
        if ((index & 15) === 8) this.envLatch = value;
        if ((index & 15) === 9) this.outLatch = value;
        if (index === 0x4c) this.keyRequest = value;
        if (index === 0x7c) this.flags = value = 0;
        this.r[index] = value;
    }

    private render(n: number) {
        const bit = 1 << n;
        const modulation = this.pmon & bit ? this.voices[n - 1].output : 0;
        const noise = this.non & bit ? signed(this.noise << 1) : undefined;
        this.voices[n].render(this.r, this.counter, noise, modulation,
            this.poll && !!(this.kon & bit), this.poll && !!(this.koff & bit));
    }

    private mixVoice(n: number, side: number) {
        const v = this.voices[n], bit = 1 << n;
        if (!side) v.decode(this.ram);
        else {
            if (v.ended) this.flags |= bit;
            if (v.starting) this.flags &= ~bit;
        }
        const value = (v.output * this.volume[v.base + side]) >> 7;
        this.mix[side] = clamp(this.mix[side] + value);
        if (this.eon & bit) this.send[side] = clamp(this.send[side] + value);
    }

    private readEcho(side: number) {
        const addr = this.echoAddress + 2 * side;
        const data = this.ram[addr] | (this.ram[addr + 1] << 8);
        this.history[this.head + side] = signed(data) >> 1;
    }

    private filter(start: number, end: number) {
        for (let tap = start; tap <= end; tap++) {
            const index = (this.head + 2 * (tap + 1)) & 15;
            const coefficient = this.volume[tap * 16 + 15];
            for (let side = 0; side < 2; side++) {
                const product = (this.history[index + side] * coefficient) >> 6;
                if (tap === 7) this.filtered[side] = clamp(signed(this.filtered[side]) + signed(product)) & ~1;
                else this.filtered[side] += product;
            }
        }
    }

    private output(side: number) {
        const dry = signed((this.mix[side] * this.volume[0x0c + 16 * side]) >> 7);
        const wet = signed((this.filtered[side] * this.volume[0x2c + 16 * side]) >> 7);
        this.stereo[side] = clamp(dry + wet);
    }

    private writeEcho(side: number) {
        if (this.echoEnabled) {
            const addr = this.echoAddress + 2 * side;
            this.ram[addr] = this.send[side];
            this.ram[addr + 1] = this.send[side] >> 8;
        }
        this.send[side] = 0;
    }

    cycle() {
        const t = this.phase = (this.phase + 1) & 31;
        const v = this.voices, r = this.r;
        // Voice n mixes left at 3n and right at 3n+1. Its directory, pitch
        // and BRR reads are interleaved with the preceding voice's output.
        if (t <= 22) {
            const n = Math.floor(t / 3);
            if (t % 3 === 0) {
                this.mixVoice(n, 0);
                const source = v[(n + 2) & 7];
                source.source = r[source.base + 4];
            } else if (t % 3 === 1) {
                this.mixVoice(n, 1);
                v[(n + 1) & 7].directory(this.ram, r, this.dir);
            } else {
                const voice = v[n+1];
                voice.pitch |= (r[voice.base + 3] & 63) << 8;
                voice.fetch(this.ram);
                this.render(n+1);
            }
        }
        if (t >= 2 && t <= 23 && t % 3 === 2) this.outLatch = v[(t - 2) / 3].output >> 8;
        if (t >= 3 && t <= 24 && t % 3 === 0) {
            r[0x7c] = this.flags;
            this.envLatch = v[(t - 3) / 3].envx;
        }
        if (t >= 4 && t <= 25 && t % 3 === 1) r[v[(t - 4) / 3].base + 9] = this.outLatch;
        if (t >= 5 && t <= 26 && t % 3 === 2) r[v[(t - 5) / 3].base + 8] = this.envLatch;
        switch (t) {
            case 23:
                v[0].pitch |= (r[3] & 63) << 8;
                this.head = (this.head + 2) & 15;
                this.echoAddress = ((this.esa << 8) + this.offset) & 65535;
                this.filtered.fill(0);
                this.readEcho(0);
                this.filter(0,0);
                break;
            case 24:
                this.readEcho(1);
                this.filter(1,2);
                break;
            case 25:
                this.filter(3,5);
                break;
            case 26:
                v[0].fetch(this.ram);
                this.filter(6,7);
                break;
            case 27:
                this.output(0);
                for (let side = 0; side < 2; side++) {
                    const feedback = signed((this.filtered[side] * this.volume[13]) >> 7);
                    this.send[side] = clamp(this.send[side] + feedback) & ~1;
                }
                break;
            case 28:
                this.output(1);
                if (r[0x6c] & 64) this.stereo.fill(0);
                this.mix.fill(0);
                this.pmon = r[0x2d] & 254;
                break;
            case 29:
                this.non = r[0x3d];
                this.eon = r[0x4d];
                this.dir = r[0x5d];
                this.echoEnabled = !(r[0x6c] & 32);
                break;
            case 30:
                this.poll = !this.poll;
                if (this.poll) this.keyRequest &= ~this.kon;
                this.writeEcho(0);
                this.echoEnabled = !(r[0x6c] & 32);
                this.esa = r[0x6d];
                if (!this.offset) this.length = (r[0x7d] & 15) << 11;
                this.offset += 4;
                if (this.offset >= this.length) this.offset = 0;
                break;
            case 31:
                if (this.poll) {
                    this.kon = this.keyRequest;
                    this.koff = r[0x5c];
                }
                if (--this.counter < 0) this.counter = 30719;
                if (fires(this.counter, r[0x6c] & 31)) {
                    const feedback = (this.noise ^ (this.noise >>> 1)) & 1;
                    this.noise = (this.noise >>> 1) | (feedback << 14);
                }
                this.render(0);
                this.writeEcho(1);
                break;
            case 0: this.sample?.(this.stereo[0], this.stereo[1]); break;
        }
    }
}

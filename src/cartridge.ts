import { Cx4 } from "./cx4.js";
import { Sa1 } from "./sa1.js";
import { Gsu } from "./gsu.js";
import { Dsp1 } from "./dsp1.js";
import type { Timing } from "./timing.js";
import { hash } from "fast-sha256";

const headers = { LoROM: 0x7fc0, HiROM: 0xffc0, ExHiROM: 0x40ffc0 };
export type Mapping = keyof typeof headers;
export const maxImageBytes = 0x800000 + 512;

export interface Candidate {
    mapping: Mapping;
    prefix: number;
    offset: number;
    title: string;
    mapByte: number;
    speed: "SlowROM" | "FastROM" | "unknown";
    chipset: number;
    region: number;
    ramCode: number;
    vector: number;
    opcode: number;
    checksum: number;
    computed: number;
    score: number;
    reasons: string[];
    warnings: string[];
    rejection?: string;
}

export class CartridgeError extends Error {
    constructor(message: string, readonly candidates: Candidate[] = []) {
        super(message);
    }
}

// For an uneven image, the remaining chips mirror within the unused part
// of the next power of two. A 3 MiB image repeats its last MiB, not its first.
function mirror(offset: number, size: number): number {
    let base = 0;
    while (offset >= size) {
        const bit = 1 << (31 - Math.clz32(offset));
        offset -= bit;
        if (size > bit) {
            base += bit;
            size -= bit;
        }
    }
    return base + offset;
}

// Match the decoder's mirroring without allocating an expanded image.
export function mirroredChecksum(bytes: Uint8Array): number {
    function sum(start: number, length: number): number {
        const block = 1 << (31 - Math.clz32(length));
        let total = 0;
        for (let i = start; i < start + block; i++) total += bytes[i];
        const rest = length - block;
        if (rest) {
            const repeat = block / 2 ** Math.ceil(Math.log2(rest));
            total += repeat * sum(start + block, rest);
        }
        return total;
    }
    return bytes.length ? sum(0, bytes.length) & 0xffff : 0;
}

function expectedMap(mode: number): Mapping | undefined {
    switch (mode) {
        case 0x20: case 0x30: case 0x22: case 0x23: case 0x32: return "LoROM";
        case 0x21: case 0x31: case 0x3a: return "HiROM";
        case 0x25: case 0x35: return "ExHiROM";
        default: return undefined;
    }
}

function hex(value: number) { return "$" + value.toString(16).padStart(2, "0").toUpperCase(); }

function scoreHeader(rom: Uint8Array, prefix: number, mapping: Mapping, computed: number): Candidate {
    const offset = headers[mapping];
    const h = rom.subarray(offset, offset + 64);
    const word = (i: number) => h[i] | (h[i + 1] << 8);
    const mapByte = h[21], chipset = h[22], vector = word(60), checksum = word(30);
    const opcode = vector < 0x8000 ? -1 : rom[offset - 0xffc0 + vector];
    const title = String.fromCharCode(...h.subarray(0, 21)).replace(/[^ -~]/g, "?").trim();
    const reasons: string[] = [], warnings: string[] = [];
    let score = 0;
    function add(points: number, reason: string) {
        score += points;
        reasons.push((points > 0 ? "+" : "") + points + " " + reason);
    }

    const expected = expectedMap(mapByte);
    const speed = !expected ? "unknown" : (mapByte & 0x10) ? "FastROM" : "SlowROM";
    if (expected) add(mapping === expected ? 5 : -5, expected + " map byte");
    else warnings.push("Unusual map byte " + hex(mapByte));
    const sizeCode = Math.ceil(Math.log2(rom.length)) - 10;
    if (h[23] === sizeCode) add(2, "ROM size");
    else warnings.push("Declared ROM size differs from payload");
    if (chipset <= 2 || (chipset & 15) >= 3 && (chipset & 15) <= 6) add(1, "chipset");
    if (h.subarray(0, 21).every(c => (c >= 32 && c <= 126) || (c >= 161 && c <= 223))) add(1, "title");
    const pair = (word(28) ^ checksum) === 0xffff;
    if (pair) add(4, "checksum pair");
    else warnings.push("Invalid checksum pair");
    if (pair && computed === checksum) add(5, "mirrored checksum");
    else if (computed !== checksum) warnings.push("Payload checksum mismatch");

    const validVector = vector >= 0x8000 && vector !== 0xffff;
    if (validVector) add(3, "mapped reset vector");
    if ([0x18, 0x78, 0xfb, 0x9c, 0xc2, 0xe2, 0x4c, 0x5c, 0xa9, 0xa2].includes(opcode)) add(3, "common entry opcode");
    else if (opcode === 0 || opcode === 0xff) add(-3, "unlikely entry opcode");

    let rejection: string | undefined;
    if (!validVector) rejection = "Invalid reset vector";
    else if (expected && expected !== mapping) rejection = "Conflicting map byte, possibly interleaved";
    else if (!expected && !pair) rejection = "No reliable mapping or checksum pair";
    else if (h[23] >= 5 && h[23] <= 13 && h[23] > sizeCode) rejection = "Truncated cartridge";
    else if (score < 10) rejection = "Insufficient header evidence";
    return { mapping, prefix, offset, title, mapByte, speed, chipset, vector, opcode, region: h[25], ramCode: h[24],
        checksum, computed, score, reasons, warnings, rejection };
}

export function inspectCartridge(image: Uint8Array): Candidate[] {
    if (image.length < 0x8000 || image.length > maxImageBytes) {
        throw new CartridgeError("Expected a 32 KiB to 8 MiB cartridge, optionally with a 512-byte copier header.");
    }
    const candidates: Candidate[] = [];
    for (const prefix of [0, 512]) {
        const rom = image.subarray(prefix);
        if (rom.length % 0x8000) continue;
        const checksum = mirroredChecksum(rom);
        for (const mapping of Object.keys(headers) as Mapping[]) {
            if (headers[mapping] + 64 <= rom.length) candidates.push(scoreHeader(rom, prefix, mapping, checksum));
        }
    }
    if (!candidates.length) throw new CartridgeError("Incomplete cartridge bank or unrecognized copier format.");
    return candidates.sort((a, b) => b.score - a.score);
}

// Several different DSP programs use the same chipset byte. Decode the
// board before claiming an address range, independent of filename or title.
function expansion(h: Candidate, maker: number): string {
    if (h.chipset === 3) {
        if (h.mapByte === 0x30) return "DSP-4";
        if ([0x20,0x21,0x31].includes(h.mapByte)) return "DSP-1";
    }
    if (h.chipset === 5) {
        if (h.mapByte === 0x20) return "DSP-2";
        if (h.mapByte === 0x30 && maker === 0xb2) return "DSP-3";
        if ([0x21,0x30,0x31].includes(h.mapByte)) return "DSP-1";
    }
    return "DSP family";
}

function unsupported(h: Candidate, subtype: number, maker: number): string | undefined {
    if (h.mapping === "ExHiROM" && h.mapByte !== 0x25 && h.mapByte !== 0x35) return "ExHiROM variant";
    if (h.mapByte === 0x23) {
        if (h.mapping === "LoROM" && (h.chipset === 0x34 || h.chipset === 0x35)) return;
        return "SA-1 variant";
    }
    if (h.mapByte === 0x22 || h.mapByte === 0x32) return "S-DD1";
    if (h.mapByte === 0x3a) return "SPC7110";
    if (h.chipset <= 2) return;
    switch (h.chipset >> 4) {
        case 0: {
            const name = expansion(h, maker);
            return name === "DSP-1" ? undefined : name;
        }
        case 1:
            if (h.mapping === "LoROM" && h.mapByte === 0x20 && [0x13,0x14,0x15,0x1a].includes(h.chipset)) return;
            return "Super FX variant";
        case 2: return "OBC-1";
        case 3: return "SA-1 variant";
        case 4: return "S-DD1";
        case 5: return "S-RTC";
        case 15:
            if (subtype !== 0x10) break;
            if (h.mapping === "LoROM" && h.mapByte === 0x20 && h.chipset === 0xf3 && maker === 0x33) return;
            return "Cx4 variant";
    }
    return "Chipset " + hex(h.chipset);
}

export class Cartridge {
    readonly candidates: Candidate[];
    readonly header: Candidate;
    readonly identity: string;
    readonly romSize: number;
    readonly battery: boolean;
    dsp1?: Dsp1;
    readonly gsu?: Gsu;
    readonly sa1?: Sa1;
    readonly cx4?: Cx4;
    private readonly rom: Uint8Array;
    private readonly ram: Uint8Array;

    constructor(image: Uint8Array, mapping?: Mapping) {
        const candidates = this.candidates = inspectCartridge(image);
        const viable = candidates.filter(c => !c.rejection && (!mapping || mapping === c.mapping));
        const h = viable[0];
        if (!h) throw new CartridgeError(mapping ? "Invalid " + mapping + " header." :
            "Cannot identify cartridge. " + candidates[0].rejection + ".", candidates);
        if (viable[1] && h.score - viable[1].score < 3) {
            throw new CartridgeError("Ambiguous cartridge. Specify a mapping to inspect it.", candidates);
        }
        this.header = h;
        this.romSize = image.length - h.prefix;
        const board = unsupported(h, image[h.prefix + h.offset - 1], image[h.prefix + h.offset + 26]);
        if (board) throw new CartridgeError(board + " cartridges are not supported yet.", candidates);
        const sa1 = h.mapByte === 0x23;
        if (sa1 && (h.ramCode < 1 || h.ramCode > 8)) throw new CartridgeError("Unsupported SA-1 BW-RAM size.", candidates);
        if (!sa1 && h.mapping !== "ExHiROM" && this.romSize > 0x400000) {
            throw new CartridgeError("This mapping exceeds 4 MiB.", candidates);
        }
        const cx4 = h.chipset === 0xf3;
        if (cx4 && (this.romSize > 0x200000 || h.ramCode || image[h.prefix+h.offset-3])) {
            throw new CartridgeError("Unsupported Cx4 memory layout.", candidates);
        }
        const fx = (h.chipset >> 4) === 1;
        let size = h.ramCode;
        if (fx) {
            // Super FX uses expansion RAM ($FFBD), not the normal SRAM
            // field. Early boards without an extended header have 32 KiB.
            const title = h.prefix + h.offset;
            size = image[title+26] === 0x33 ? image[title-3] : 5;
            if (this.romSize > 0x200000 || size < 5 || size > 7 || h.ramCode) {
                throw new CartridgeError("Unsupported Super FX memory layout.", candidates);
            }
        }
        const maxRamCode = h.mapping === "LoROM" ? 9 : 8;
        if (h.chipset && size > maxRamCode) throw new CartridgeError("Unsupported cartridge RAM size.", candidates);
        this.battery = [2,5,0x15,0x1a,0x35].includes(h.chipset);
        this.ram = new Uint8Array(h.chipset && size ? 1024 << size : 0);
        // Copy even Node Buffers, whose slice() would retain the caller's storage.
        this.rom = new Uint8Array(image.subarray(h.prefix));
        const read = (offset: number) => this.rom[mirror(offset,this.romSize)];
        if (cx4) this.cx4 = new Cx4(read);
        if (fx) this.gsu = new Gsu(read, this.ram);
        if (sa1) this.sa1 = new Sa1(read, this.ram);
        this.identity = Array.from(hash(this.rom), b => b.toString(16).padStart(2, "0")).join("");
    }

    get chip() {
        if (this.cx4) return "Cx4";
        if (this.sa1) return "SA-1";
        if (this.gsu) return "Super FX";
        return this.dsp1 ? "DSP-1" : "";
    }

    connect(clock: Timing) {
        clock.accelerator = this.gsu ?? this.sa1 ?? this.cx4;
        if (this.cx4) this.cx4.pal = clock.pal;
        if (this.sa1) this.sa1.pal = clock.pal;
        if (this.header.chipset === 3 || this.header.chipset === 5) this.dsp1 = new Dsp1(clock);
    }

    // Zero is unmapped, one selects DR, two selects SR. Bit 7 mirrors the bank.
    private dspPort(bank: number, addr: number) {
        if (this.header.mapping === "HiROM") {
            if ((bank & 0x60) || (addr & 0xe000) !== 0x6000) return 0;
            return addr < 0x7000 ? 1 : 2;
        }
        if (this.romSize > 0x100000) {
            if ((bank & 0x70) !== 0x60 || addr >= 0x8000) return 0;
        } else if ((bank & 0x70) !== 0x30 || addr < 0x8000) return 0;
        return addr & 0x4000 ? 2 : 1;
    }

    get ramSize() { return this.ram.length; }
    copyImage() { return this.rom.slice(); }
    copyRam() { return this.ram.slice(); }
    restoreRam(bytes: Uint8Array) {
        if (bytes.length !== this.ram.length) throw new Error("Incorrect cartridge RAM size");
        this.ram.set(bytes);
    }

    private ramOffset(bank: number, addr: number): number {
        if (!this.ram.length) return -1;
        if (this.header.mapping === "LoROM") {
            if ((bank & 0x70) === 0x70 && addr < 0x8000) return ((bank << 15) | addr) & (this.ram.length - 1);
        } else if (addr >= 0x6000 && addr < 0x8000) {
            // SHVC-LJ3M exposes SRAM in $80–BF. Ordinary HiROM uses $20–3F and $A0–BF.
            const selected = this.header.mapping === "ExHiROM" ? (bank & 0xc0) === 0x80 : (bank & 0x60) === 0x20;
            if (selected) return ((bank << 13) | (addr & 0x1fff)) & (this.ram.length - 1);
        }
        return -1;
    }

    // The system bus has already claimed WRAM and I/O before consulting the board.
    read(bank: number, addr: number, peek = false): number | undefined {
        if (this.cx4) return this.cx4.read(bank << 16 | addr);
        if (this.sa1) return this.sa1.hostRead(bank << 16 | addr,peek);
        if (this.gsu) return this.gsu.read(bank,addr);
        if (this.dsp1) {
            const port = this.dspPort(bank,addr);
            if (port) return port === 1 ? this.dsp1.read(peek) : this.dsp1.status();
        }
        const ram = this.ramOffset(bank, addr);
        if (ram >= 0) return this.ram[ram];
        if (addr < 0x8000 && !(bank & 0x40)) return;
        const mapping = this.header.mapping;
        let offset = mapping === "LoROM"
            ? ((bank & 0x7f) << 15) | (addr & 0x7fff)
            : ((bank & 0x3f) << 16) | addr;
        // Mode 25 routes inverted CPU A23 to ROM A22. Bank $00 resets
        // from the second chip, which mirrors independently of the first.
        if (mapping === "ExHiROM" && bank < 0x80) offset |= 0x400000;
        return this.rom[mirror(offset, this.romSize)];
    }

    write(bank: number, addr: number, value: number) {
        if (this.cx4) return this.cx4.write(bank << 16 | addr,value);
        if (this.sa1) return this.sa1.hostWrite(bank << 16 | addr,value);
        if (this.gsu) return this.gsu.write(bank,addr,value);
        if (this.dsp1 && this.dspPort(bank,addr) === 1) return this.dsp1.write(value);
        const ram = this.ramOffset(bank, addr);
        if (ram >= 0) this.ram[ram] = value;
    }
}

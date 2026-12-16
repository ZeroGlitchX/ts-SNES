// Synthetic program shared by the trace command and offline tests.
export const program = Uint8Array.of(
    0x78, 0x18, 0xfb,             // SEI, CLC, XCE
    0xc2, 0x30,                   // REP #$30
    0xa9, 0x34, 0x12,             // LDA #$1234
    0x8f, 0x00, 0x00, 0x7e,       // STA.l $7e0000
    0xe2, 0x20,                   // SEP #$20
    0xa9, 0x5a,                   // LDA #$5a
    0x8f, 0x02, 0x00, 0x7e,       // STA.l $7e0002
    0x80, 0xfe                    // BRA self
);

export function header(bytes, mapping, { chipset = 0, ramCode = 0, vector = 0x8000 } = {}) {
    const offset = { LoROM: 0x7fc0, HiROM: 0xffc0, ExHiROM: 0x40ffc0 }[mapping];
    const h = new DataView(bytes.buffer, bytes.byteOffset + offset, 64);
    bytes.set(Buffer.from("TS-SNES RESET PROBE".padEnd(21)), offset);
    h.setUint8(21, { LoROM: 0x20, HiROM: 0x21, ExHiROM: 0x35 }[mapping]);
    h.setUint8(22, chipset);
    h.setUint8(23, Math.ceil(Math.log2(bytes.length)) - 10);
    h.setUint8(24, ramCode);
    h.setUint8(25, 1);
    h.setUint16(28, 0xffff, true);
    h.setUint16(30, 0, true);
    h.setUint16(60, vector, true);
    return h;
}

export function probe(mapping = "LoROM", { prefix = false, code = program, size = 65536, ...options } = {}) {
    const start = prefix ? 512 : 0;
    const image = Buffer.alloc(size + start, 0xea);
    if (prefix) image.fill(0x42, 0, start);
    const rom = image.subarray(start);
    const h = header(rom, mapping, options);
    const entry = h.byteOffset - rom.byteOffset - 0xffc0 + h.getUint16(60, true);
    rom.set(code, entry);
    // Fixture images use one power-of-two region or two chips of unequal size.
    const block = 2 ** Math.floor(Math.log2(size));
    const copies = size === block ? 0 : block / (size - block);
    let sum = 0;
    for (let i = 0; i < size; i++) sum += rom[i] * (i < block ? 1 : copies);
    h.setUint16(28, sum ^ 0xffff, true);
    h.setUint16(30, sum, true);
    return image;
}

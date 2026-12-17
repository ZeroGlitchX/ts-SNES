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

export function header(bytes, mapping, { chipset = 0, ramCode = 0, vector = 0x8000, region = 1, mapByte, maker, expansion, subtype, irq } = {}) {
    const offset = { LoROM: 0x7fc0, HiROM: 0xffc0, ExHiROM: 0x40ffc0 }[mapping];
    const h = new DataView(bytes.buffer, bytes.byteOffset + offset, 64);
    bytes.set(Buffer.from("TS-SNES RESET PROBE".padEnd(21)), offset);
    h.setUint8(21, mapByte ?? { LoROM: 0x20, HiROM: 0x21, ExHiROM: 0x35 }[mapping]);
    h.setUint8(22, chipset);
    h.setUint8(23, Math.ceil(Math.log2(bytes.length)) - 10);
    h.setUint8(24, ramCode);
    h.setUint8(25, region);
    if (maker !== undefined) h.setUint8(26, maker);
    if (expansion !== undefined) bytes[offset-3] = expansion;
    if (subtype !== undefined) bytes[offset-1] = subtype;
    if (irq !== undefined) h.setUint16(62, irq, true);
    h.setUint16(28, 0xffff, true);
    h.setUint16(30, 0, true);
    h.setUint16(60, vector, true);
    return h;
}

export function probe(mapping = "LoROM", {
    prefix = false, code = program, size = mapping === "ExHiROM" ? 0x600000 : 65536, blocks = [], ...options
} = {}) {
    const start = prefix ? 512 : 0;
    const image = Buffer.alloc(size + start, 0xea);
    if (prefix) image.fill(0x42, 0, start);
    const rom = image.subarray(start);
    const h = header(rom, mapping, options);
    const entry = h.byteOffset - rom.byteOffset - 0xffc0 + h.getUint16(60, true);
    rom.set(code, entry);
    for (const [offset, data] of blocks) rom.set(data,offset);
    // Fixture images use one power-of-two region or two chips of unequal size.
    const block = 2 ** Math.floor(Math.log2(size));
    const copies = size === block ? 0 : block / (size - block);
    let sum = 0;
    for (let i = 0; i < size; i++) sum += rom[i] * (i < block ? 1 : copies);
    h.setUint16(28, sum ^ 0xffff, true);
    h.setUint16(30, sum, true);
    return image;
}

// Mode 25 starts on the second ROM, calls the first, then adds the same
// byte through two mirrors of the second. Send the SRAM result to CGRAM.
export function exHiRomProbe(prefix = false) {
    return probe("ExHiROM", {prefix,chipset:2,ramCode:3,region:0,code:[
        0x78,0xa9,0x80,0x8d,0x00,0x21,       // SEI, force blank
        0x22,0x00,0x80,0xc0,                 // JSL $C0:8000
        0x18,0x6f,0x10,0x00,0x40,            // CLC, ADC.l $40:0010
        0x6f,0x10,0x00,0x60,                 // ADC.l $60:0010
        0x8f,0x00,0x60,0x80,0xaf,0x00,0x60,0xbf,
        0x9c,0x21,0x21,0x8d,0x22,0x21,0x9c,0x22,0x21,
        0xa9,15,0x8d,0x00,0x21,0x80,0xfe
    ],blocks:[
        [0x8000,[0xaf,0xff,0xff,0xff,0x6b]], // LDA.l $FF:FFFF, RTL
        [0x3fffff,[3]], [0x400010,[9]]
    ]});
}

// Native-mode integration probe. DMA repeats the first ROM byte 38,400 times
// to WMDATA, covering the first NMI edge and the entire automatic pad poll.
export function interruptProbe() {
    const code = [
        0x18,0xfb,                        // CLC, XCE
        0xa9,0x81,0x8d,0x00,0x42,         // NMI and automatic controllers
        0xa9,0x08,0x8d,0x00,0x43,         // fixed A-bus address
        0xa9,0x80,0x8d,0x01,0x43,         // B-bus port $2180
        0xa9,0x80,0x8d,0x03,0x43,
        0x9c,0x02,0x43,0x9c,0x04,0x43,    // source $00:8000
        0xa9,0x00,0x8d,0x05,0x43,
        0xa9,0x96,0x8d,0x06,0x43,         // $9600 bytes
        0xa9,0x01,0x8d,0x0b,0x42,         // start channel 0
        0xea,0xdb                        // NOP, STP after RTI
    ];
    const image = probe("LoROM",{code});
    image.writeUInt16LE(0x8100,0x7fea);
    image.set([
        0xad,0x10,0x42,                   // acknowledge NMI
        0xc2,0x20,                        // 16-bit accumulator
        0xad,0x18,0x42,0x8f,0x00,0x00,0x7f,
        0xad,0x1a,0x42,0x8f,0x02,0x00,0x7f,
        0x40                              // RTI
    ],0x100);
    return image;
}

// Count boots in battery RAM and display the low five bits as red intensity.
export function batteryProbe(prefix = false) {
    return probe("LoROM", {prefix, chipset:2, ramCode:1, code:[
        0x78,                       // SEI
        0xa9,0x80,0x8d,0x00,0x21,   // force blank
        0xaf,0x00,0x00,0x70,0x1a,   // LDA.l $700000, INC
        0x8f,0x00,0x00,0x70,        // STA.l $700000
        0x9c,0x21,0x21,             // CGADD
        0x8d,0x22,0x21,0x9c,0x22,0x21,
        0xa9,15,0x8d,0x00,0x21,
        0x80,0xfe
    ]});
}

// Poll the cartridge DSP-1 and send the product of two Q15 halves to CGRAM.
export function dsp1Probe(mapping = "HiROM") {
    const hi = mapping === "HiROM";
    const dr = hi ? [0,0x60,0] : [0,0x80,0x30];
    const sr = hi ? [0,0x70,0] : [0,0xc0,0x30];
    const wait = [0xaf,...sr,0x10,0xfa]; // LDA.l SR, BPL wait
    const send = byte => [0xa9,byte,0x8f,...dr];
    const half = [...wait,...send(0),...send(0x40)];
    return probe(mapping, {chipset:hi ? 5 : 3, ramCode:hi ? 1 : 0, code:[
        0x78,0xa9,0x80,0x8d,0x00,0x21,       // SEI, force blank
        ...wait,...send(0),...half,...half,
        ...wait,0xaf,...dr,0xaf,...dr,0x4a,  // high byte of $2000 >> 1
        0x9c,0x21,0x21,0x8d,0x22,0x21,0x9c,0x22,0x21,
        0xa9,15,0x8d,0x00,0x21,0x80,0xfe
    ]});
}

// Run a GSU routine from game pak RAM while the 65C816 stays in ROM.
// The IRQ handler acknowledges STOP and displays the recovered pixel in red.
export function gsuProbe() {
    const code = [0x78];
    const write = (addr,v) => code.push(0xa9,v,0x8d,addr & 255,addr >> 8);
    write(0x2100,128);
    [0xa0,3,0x4e,0x4c,0xe1,0x3d,0x4c,0,1].forEach((v,i) => write(0x6400+i,v));
    write(0x3034,0x70);
    write(0x303a,8);
    write(0x301e,0);
    code.push(0x58); // CLI
    write(0x301f,4);
    code.push(0xcb,0x80,0xfe); // WAI, BRA self
    while (code.length < 256) code.push(0xea);
    code.push(
        0xad,0x31,0x30,0x85,0,       // acknowledge, save status
        0x9c,0x21,0x21,              // CGADD
        0xad,0x00,0x30,0x8d,0x22,0x21,0x9c,0x22,0x21,
        0xa9,15,0x8d,0,0x21,0x40    // show, RTI
    );
    return probe("LoROM",{chipset:0x13,irq:0x8100,code});
}

// The host uploads a program, releases the SA-1 and waits. The SA-1
// multiplies 3 by 7, stores the result in BW-RAM and interrupts the host.
export function sa1Probe(prefix = false) {
    const code = [0x78];
    const set = (address,value) => code.push(0xa9,value,0x8d,address & 255,address >> 8);
    set(0x2100,128);
    set(0x2229,1);
    const routine = [
        0xa9,128,0x8d,0x27,0x22,     // enable BW-RAM writes
        0xa9,3,0x8d,0x51,0x22,0x9c,0x52,0x22,
        0xa9,7,0x8d,0x53,0x22,0x9c,0x54,0x22,
        0xea,0xad,0x06,0x23,0x8f,0,0,0x40,
        0xa9,0x85,0x8d,9,0x22,0xdb
    ];
    routine.forEach((v,i) => set(0x3000+i,v));
    set(0x2203,0);
    set(0x2204,0);
    set(0x2201,128);
    code.push(0x58);                // CLI
    set(0x2200,0);
    code.push(0xcb,0x80,0xfe);      // WAI, BRA self
    while (code.length < 256) code.push(0xea);
    code.push(0xad,0,0x23,0x85,0); // save SFR before acknowledging
    set(0x2202,128);
    code.push(0x9c,0x21,0x21,0xaf,0,0,0x40,0x8d,0x22,0x21,0x9c,0x22,0x21);
    set(0x2100,15);
    code.push(0x40);
    return probe("LoROM",{prefix,mapByte:0x23,chipset:0x35,ramCode:5,irq:0x8100,code});
}

// The Cx4 fetches a page from $00:9000. Run the host poll from WRAM
// while the cartridge bus is unavailable, then display 3 * 7 as red.
export function cx4Probe(words = [0x6403,0x9c07,0x6002,0xe060,0xfc00], options = {}) {
    const poll = [
        0x9c,0x4f,0x7f,                       // start at PC 0
        0xad,0x5e,0x7f,0x29,0x40,0xd0,0xf9,   // wait for bit 6 to clear
        0xad,0x80,0x7f,                       // read R0
        0x9c,0x21,0x21,0x8d,0x22,0x21,0x9c,0x22,0x21,
        0xa9,15,0x8d,0x00,0x21,0x80,0xfe
    ];
    const code = Buffer.alloc(0x1000 + words.length*2);
    code.set([
        0x78,0xa9,0x80,0x8d,0x00,0x21,        // SEI, force blank
        0xa9,1,0x8d,0x51,0x7f,                // mask the Cx4 IRQ
        0xa9,0x90,0x8d,0x4a,0x7f,
        0xa2,poll.length-1,                   // copy to $0000
        0xbd,0x40,0x80,0x95,0,0xca,0x10,0xf8,
        0x4c,0,0
    ]);
    code.set(poll,0x40);
    words.forEach((op,i) => code.writeUInt16LE(op,0x1000+2*i));
    return probe("LoROM",{chipset:0xf3,maker:0x33,expansion:0,subtype:0x10,code,...options});
}

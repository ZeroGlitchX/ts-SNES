import { probe } from "./probe.mjs";

// An original Mode 1 cartridge. The blue backdrop shows through the window,
// HDMA adds red below line 48, and two squares overlap the striped layer.
export function scene() {
    const code = [0x78];
    const store = (address, byte) => code.push(0xa9, byte & 255, 0x8d, address & 255, address >> 8);
    const port = (id, ...bytes) => bytes.forEach(b => store(0x2100 + id, b));
    function color(index, word) {
        port(0x21, index);
        port(0x22, word, word >> 8);
    }
    function tile(address, bits) {
        port(0x16, address);
        port(0x17, address >> 8);
        for (let y = 0; y < 8; y++) {
            port(0x18, bits);
            port(0x19, 0);
        }
    }
    port(0, 128);
    color(0, 0x7c00);
    color(1, 0x03e0);
    color(129, 31);
    color(145, 0x7fff);
    port(0x15, 128);
    tile(0x1000, 0xf0);
    tile(0x2000, 255);
    port(1, 1);
    port(2, 0);
    port(3, 0);
    port(4, 40, 64, 0, 0x20, 44, 64, 0, 0x32);
    for (let i = 2; i < 128; i++) port(4, 0, 240, 0, 0);
    port(5, 1);
    port(11, 1);
    port(0x23, 2);
    port(0x26, 24);
    port(0x27, 39);
    port(0x2c, 17);
    port(0x2e, 1);
    port(0x31, 32);
    for (const [i, b] of [0, 0x32, 0, 0xa0, 0].entries()) store(0x4300 + i, b);
    store(0, 3);
    const loop = code.length;
    code.push(0x2c,0x12,0x42,0x10,0xfb); // wait for VBlank
    store(0x420c, 1);
    port(0, 15);
    code.push(0xa5,0,0x8d,0x0d,0x21,0x9c,0x0d,0x21,0xe6,0);
    code.push(0x2c,0x12,0x42,0x30,0xfb); // wait for line 0
    code.push(0x80,loop - code.length - 2);
    code.length = 0x2000;
    code.push(48, 0x20, 1, 0x3f, 0);
    return probe("LoROM", {code});
}

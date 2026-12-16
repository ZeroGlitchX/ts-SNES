import { probe } from "./probe.mjs";
import { Snes } from "../dist/snes.js";

// Original looping BRR waveform with a different pitch and pan per voice.
// Configure the same memory/register image in a second DSP to compare PCM.
export function loopImage({voices = 1, echo = false, modulation = 0, noise = 0, adsr = false} = {}) {
    const ram = new Uint8Array(65536), regs = new Uint8Array(128);
    ram.set([0,0x20,0,0x20],0x1000);
    ram.set([0xa0,0x01,0x35,0x67,0x64,0x21,0xfe,0xdb,0xa9,
        0x83,0x9b,0xdf,0x13,0x56,0x43,0x20,0xec,0xa8],0x2000);
    for (let n = 0; n < 8; n++) {
        const pitch = 0xc31 + n * 0x313;
        regs.set([88-8*n,34+n*8,pitch,pitch>>8,0,adsr ? 0x9e : 0,0x79,0x60],n*16);
    }
    regs[0x0c] = 0x65;
    regs[0x1c] = 0x7f;
    regs[0x4c] = voices;
    regs[0x5d] = 0x10;
    regs[0x6c] = (echo ? 0 : 32) | 0x1d;
    regs[0x2d] = modulation;
    regs[0x3d] = noise;
    if (echo) {
        regs[0x6d] = 0x80;
        regs[0x7d] = 1;
        regs[0x4d] = 255;
        regs[0x2c] = 100;
        regs[0x3c] = 0xb2;
        regs[0x0d] = 0x40;
        [8,-12,14,8,22,13,16,59].forEach((n,i)=>regs[i*16+15]=n);
    }
    return {ram,regs};
}

// Emit a 65C816 sender that waits for the SPC700 to acknowledge each token.
function sender() {
    const code = [];
    const write = (port,value) => code.push(0xa9,value,0x8d,0x40+port,0x21);
    const wait = (port,value) => code.push(0xad,0x40+port,0x21,0xc9,value,0xd0,0xf9);
    const token = n => { write(0,n); wait(0,n); };
    const command = (page,transfer,kick) => {
        write(2,0); write(3,page); write(1,transfer); token(kick);
    };
    const block = bytes => bytes.forEach((value,i) => { write(1,value); token(i & 255); });
    wait(0,0xaa);
    wait(1,0xbb);
    return {code, write, wait, command, block};
}

// Upload looping BRR data, its directory and an SPC700 player for browser tests.
export function toneProbe(region = 1) {
    const {ram,regs} = loopImage();
    const {code,command,block} = sender();
    command(0x10,1,0xcc);
    block(ram.subarray(0x1000,0x1004));
    command(0x20,1,6);
    block(ram.subarray(0x2000,0x2012));
    const player = [];
    for (const r of [0,1,2,3,4,5,6,7,0x0c,0x1c,0x5d,0x6c,0x4c]) {
        player.push(0x8f,r,0xf2,0x8f,regs[r],0xf3);
    }
    player.push(0x2f,0xfe);
    command(2,1,20);
    block(player);
    command(2,0,player.length+2);
    code.push(0x80,0xfe);
    return probe("LoROM",{code,region});
}

// Upload two blocks across a page boundary and transform two different bytes.
export function upload(ipl) {
    const {code,write,wait,command,block} = sender();
    command(2,1,0xcc);
    block([0x5f,0,4]); // JMP $0400
    command(3,1,5);
    block([...new Uint8Array(256),0xe4,0xf6,0x48,0x5a,0xc4,0xf7,0x2f,0xf8]);
    command(2,0,11);
    for (const [port,input] of [[0,0x11],[1,0x83]]) {
        write(2,input);
        wait(3,input^0x5a);
        code.push(0x85,port); // STA dp
    }
    code.push(0xdb);
    const machine = new Snes(probe("LoROM",{code}),{ipl});
    machine.runUntil(m => m.cpu.stopped,100000);
    return machine;
}

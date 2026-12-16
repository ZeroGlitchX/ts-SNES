import assert from "node:assert/strict";
import { Snes } from "../dist/snes.js";
import { Trace } from "../dist/bus.js";
import { probe } from "../tests/probe.mjs";

const hex = (value, width = 2) => "$" + value.toString(16).toUpperCase().padStart(width, "0");
let reference;
for (const mapping of ["LoROM", "HiROM"]) {
    let identity;
    for (const prefix of [false, true]) {
        const trace = new Trace();
        const snes = new Snes(probe(mapping, {prefix}), {trace});
        const { cpu, bus, cartridge } = snes;
        const count = snes.runUntil(m => m.cpu.address === 0x8014, 16);
        assert.equal(count, 9);
        snes.step(); // Stop after the single taken branch.
        const bytes = [0,1,2].map(i => bus.peek(0x7e0000 + i));
        assert.deepEqual(bytes, [0x34,0x12,0x5a]);
        assert.deepEqual(bytes, [0,1,2].map(i => bus.peek(i)));
        assert.deepEqual([cpu.address, cpu.a, cpu.emulation, cpu.p & 0x30], [0x8014, 0x125a, false, 0x20]);
        assert.equal(bus.ticks, 252);
        assert.equal(trace.dropped, 0);
        if (identity) assert.equal(cartridge.identity, identity);
        identity = cartridge.identity;
        if (reference) assert.deepEqual(trace.events, reference);
        else reference = trace.events;
        console.log(mapping, prefix ? "+512" : " raw", identity.slice(0,16), count+1, "instructions,",
            bus.ticks, "master ticks, WRAM", bytes.map(n => hex(n)).join(" "));
    }
}
console.log("\nAll four traces match. Instruction rows summarize the preceding cycles.");
for (const e of reference) {
    const time = String(e.tick).padStart(3) + " +" + String(e.clocks).padStart(2);
    const detail = e.kind === "instruction" ? hex(e.address, 6) + " " + hex(e.opcode) + " → " + hex(e.next, 6)
        : e.kind === "idle" ? "" : hex(e.address, 6) + " " + hex(e.value);
    console.log(time, e.kind.padEnd(11), detail);
}

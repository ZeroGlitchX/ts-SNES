import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Snes } from "../dist/snes.js";
import { upload } from "../tests/sound-probe.mjs";

const args = process.argv.slice(2);
const path = args.find(a => a.startsWith("--ipl="))?.slice(6);
const ipl = path ? readFileSync(path) : undefined;
const {bus} = upload(ipl);
const reply = [bus.peek(0),bus.peek(1)];
assert.deepEqual(reply,[0x4b,0xd9]);
console.log(ipl ? "Local IPL" : "Standalone bootstrap", "· two blocks uploaded in",
    bus.ticks, "master ticks including both replies,", bus.smp.cycles, "SPC cycles");
console.log("SPC program returned", reply.map(v=>"$"+v.toString(16).toUpperCase()).join(" and "));

// A bounded headless run measures activity. Silence can be intentional.
for (const file of args.filter(a=>!a.startsWith("--ipl="))) {
    let frames = 0, peak = 0, nonzero = 0, first;
    const machine = new Snes(readFileSync(file), {ipl, sample(l,r) {
        frames++;
        if (l || r) {
            first ??= machine.bus.clock.fields;
            peak = Math.max(peak,Math.abs(l),Math.abs(r));
            nonzero++;
        }
    }});
    machine.runUntil(m=>m.bus.clock.fields >= 180 || m.cpu.stopped, 12000000);
    const {cartridge,cpu} = machine;
    console.log(cartridge.header.title, cartridge.identity.slice(0,16),
        {fields: machine.bus.clock.fields, stopped: cpu.stopped, frames, nonzero, peak, first});
}

// Optional, external SingleStepTests/65816 v1 corpus. No downloads or ROMs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Cpu } from "../dist/cpu.js";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: npm run vectors -- /path/to/65816/v1");
const ram = new Uint8Array(1 << 24);
let expected = [], mismatch, count = 0, failures = 0, transfers = 0;
const bus = {
    ticks: 0, irqSample: false, nmiSample: false,
    check(type, addr, data) {
        const e = expected[this.ticks++];
        if (!e || mismatch) return;
        // VDA/VPA/VPB all inactive means no memory access, even with RWB low.
        const kind = e[2].startsWith("---") ? "-" : e[2][3];
        if (kind !== type || (type !== "-" && (e[0] !== addr || e[1] !== data))) {
            mismatch = "cycle " + this.ticks + " expected " + e + " got " + [addr, data, type];
        }
    },
    read(addr) {
        addr &= 0xffffff;
        this.check("r", addr, ram[addr]);
        return ram[addr];
    },
    write(addr, data) {
        addr &= 0xffffff;
        this.check("w", addr, data);
        ram[addr] = data;
    },
    idle() { this.check("-"); }
};
const cpu = new Cpu(bus);
const registers = ["a", "x", "y", "pc", "s", "p", "d"];
function run({initial, final, cycles}, op) {
    for (const key of registers) cpu[key] = initial[key];
    cpu.emulation = !!initial.e;
    if (cpu.emulation) cpu.s = 256 | (cpu.s & 255);
    cpu.pb = initial.pbr;
    cpu.db = initial.dbr;
    cpu.waiting = cpu.stopped = false;
    for (const [addr, data] of initial.ram) ram[addr] = data;
    expected = cycles;
    bus.ticks = 0;
    mismatch = undefined;
    const steps = op === 0x44 || op === 0x54 ? initial.a + 1 : 1;
    for (let i = 0; i < steps; i++) cpu.step();
    transfers += bus.ticks;
    if (mismatch) return mismatch;
    // WAI and STP end with a no-clock sentinel.
    const length = cycles.length - Number(cycles.at(-1)[0] === null);
    if (bus.ticks !== length) return "expected " + length + " cycles, got " + bus.ticks;
    if (cpu.stopped !== (op === 0xdb) || cpu.waiting !== (op === 0xcb)) return "halt state";
    for (const key of registers) {
        if (cpu[key] !== final[key]) return key + " expected " + final[key] + " got " + cpu[key];
    }
    if (cpu.pb !== final.pbr || cpu.db !== final.dbr || +cpu.emulation !== final.e) return "bank or E";
    for (const [addr, data] of final.ram) if (ram[addr] !== data) return "RAM at " + addr;
}
for (let op = 0; op < 256; op++) for (const mode of ["e", "n"]) {
    const name = op.toString(16).padStart(2, "0") + "." + mode + ".json";
    const tests = JSON.parse(readFileSync(join(directory, name), "utf8"));
    if (!tests.length) throw new Error("Empty test file " + name);
    let failed = 0;
    for (const test of tests) {
        const reason = run(test, op);
        count++;
        if (reason && !failed++) console.error(test.name, reason);
    }
    if (failed) console.error(name, failed, "failures");
    failures += failed;
}
console.log(count, "cases,", transfers, "CPU cycles,", failures, "failures");
if (failures) process.exitCode = 1;

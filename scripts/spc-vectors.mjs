import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Spc700 } from "../dist/spc700.js";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: npm run vectors:spc -- /path/to/spc700/v1");
const ram = new Uint8Array(65536);
const keys = ["pc", "a", "x", "y", "sp", "psw"];
let access;
const bus = {
    read(addr) { access = [addr,ram[addr],"read"]; return ram[addr]; },
    write(addr,value) { access = [addr,value,"write"]; ram[addr] = value; }
};
function run({initial,final,cycles}) {
    const cpu = new Spc700(bus);
    for (const key of keys) cpu[key] = initial[key];
    for (const [addr,value] of initial.ram) ram[addr] = value;
    for (let i = 0; i < cycles.length; i++) {
        const [addr,value,kind] = cycles[i];
        access = [null,null,"wait"];
        cpu.cycle();
        // The corpus uses null for discarded read data and records three
        // read/wait pairs on a halted CPU.
        if (access[0] !== addr || access[2] !== kind || (value !== null && access[1] !== value)) {
            return "cycle " + (i+1) + " expected " + cycles[i] + " got " + access;
        }
        if (!cpu.halted && cpu.boundary !== (i === cycles.length-1)) return "boundary at cycle " + (i+1);
    }
    for (const key of keys) if (cpu[key] !== final[key]) return key+" expected "+final[key]+" got "+cpu[key];
    for (const [addr,value] of final.ram) if (ram[addr] !== value) return "RAM at "+addr;
}

let count = 0, clocks = 0, failures = 0;
for (let op = 0; op < 256; op++) {
    const file = op.toString(16).padStart(2,"0")+".json";
    const tests = JSON.parse(readFileSync(join(directory,file),"utf8"));
    if (!tests.length) throw new Error("Missing cases in "+file);
    let failed = 0;
    for (const test of tests) {
        const error = run(test);
        if (error && !failed++) console.error(test.name,error);
        count++;
        clocks += test.cycles.length;
    }
    failures += failed;
}
console.log(count,"cases,",clocks,"SPC cycles,",failures,"failures");
if (failures) process.exitCode = 1;

import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Snes } from "../dist/snes.js";
import { CartridgeError, maxImageBytes } from "../dist/cartridge.js";

const flags = process.argv.slice(2);
const path = flags.find(arg => !arg.startsWith("--")) ?? "roms";
const mapping = flags.find(arg => arg.startsWith("--map="))?.slice(6);
const verbose = flags.includes("--verbose");
const directory = (await stat(path)).isDirectory();
const files = directory ? (await readdir(path, {withFileTypes:true}))
    .filter(file => file.isFile() && /\.(sfc|smc)$/i.test(file.name))
    .map(file => join(path, file.name)).sort() : [path];
const counts = new Map();
const ids = new Set();
let resets = 0, warnings = 0;
for (const file of files) {
    let result, candidates;
    try {
        if ((await stat(file)).size > maxImageBytes) throw new CartridgeError("Oversize image");
        const snes = new Snes(await readFile(file), {mapping});
        const {header, identity} = snes.cartridge;
        candidates = snes.cartridge.candidates;
        if (snes.cpu.address !== header.vector || snes.bus.peek(snes.cpu.address) !== header.opcode) {
            throw new Error("Bank mapping disagrees with the header in " + basename(file));
        }
        resets++;
        ids.add(identity);
        if (header.warnings.length) warnings++;
        result = header.mapping + (snes.cartridge.chip ? " + " + snes.cartridge.chip : "");
        if (verbose || !directory) console.log(basename(file), result, "reset at $" + header.vector.toString(16), identity);
    } catch (error) {
        if (!(error instanceof CartridgeError)) throw error;
        result = error.message;
        candidates = error.candidates;
        if (verbose || !directory) console.log(basename(file), result);
        if (!directory) process.exitCode = 1;
    }
    if (verbose || !directory) console.dir(candidates, {depth: 3});
    counts.set(result, (counts.get(result) ?? 0) + 1);
}
console.log(files.length, "files,", resets, "vector reads verified,", ids.size, "distinct payloads,", warnings,
    "images with warnings. No instructions executed.");
for (const [name, count] of counts) console.log(count, name);

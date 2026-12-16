import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright-core";
import { Snes } from "../dist/snes.js";
import { bits } from "../dist/gamepads.js";
import { scene } from "../tests/scene.mjs";

// Use the same code in both engines. Hash logical values in fixed order,
// independent of typed-array byte order, page scaling and the audio device.
function replay(Machine, bytes, pads, start) {
    const seed = 0x811c9dc5;
    function add(hash, value) { return Math.imul(hash ^ value, 0x01000193) >>> 0; }
    function array(hash, values, offset, end) {
        for (let i = offset; i < end; i++) hash = add(hash, values[i]);
        return hash;
    }
    const seen = new Set();
    function state(hash, value) {
        if (typeof value === "number") return add(add(hash, value), Math.floor(value / 4294967296));
        if (typeof value === "boolean") return add(hash, +value);
        if (!value || typeof value !== "object" || seen.has(value)) return hash;
        seen.add(value);
        if (ArrayBuffer.isView(value)) return array(hash, value, 0, value.length);
        for (const key of Object.keys(value).sort()) {
            // Skip the immutable cartridge payload and both picture buffers.
            if (key !== "rom" && key !== "frame" && key !== "drawing") hash = state(hash, value[key]);
        }
        return hash;
    }
    let audio = seed, pairs = 0, audible = 0;
    const machine = new Machine(bytes, {sample(left, right) {
        audio = add(add(audio, left), right);
        pairs++;
        if (left || right) audible++;
    }});
    const records = [];
    for (let i = 0; i < pads.length; i++) {
        machine.setPad(1, pads[i][0]);
        machine.setPad(2, pads[i][1]);
        audio = seed;
        pairs = audible = 0;
        const {pixels, widths, height} = machine.runField();
        if (i < start) continue;
        let frame = add(seed, height);
        for (let y = 0; y < height; y++) {
            frame = array(add(frame, widths[y]), pixels, y*512, y*512+widths[y]);
        }
        seen.clear();
        records.push({tick: machine.bus.ticks, frame, audio, pairs, audible, state: state(seed, machine)});
    }
    return records;
}

const file = process.argv[2];
const bytes = file ? await readFile(file) : scene();
// Optional local cartridge runs use explicit input sequences. The core
// never selects a board or controller sequence by file name.
const profile = process.argv[3] ?? "world";
const sequences = {
    world: {start:2100, keys:[
        [340,8,bits.b], [440,8,bits.b], [540,8,bits.b], [1660,65,bits.left],
        [1770,10,bits.b], [1980,380,bits.right], [2040,32,bits.b], [2170,35,bits.b],
        [2340,350,bits.right], [2410,32,bits.b], [2530,32,bits.b]
    ]},
    pilotwings: {start:1550, keys:[
        ...[380,570,760,940,1110,1290,1460].map(field => [field,5,bits.start]),
        [1720,80,bits.right], [2090,70,bits.left]
    ]},
    kart: {start:2100, keys:[
        ...[360,540,670,790,1000,1130,1300,1500,1700].map(field => [field,5,bits.start]),
        [460,5,bits.up], [1820,1100,bits.b], [2520,45,bits.right]
    ]}
};
if (!Object.hasOwn(sequences, profile)) throw new Error("Expected world, pilotwings or kart");
const start = file ? sequences[profile].start : 0;
const pads = Array.from({length: start+600}, () => [0,0]);
for (const [field, length, mask] of sequences[profile].keys) {
    for (let i = field; i < Math.min(field+length, pads.length); i++) pads[i][0] |= mask;
}
const expected = replay(Snes, bytes, pads, start);
const bundle = await build({entryPoints:["dist/snes.js"], bundle:true, format:"iife", globalName:"core",
    target:"es2022", minify:true, write:false});
const browser = await chromium.launch({channel:"chrome"});
try {
    const page = await browser.newPage();
    await page.context().setOffline(true);
    await page.addScriptTag({content:bundle.outputFiles[0].text + "\nwindow.replay = " + replay.toString()});
    const actual = await page.evaluate(({base64, pads, start}) => {
        const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        return window.replay(window.core.Snes, bytes, pads, start);
    }, {base64:bytes.toString("base64"), pads, start});
    assert.equal(actual.length, 600);
    for (const [i, record] of expected.entries()) {
        assert.deepEqual(actual[i], record, "Diverged at field " + (start+i) + ", master tick " + record.tick);
    }
    console.log("Node", process.version, "and Chrome", browser.version(), "matched fields", start, "through", start+599);
    console.log("Nonzero stereo pairs", expected.reduce((n, row) => n+row.audible, 0), "last field", expected.at(-1));
} finally {
    await browser.close();
}

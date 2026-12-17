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
const presses = (mask, ...times) => times.map(field => [field,6,mask]);
const fxMenu = presses(bits.start,400,550,720,900,1060);
// Skip the intros, then run right, shoot and jump through the opening stage.
function megaMan(start, ...menu) {
    const keys = presses(bits.start,360,550,750,980,...menu);
    for (let i = 1101; i < start+600; i++) {
        if (menu.some(t => i >= t && i < t+6)) continue;
        keys.push([i,1,bits.right | (i%42 < 6 ? bits.y : 0) | (i%80 < 18 ? bits.b : 0)]);
    }
    return {start,keys};
}
const sequences = {
    // English translation, accept the default name and enter the opening battle.
    phantasia: {start:2740, keys:[
        ...presses(bits.start,250,430,610,790,970,1150,1330,1510,1690,1870),
        ...Array.from({length:17},(_,i) => [1960+85*i,6,bits.a])
    ]},
    x2: megaMan(2230,1190,1420,1650),
    x3: megaMan(3300,1450,2100,2700,3200),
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
    ]},
    starfox: {start:1500, keys:[
        ...fxMenu, [1220,6,bits.start], [1550,50,bits.left], [1660,90,bits.right],
        [1820,40,bits.up], [1970,33,bits.down]
    ]},
    stunt: {start:2500, keys:[
        ...fxMenu, ...presses(bits.b,1180,1240,1300), ...presses(bits.start,1420,1620,1850,2090),
        [2220,1300,bits.b], [3020,24,bits.left]
    ]},
    // New file, name entry, then turn into the doorway at Bowser's Keep.
    rpg: {start:5650, keys:[
        ...[430,560,690,820,950,1080,1210].map(t => [t,7,bits.start]),
        ...[1000,1090,1180,1270].map(t => [t,7,bits.a]),
        [1350,8,bits.right], [1410,8,bits.down], [1460,8,bits.a], [1600,7,bits.start],
        ...Array.from({length:8},(_,i) => [1680+100*i,8,bits.a]),
        ...Array.from({length:46},(_,i) => [3200+55*i,7,bits.a]),
        [5240,260,bits.up|bits.right|bits.y], [5500,14,bits.up|bits.y],
        [5514,156,bits.up|bits.right|bits.y], [5670,4,bits.y], [5700,260,bits.up|bits.right],
        ...Array.from({length:8},(_,i) => [5850+51*i,7,bits.a])
    ]},
    yoshi: {start:4500, keys:[
        ...fxMenu, ...presses(bits.start,1250,1460),
        ...Array.from({length:36},(_,i) => [[1920+i*89,6,bits.a],[1960+i*89,6,bits.b]]).flat(),
        [4610,1700,bits.right]
    ]}
};
if (!Object.hasOwn(sequences, profile)) throw new Error("Expected one of " + Object.keys(sequences).join(", "));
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

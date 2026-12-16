import { test } from "node:test";
import assert from "node:assert/strict";
import { bits, controls, preset, assignPorts, bind, readInputs, maskFor, restore, ButtonTest } from "../dist/gamepads.js";

function pad(id, mapping = "standard") {
    return { id, mapping, buttons: Array.from({length: 17}, () => ({pressed: false})), axes: Array(8).fill(0) };
}
for (const id of ["Xbox Wireless Controller", "8BitDo Pro 2"]) {
    test(id + " uses physical SNES positions on standard mapping", () => {
        const {map} = preset(pad(id));
        const order = ["b","a","y","x","l","r","select","start","up","down","left","right"];
        [0,1,2,3,4,5,8,9,12,13,14,15].forEach((button, i) =>
            assert.equal(maskFor(map, ["B"+button]), bits[order[i]]));
    });
}
test("label preset follows Xbox lettering without changing shoulders", () => {
    const {map} = preset(pad("Xbox"), "labels");
    assert.equal(maskFor(map, ["B0", "B3", "B4"]), bits.a | bits.y | bits.l);
});
test("raw directions, dead zone and simultaneous inputs", () => {
    const p = pad("8BitDo", "");
    p.buttons[0].pressed = p.buttons[2].pressed = p.buttons[5].pressed = true;
    p.axes[0] = .35;
    p.axes[6] = -1;
    p.axes[7] = 1;
    assert.equal(maskFor(preset(p).map, readInputs(p)), bits.b | bits.y | bits.r | bits.left | bits.down);
    p.axes[6] = p.axes[7] = 0;
    assert.equal(maskFor(preset(p).map, readInputs(p)), bits.b | bits.y | bits.r);
});
test("pinned pads reserve their own port and never double up", () => {
    assert.deepEqual(assignPorts(["one", "two"], ["", "one"], ["one", "two"]), ["two", "one"]);
    assert.deepEqual(assignPorts(["one"], ["two", ""], ["two", "one"]), ["", "one"]);
    assert.deepEqual(assignPorts(["two", "one"], ["two", ""], ["", "one"]), ["two", "one"]);
});
test("manual remapping exchanges occupied inputs and rejects broken profiles", () => {
    const p = pad("Xbox");
    const {map} = preset(p);
    bind(map, "a", "B0");
    assert.equal(maskFor(map, ["B1"]), bits.b);
    assert.equal(restore(p, {layout:"custom", map}).layout, "custom");
    map.right = ["A12+"];
    assert.deepEqual(restore(p, {layout:"custom", map}), preset(p));
});
test("guided test waits for release and prevents duplicate assignments", () => {
    const t = new ButtonTest(["A2-"]);
    for (const inputs of [["B3"], [], ["A2-", "B3"], ["B3"], [], ["B3"]]) t.sample(inputs);
    assert.deepEqual(t.results, ["B3"]);
    assert.match(t.warning, /Up/);
    t.sample([]);
    t.sample(["B1","B2"]);
    assert.match(t.warning, /one control/);
    t.results = controls.map((_,i) => "B"+i);
    const mapping = t.mapping(preset(pad("USB")).map);
    assert.equal(maskFor(mapping, ["B1"]), bits.down);
    assert.equal(maskFor(mapping, t.results), 0xfff0);
});

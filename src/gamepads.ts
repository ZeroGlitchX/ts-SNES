// Standard controller bits in JOY1/JOY2, high bit first.
export const bits = {
    b: 0x8000, y: 0x4000, select: 0x2000, start: 0x1000,
    up: 0x0800, down: 0x0400, left: 0x0200, right: 0x0100,
    a: 0x0080, x: 0x0040, l: 0x0020, r: 0x0010
};
export type Control = keyof typeof bits;
export const controls: Control[] = ["up", "down", "left", "right", "y", "x", "b", "a", "l", "r", "select", "start"];
export const labels = {
    up: "Up", down: "Down", left: "Left", right: "Right", a: "A", b: "B",
    x: "X", y: "Y", select: "Select", start: "Start", l: "L", r: "R"
};
export type Bindings = Record<Control, string[]>;
export interface Profile { layout: "position" | "labels" | "custom"; map: Bindings }
export interface Pad {
    id: string;
    mapping: string;
    buttons: ReadonlyArray<{ pressed: boolean }>;
    axes: readonly number[];
}

export function profileId(pad: Pad) {
    return [pad.id, pad.mapping, pad.buttons.length, pad.axes.length].join("|");
}

export function readInputs(pad: Pad): string[] {
    const inputs: string[] = [];
    pad.buttons.forEach((button, i) => { if (button.pressed) inputs.push("B" + i); });
    pad.axes.forEach((value, i) => {
        if (Math.abs(value) > 0.5 && Math.abs(value) <= 1) inputs.push("A" + i + (value < 0 ? "-" : "+"));
    });
    return inputs;
}

function available(pad: Pad, code: string) {
    if (/^B\d+$/.test(code)) return +code.slice(1) < pad.buttons.length;
    return /^A\d+[+-]$/.test(code) && +code.slice(1, -1) < pad.axes.length;
}

export function preset(pad: Pad, layout: "position" | "labels" = "position"): Profile {
    // Standard browser numbering follows physical positions, regardless of the printed legends.
    const face = layout === "position" ? ["B1", "B0", "B3", "B2"] : ["B0", "B1", "B2", "B3"];
    function direction(button: number, axis: number, sign: string) {
        const codes = ["B" + button, "A" + axis + sign];
        if (pad.mapping !== "standard" && pad.axes.length >= 8) codes.push("A" + (axis + 6) + sign);
        return codes;
    }
    const map: Bindings = {
        up: direction(12, 1, "-"), down: direction(13, 1, "+"),
        left: direction(14, 0, "-"), right: direction(15, 0, "+"),
        a: [face[0]], b: [face[1]], x: [face[2]], y: [face[3]],
        l: ["B4"], r: ["B5"], select: ["B8"], start: ["B9"]
    };
    for (const key of controls) map[key] = map[key].filter(code => available(pad, code));
    return { layout, map };
}

export function restore(pad: Pad, value?: Profile): Profile {
    if (value?.layout === "custom" && controls.every(key => Array.isArray(value.map?.[key]) &&
        value.map[key].every(code => typeof code === "string" && available(pad, code)))) return value;
    return preset(pad, value?.layout === "labels" ? "labels" : "position");
}

export function bind(map: Bindings, key: Control, code: string) {
    const other = controls.find(k => map[k].includes(code));
    if (other === key) return;
    if (other) map[other] = map[key];
    map[key] = [code];
}

export function maskFor(map: Bindings, inputs: string[]) {
    let mask = 0;
    for (const key of controls) {
        if (map[key].some(code => inputs.includes(code))) mask |= bits[key];
    }
    return mask;
}

// Reserve pinned pads before automatic assignments, including after reconnect.
export function assignPorts(ids: string[], desired: string[], previous: string[]): string[] {
    const free = new Set(ids);
    const ports = desired.map(id => id && free.delete(id) ? id : "");
    for (const i of [0, 1]) {
        if (!desired[i] && free.delete(previous[i])) ports[i] = previous[i];
    }
    for (const i of [0, 1]) {
        if (desired[i] || ports[i]) continue;
        ports[i] = free.values().next().value ?? "";
        free.delete(ports[i]);
    }
    return ports;
}

export class ButtonTest {
    results: string[] = [];
    waiting = true;
    warning = "";
    private readonly rest: string[];

    constructor(inputs: string[]) {
        // Unpressed analog triggers on some raw devices report minus one.
        this.rest = inputs.filter(code => /^A[2-5]-$/.test(code));
    }
    get current() { return controls[this.results.length]; }

    sample(inputs: string[]) {
        const active = inputs.filter(code => !this.rest.includes(code));
        if (!active.length) { this.waiting = false; return; }
        if (this.waiting || !this.current) return;
        this.waiting = true;
        const prior = this.results.indexOf(active[0]);
        if (active.length > 1) this.warning = "Press one control at a time.";
        else if (prior >= 0) this.warning = "Already assigned to " + labels[controls[prior]] + ".";
        else {
            this.warning = "";
            this.results.push(active[0]);
        }
    }

    mapping(original: Bindings): Bindings {
        const map = { ...original };
        // Keep a secondary directional input unless it has been reassigned.
        controls.forEach((key, i) => {
            const code = this.results[i];
            map[key] = code && !original[key].includes(code) ? [code] :
                original[key].filter(c => c === code || !this.results.includes(c));
        });
        return map;
    }
}

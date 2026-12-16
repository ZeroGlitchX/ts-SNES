import { bits, type Control } from "./gamepads.js";
import { setupGamepads } from "./padSetup.js";

const keys: Record<string, Control> = {
    ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down",
    Enter: "start", ShiftLeft: "select", ShiftRight: "select",
    KeyS: "x", KeyA: "y", KeyZ: "b", KeyX: "a", KeyQ: "l", KeyW: "r"
};

export function setupInput(output: (port: 1 | 2, mask: number) => void) {
    const buttons = document.querySelectorAll<HTMLButtonElement>("[data-pad]");
    const caps = document.querySelectorAll<HTMLElement>(".keyboard kbd");
    const dpad = document.querySelector<HTMLElement>(".dpad")!;
    const board = document.querySelector<HTMLElement>(".deck")!;
    const sources = new Map<string | number, number>();
    let shown = 0;
    function update(source: string | number, value: number) {
        if (value) sources.set(source, value);
        else sources.delete(source);
        let mask = 0;
        for (const m of sources.values()) mask |= m;
        if (mask === shown) return;
        shown = mask;
        output(1, mask);
        for (const node of [...buttons, ...caps]) {
            const control = (node.dataset.pad ?? node.dataset.key) as Control;
            node.classList.toggle("held", !!(mask & bits[control]));
        }
    }

    // A pointer belongs to its starting control until lift or cancellation.
    function direction(event: PointerEvent) {
        const rect = dpad.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width - .5;
        const y = (event.clientY - rect.top) / rect.height - .5;
        if (Math.hypot(x, y) < .1 || Math.max(Math.abs(x), Math.abs(y)) > .72) return 0;
        let mask = 0;
        if (Math.abs(x) > Math.abs(y) * .42) mask |= x < 0 ? bits.left : bits.right;
        if (Math.abs(y) > Math.abs(x) * .42) mask |= y < 0 ? bits.up : bits.down;
        return mask;
    }

    board.onpointerdown = event => {
        if (event.button !== 0) return;
        const target = (event.target as Element).closest<HTMLElement>(".dpad, [data-pad]");
        if (!target) return;
        event.preventDefault();
        const control = target.closest(".dpad") ? dpad : target;
        control.setPointerCapture(event.pointerId);
        update(event.pointerId, control === dpad ? direction(event) : bits[control.dataset.pad as Control]);
    };
    dpad.onpointermove = event => {
        if (dpad.hasPointerCapture(event.pointerId)) update(event.pointerId, direction(event));
    };
    board.onpointerup = board.onpointercancel = board.onlostpointercapture =
        event => update(event.pointerId, 0);
    board.oncontextmenu = event => event.preventDefault();

    window.addEventListener("keydown", event => {
        if (event.altKey || event.ctrlKey || event.metaKey || document.querySelector("dialog[open]")) return;
        const node = event.target as HTMLElement;
        const ownKey = node.dataset.pad && (event.code === "Space" || event.code === "Enter");
        const name = ownKey ? node.dataset.pad as Control : keys[event.code];
        if (!name || (node.matches("input, select") && event.code.startsWith("Arrow"))) return;
        if (event.code === "Enter" && !ownKey && node.matches("button:focus-visible")) return;
        if (event.code !== "ShiftLeft" && event.code !== "ShiftRight") event.preventDefault();
        if (!event.repeat) update(event.code, bits[name]);
    });
    window.addEventListener("keyup", event => update(event.code, 0));
    function release() {
        sources.clear();
        output(2, 0);
        update("pad", 0);
    }
    window.addEventListener("blur", release);
    document.addEventListener("visibilitychange", release);
    for (const dialog of document.querySelectorAll("dialog")) dialog.addEventListener("beforetoggle", release);
    setupGamepads((one, two) => {
        update("pad", one);
        output(2, two);
    });
}

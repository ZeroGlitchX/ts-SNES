import { element, load, save } from "./dom.js";
import { assignPorts, bind, ButtonTest, controls, labels, maskFor, preset, profileId, readInputs, restore,
    type Control, type Profile } from "./gamepads.js";

interface Settings {
    desired: string[];
    profiles: Record<string, Profile>;
}

interface Device {
    id: string;
    pad: Gamepad;
    inputs: string[];
    profile: Profile;
}

function settings(): Settings {
    try {
        const data = JSON.parse(load("gamepads"));
        if (Array.isArray(data.desired) && data.desired.length === 2 &&
            data.desired.every((id: unknown) => typeof id === "string") &&
            data.profiles && typeof data.profiles === "object" && !Array.isArray(data.profiles)) return data;
    } catch { /* No settings yet or invalid JSON. */ }
    return { desired: ["", ""], profiles: {} };
}

function text(node: Node, value: string) {
    if (node.textContent !== value) node.textContent = value;
}

export function setupGamepads(output: (one: number, two: number) => void) {
    const dialog = element<HTMLDialogElement>("pad-dialog");
    const port = element<HTMLSelectElement>("pad-player");
    const select = element<HTMLSelectElement>("pad-select");
    const layout = element<HTMLSelectElement>("pad-layout");
    const startTest = element<HTMLButtonElement>("pad-test");
    const reset = element<HTMLButtonElement>("pad-defaults");
    const grid = element("bindings");
    const results = element("test-results");
    const help = element("pad-help");
    const status = element("gamepad");
    const buttons = new Map<Control, HTMLButtonElement>();
    const blocked = new Set<string>();
    let current = settings();
    let draft: Settings;
    let ports: string[] = [];
    let priorPorts: string[] = [];
    let active: Device | undefined;
    let capture: Control | undefined;
    let test: ButtonTest | undefined;
    let frame = 0;
    let optionsKey = "";
    let warning = "";

    function showTest(next?: ButtonTest) {
        test = next;
        capture = undefined;
        text(element("pad-heading"), test ? "Button test" : "Gamepad setup");
        element("pad-options").hidden = element("pad-actions").hidden = !!test;
        element("button-test").hidden = !test;
        if (test) {
            results.replaceChildren(...controls.map(name => {
                const cell = document.createElement("div");
                cell.append(labels[name], document.createElement("small"));
                return cell;
            }));
            element("test-cancel").focus();
        } else if (dialog.open) startTest.focus();
    }

    function displayTest(trial: ButtonTest, inputs: string[]) {
        trial.sample(inputs);
        const step = trial.results.length;
        controls.forEach((_, i) => {
            const cell = results.children[i];
            if (i === step) cell.setAttribute("aria-current", "step");
            else cell.removeAttribute("aria-current");
            text(cell.lastChild!, i < step ? trial.results[i] || "Skip" : i === step ? "Press" : "—");
        });
        element<HTMLButtonElement>("test-back").disabled = !step;
        element("test-skip").hidden = !trial.current;
        element("test-apply").hidden = !!trial.current || trial.waiting;
        if (trial.waiting) text(help, "Release the controls to continue.");
        else if (trial.current) text(help, (trial.warning || (step + 1) + " of 12") + " · Press " + labels[trial.current] + ".");
        else text(help, "Review the results. Skipped controls keep any unused assignments.");
    }

    function monitor(devices: Device[], selected: Device | undefined, message: string) {
        const player = Number(port.value);
        const pinned = draft.desired[player];
        const key = JSON.stringify([player, pinned, ...devices.map(d => [d.id, d.pad.index])]);
        if (key !== optionsKey) {
            optionsKey = key;
            select.replaceChildren(new Option("Automatic · first available", ""));
            for (const { pad, id } of devices) {
                select.add(new Option((pad.index + 1) + " · " + pad.id.split(" (")[0] + " · " + (pad.mapping || "raw"), id));
            }
            if (pinned && !devices.some(d => d.id === pinned)) select.add(new Option("Selected pad disconnected", pinned));
            select.value = pinned;
        }
        const last = active;
        active = selected;
        if (last?.id !== active?.id || last?.pad.index !== active?.pad.index) {
            capture = undefined;
            if (test) {
                showTest();
                warning = "Controller changed. The test ended without saving.";
            }
        }
        const inputs = active?.inputs ?? [];
        text(element("pad-name"), active?.pad.id || "No controller detected");
        text(element("pad-signal"), inputs.length ? inputs.map(c => (c[0] === "B" ? "Button " : "Axis ") +
            c.slice(1)).join(" + ") : active ? "Waiting for input" : "No input");
        startTest.disabled = reset.disabled = layout.disabled = !active;
        grid.hidden = !active || !!test;
        if (!active) {
            text(help, message || warning || "Connect a pad and press a button. Choose a controller to pin it to this port.");
            return;
        }
        if (test) return displayTest(test, inputs);
        const profile = active.profile;
        if (capture) {
            const pressed = inputs.filter(c => !last?.inputs.includes(c));
            if (pressed.length === 1) {
                bind(profile.map, capture, pressed[0]);
                profile.layout = "custom";
                capture = undefined;
            }
        }
        if (layout.value !== profile.layout) layout.value = profile.layout;
        text(help, capture ? "Press an input for " + labels[capture] + ". Choose the same slot to cancel." :
            warning || "Select a slot to remap it. Apply saves both players’ settings on this device.");
        for (const [name, button] of buttons) {
            const codes = profile.map[name];
            button.classList.toggle("held", codes.some(code => inputs.includes(code)));
            const listening = String(name === capture);
            if (button.getAttribute("aria-pressed") !== listening) button.setAttribute("aria-pressed", listening);
            text(button.lastChild!, name === capture ? "Press…" : codes.join(" / ") || "Assign");
        }
    }

    // Browsers may give two identical pads the same ID. Retain their slots while connected.
    const connected = new Map<number, string>();
    function update() {
        cancelAnimationFrame(frame);
        let pads: Gamepad[] = [], message = "";
        try {
            if (!navigator.getGamepads) message = "Gamepads need a supported browser on localhost, HTTPS or a local file.";
            else pads = Array.from(navigator.getGamepads()).filter((p): p is Gamepad => !!p?.connected);
        } catch { message = "The browser has blocked gamepad access."; }

        for (const index of connected.keys()) {
            if (!pads.some(p => p.index === index)) {
                blocked.delete(connected.get(index)!);
                connected.delete(index);
            }
        }
        const config = dialog.open ? draft : current;
        const devices = pads.map(pad => {
            const prefix = profileId(pad) + "|";
            let id = connected.get(pad.index);
            if (!id?.startsWith(prefix)) {
                let slot = 1;
                while ([...connected.values()].includes(prefix + slot)) slot++;
                id = prefix + slot;
                connected.set(pad.index, id);
                config.profiles[id] = restore(pad, config.profiles[id]);
            }
            const profile = config.profiles[id] ??= preset(pad);
            return { pad, id, inputs: readInputs(pad), profile };
        });
        ports = assignPorts(devices.map(d => d.id), config.desired, ports);
        text(status, ports.map((id, i) => id ? "P" + (i + 1) : "").filter(Boolean).join(" + ")
            || (message ? "Unavailable" : "Not connected"));
        if (dialog.open) monitor(devices, devices.find(d => d.id === ports[Number(port.value)]), message);
        const paused = document.hidden || !document.hasFocus() || dialog.open || element<HTMLDialogElement>("help").open;
        let one = 0, two = 0;
        for (const device of devices) {
            const held = maskFor(device.profile.map, device.inputs);
            if (!held) blocked.delete(device.id);
            else if (paused) blocked.add(device.id);
            if (paused || blocked.has(device.id)) continue;
            if (device.id === ports[0]) one = held;
            if (device.id === ports[1]) two = held;
        }
        output(one, two);
        if ((pads.length || dialog.open) && document.hasFocus() && !document.hidden) frame = requestAnimationFrame(update);
    }

    for (const name of controls) {
        const button = document.createElement("button");
        button.dataset.bind = name;
        button.append(labels[name], document.createElement("small"));
        button.onclick = () => { capture = capture === name ? undefined : name; update(); };
        buttons.set(name, button);
        grid.append(button);
    }
    element("pad-setup").onclick = () => {
        draft = structuredClone(current);
        priorPorts = ports;
        warning = "";
        optionsKey = "";
        dialog.showModal();
        update();
    };
    port.onchange = () => { capture = undefined; warning = ""; update(); };
    select.onchange = () => {
        const i = Number(port.value);
        if (select.value && draft.desired[1 - i] === select.value) draft.desired[1 - i] = draft.desired[i];
        draft.desired[i] = select.value;
        warning = "";
        update();
    };
    function useDefault(labels: boolean) {
        if (!active) return;
        draft.profiles[active.id] = preset(active.pad, labels ? "labels" : "position");
        capture = undefined;
        warning = "";
        update();
    }
    layout.onchange = () => useDefault(layout.value === "labels");
    reset.onclick = () => useDefault(false);
    startTest.onclick = () => {
        if (!active) return;
        showTest(new ButtonTest(active.inputs));
        update();
    };
    element("test-back").onclick = () => {
        if (!test) return;
        test.results.pop();
        test.warning = "";
        test.waiting = true;
        update();
    };
    element("test-skip").onclick = () => {
        if (!test?.current) return;
        test.results.push("");
        test.warning = "";
        test.waiting = true;
        update();
    };
    element("test-cancel").onclick = () => { showTest(); update(); };
    element("test-apply").onclick = () => {
        if (!test || !active) return;
        draft.profiles[active.id] = { layout: "custom", map: test.mapping(active.profile.map) };
        showTest();
        update();
    };
    element("pad-cancel").onclick = () => dialog.close();
    element("pad-apply").onclick = () => {
        current = draft;
        priorPorts = ports;
        save("gamepads", JSON.stringify(current));
        dialog.close();
    };
    dialog.onclose = () => {
        if (dialog.open) return;
        showTest();
        active = undefined;
        ports = priorPorts;
        // Only inputs sampled while the dialog was open wait for release.
        update();
    };
    window.addEventListener("blur", () => {
        if (test) showTest();
        capture = undefined;
        cancelAnimationFrame(frame);
        output(0, 0);
    });
    for (const type of ["focus", "gamepadconnected", "gamepaddisconnected"]) window.addEventListener(type, update);
    document.addEventListener("visibilitychange", update);
    update();
}

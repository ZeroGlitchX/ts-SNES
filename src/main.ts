import { setupProgress } from "./progress.js";
import { GameSaves } from "./storage.js";
import { Playback } from "./playback.js";
import { AudioOutput, chime } from "./audio.js";
import { CartridgeError, maxImageBytes } from "./cartridge.js";
import { Session } from "./snes.js";
import { element, load, save } from "./dom.js";
import { setupInput } from "./input.js";

const screen = document.querySelector(".screen")!;
const canvas = document.querySelector("canvas")!;
const art = element<HTMLImageElement>("art");
const standby = canvas.getAttribute("aria-label")!;
function drawStandby() {
    if (document.body.dataset.state === "selected") return;
    canvas.width = 256;
    canvas.height = 224;
    canvas.setAttribute("aria-label", standby);
    canvas.getContext("2d")!.drawImage(art, 0, 0);
}
if (art.complete && art.naturalWidth) drawStandby();
else art.addEventListener("load", drawStandby, { once: true });

const theme = element("theme-toggle");
function setTheme(dark: boolean) {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')!.setAttribute("content", dark ? "#202128" : "#e7e8eb");
    theme.setAttribute("aria-pressed", String(dark));
    theme.title = dark ? "Switch to light mode" : "Switch to dark mode";
}
setTheme(load("theme") === "dark");
theme.onclick = () => {
    setTheme(document.documentElement.dataset.theme !== "dark");
    save("theme", document.documentElement.dataset.theme!);
};

const modes = document.querySelectorAll<HTMLButtonElement>("[data-mode]");
function setMode(mode: string) {
    screen.setAttribute("data-display", mode);
    for (const button of modes) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
}
for (const button of modes) {
    const mode = button.dataset.mode!;
    if (load("display") === mode) setMode(mode);
    button.onclick = () => { setMode(mode); save("display", mode); };
}

const error = element("error");
const volume = element<HTMLInputElement>("volume");
const mute = element("mute");
const soundTest = element<HTMLButtonElement>("sound-test");
function testLabel(playing: boolean) {
    soundTest.textContent = playing ? "Stop" : "Test";
    soundTest.title = playing ? "Stop sound test" : "Test sound";
    soundTest.setAttribute("aria-label", soundTest.title);
}
const audio = new AudioOutput(message => {
    testLabel(false);
    if (message) {
        error.textContent = message;
        error.hidden = false;
    }
});
window.addEventListener("pointerdown", () => audio.unlock());
window.addEventListener("keydown", () => audio.unlock());
soundTest.onclick = () => {
    if (audio.active) return audio.stop();
    testLabel(true);
    void audio.play(chime());
};
let muted = load("mute") === "true";
volume.value = load("volume") || "50";
function audioControls() {
    audio.gain = muted ? 0 : Number(volume.value) / 100;
    const level = volume.value + "%";
    volume.style.setProperty("--level", level);
    element("volume-level").textContent = level;
    mute.setAttribute("aria-pressed", String(muted));
    mute.title = muted ? "Unmute" : "Mute";
}
volume.oninput = () => {
    muted = false;
    save("mute", "false");
    save("volume", volume.value);
    audioControls();
};
mute.onclick = () => {
    muted = !muted;
    save("mute", String(muted));
    audioControls();
};
audioControls();

// Keep the current machine running until a replacement passes cartridge checks.
const session = new Session();
const padMasks = new Uint16Array(2);
const fileInput = element<HTMLInputElement>("rom-file");
const eject = element("eject");
const advisory = element("advisory");
const metadata = element("metadata");
const title = element("info-title");

const pause = element<HTMLButtonElement>("pause-btn");
const reset = element<HTMLButtonElement>("reset-btn");
const playback = new Playback(canvas, audio);
Object.defineProperty(window, "snesStats", {value: () => playback.stats(session.machine)});
let paused = false;
let hidden = document.hidden;
const progress = setupProgress(session, syncPlayback);

function syncPlayback(loaded = false) {
    const machine = session.machine;
    playback.stop();
    if (loaded) playback.clearStats();
    pause.disabled = reset.disabled = !machine;
    soundTest.disabled = !!machine;
    element("open-screen").hidden = !!machine;
    const stopped = paused || hidden || progress.restoring;
    pause.querySelector("span")!.textContent = paused ? "Resume" : "Pause";
    pause.querySelector("path")!.setAttribute("d", paused ? "M7 5l11 7-11 7z" : "M8 5v14M16 5v14");
    element("info-status").textContent = !machine ? "Idle" : stopped ? "Paused" : "Playing";
    if (!machine) return;
    canvas.setAttribute("aria-label", (stopped ? "Paused " : "Playing ") + title.textContent);
    if (!hidden && (paused || loaded)) playback.show(machine.bus.ppu.video.frame);
    if (stopped) return;
    machine.setPad(1, padMasks[0]);
    machine.setPad(2, padMasks[1]);
    playback.start(machine);
}

pause.onclick = () => {
    if (!paused) void progress.flush();
    paused = !paused;
    syncPlayback();
    if (!paused) pause.blur();
};
reset.onclick = () => {
    progress.cancel();
    void progress.flush();
    session.machine?.reset();
    paused = false;
    syncPlayback();
    reset.blur();
};
function visibility(value: boolean) {
    if (hidden === value) return;
    if (value) void progress.flush();
    hidden = value;
    syncPlayback();
}
document.addEventListener("visibilitychange", () => visibility(document.hidden));
window.addEventListener("pagehide", () => visibility(true));
window.addEventListener("pageshow", () => visibility(document.hidden));

async function choose(file?: File) {
    const previous = session.machine;
    error.hidden = true;
    if (!file) {
        session.eject();
        progress.attach(previous);
        playback.clearStats();
        paused = false;
        syncPlayback();
        document.body.dataset.state = "idle";
        title.textContent = "No ROM loaded";
        title.title = metadata.title = "";
        metadata.textContent = "Drop a .sfc or .smc file";
        drawStandby();
        eject.hidden = advisory.hidden = true;
        return;
    }

    progress.cancel();
    const pending = progress.flush();
    eject.hidden = false;
    let prepared: GameSaves | undefined;
    try {
        const machine = await session.select(async () => {
            if (!/\.(sfc|smc)$/i.test(file.name) || !file.size) {
                throw new CartridgeError("Choose a nonempty .sfc or .smc file.");
            }
            if (file.size > maxImageBytes) throw new CartridgeError("Cartridge exceeds 8 MiB and the optional copier header.");
            return new Uint8Array(await file.arrayBuffer());
        }, {sample: playback.sample}, async candidate => {
            await pending;
            prepared = new GameSaves(candidate.cartridge.identity);
            await prepared.open(candidate);
        });
        if (!machine) {
            prepared?.close();
            return;
        }
        progress.attach(previous, prepared);
        playback.clearStats();
        const { header, romSize, identity } = machine.cartridge;
        document.body.dataset.state = "selected";
        title.title = title.textContent = file.name;
        metadata.textContent = header.mapping + " · " + romSize / 1024 + " KiB · " + machine.bus.clock.region +
            (machine.cartridge.chip ? " · " + machine.cartridge.chip : "");
        metadata.title = header.title + " · " + header.speed + " · SHA-256 " + identity;
        element("load-rom").blur();
        paused = false;
        syncPlayback();
        advisory.textContent = header.warnings.join(" · ");
        advisory.hidden = !header.warnings.length;
    } catch (reason) {
        eject.hidden = !session.machine;
        error.textContent = reason instanceof CartridgeError ? reason.message : "Unable to read this cartridge.";
        error.hidden = false;
    }
}
element("load-rom").onclick = element("open-screen").onclick = () => fileInput.click();
fileInput.onchange = () => {
    if (fileInput.files?.length) choose(fileInput.files[0]);
    fileInput.value = "";
};
eject.onclick = () => { choose(); element("load-rom").focus(); };
window.addEventListener("dragover", event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    document.body.classList.add("dragging");
});
window.addEventListener("dragleave", event => {
    if (!event.relatedTarget) document.body.classList.remove("dragging");
});
window.addEventListener("drop", event => {
    event.preventDefault();
    document.body.classList.remove("dragging");
    if (event.dataTransfer?.files.length && !document.querySelector("dialog[open]")) choose(event.dataTransfer.files[0]);
});

const help = element<HTMLDialogElement>("help");
element("key-guide").replaceChildren(...Array.from(document.querySelectorAll(".keyboard dl > div"), row => row.cloneNode(true)));
element("controls").onclick = () => help.showModal();
setupInput((port, mask) => {
    padMasks[port - 1] = mask;
    session.machine?.setPad(port, mask);
});

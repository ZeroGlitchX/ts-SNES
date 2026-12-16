import { CartridgeError, maxImageBytes } from "./cartridge.js";
import { Session } from "./snes.js";
import { element, load, save } from "./dom.js";
import { setupInput } from "./input.js";

const screen = document.querySelector(".screen")!;
const canvas = document.querySelector("canvas")!;
const art = element<HTMLImageElement>("art");
function drawStandby() {
    const context = canvas.getContext("2d")!;
    context.imageSmoothingQuality = "high";
    context.drawImage(art, 0, 0, canvas.width, canvas.height);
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

const volume = element<HTMLInputElement>("volume");
const mute = element("mute");
let muted = load("mute") === "true";
volume.value = load("volume") || "50";
function audioControls() {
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

// Build and reset a candidate without executing game code. The existing
// selection stays usable until the new file has passed all cartridge checks.
const session = new Session();
const padMasks = new Uint16Array(2);
const fileInput = element<HTMLInputElement>("rom-file");
const eject = element("eject");
const error = element("error");
const advisory = element("advisory");
const metadata = element("metadata");
const title = element("info-title");

async function choose(file?: File) {
    error.hidden = true;
    if (!file) {
        session.eject();
        document.body.dataset.state = "idle";
        title.textContent = "No ROM loaded";
        title.title = metadata.title = "";
        metadata.textContent = "Drop a .sfc or .smc file";
        element("info-status").textContent = "Idle";
        element("prompt").textContent = "Insert cartridge";
        element("hint").textContent = "Click or drop a .sfc or .smc file";
        eject.hidden = advisory.hidden = true;
        return;
    }

    eject.hidden = false;
    try {
        const machine = await session.select(async () => {
            if (!/\.(sfc|smc)$/i.test(file.name) || !file.size) {
                throw new CartridgeError("Choose a nonempty .sfc or .smc file.");
            }
            if (file.size > maxImageBytes) throw new CartridgeError("Cartridge exceeds 8 MiB and the optional copier header.");
            return new Uint8Array(await file.arrayBuffer());
        });
        if (!machine) return;
        machine.setPad(1, padMasks[0]);
        machine.setPad(2, padMasks[1]);
        const { header, romSize, identity } = machine.cartridge;
        const vector = machine.cpu.pc.toString(16).toUpperCase().padStart(4, "0");
        document.body.dataset.state = "selected";
        title.title = title.textContent = file.name;
        metadata.textContent = header.mapping + " · " + romSize / 1024 + " KiB";
        metadata.title = header.title + " · " + header.speed + " · SHA-256 " + identity;
        element("info-status").textContent = "Preview";
        element("prompt").textContent = "Cartridge selected";
        element("hint").textContent = "Preview only · Reset vector $00:" + vector;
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

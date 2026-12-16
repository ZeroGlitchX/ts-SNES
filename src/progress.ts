import { element } from "./dom.js";
import type { Session, Snes } from "./snes.js";
import type { GameSaves } from "./storage.js";

// The console owns playback. This panel owns slot selection, shortcuts and
// the lifetime of operations against the current cartridge's save records.
export function setupProgress(session: Session, syncPlayback: (loaded?: boolean) => void) {
    let saves: GameSaves | undefined;
    let revision = 0;
    let busy = false;
    let restoring = false;
    const slots = element<HTMLSelectElement>("save-slot");
    const saveButton = element<HTMLButtonElement>("save-state");
    const loadButton = element<HTMLButtonElement>("load-state");
    const notice = element("save-notice");
    const storageWarning = element("storage-warning");
    for (let i = 1; i <= 9; i++) slots.add(new Option("Slot " + i, String(i)));

    function refresh() {
        const active = !!saves?.persistent && !busy;
        slots.disabled = saveButton.disabled = !active;
        loadButton.disabled = !active || !saves?.slots.has(Number(slots.value));
        for (const option of slots.options) {
            option.textContent = "Slot " + option.value + (saves?.slots.has(Number(option.value)) ? " ✓" : "");
        }
        storageWarning.textContent = saves?.warning ?? "";
        storageWarning.hidden = !saves?.warning;
    }

    function cancel() {
        revision++;
        busy = false;
        notice.hidden = true;
        if (restoring) {
            restoring = false;
            syncPlayback();
        }
        refresh();
    }

    // A replacement may have taken time to validate while the old game kept running.
    function attach(previous: Snes | undefined, next?: GameSaves) {
        if (previous) void saves?.flush(previous);
        saves?.close();
        saves = next;
        slots.value = "1";
        cancel();
    }

    function flush() {
        const current = saves, machine = session.machine;
        if (!machine || !current) return;
        return current.flush(machine).then(() => {
            if (current === saves && current.warning && current.warning !== storageWarning.textContent) refresh();
        });
    }

    window.setInterval(flush, 1000);

    async function stateOperation(write: boolean, slot: number) {
        const current = saves, machine = session.machine;
        if (!current || !machine || busy) return;
        const ticket = ++revision;
        let loaded = false;
        if (slot) slots.value = String(slot);
        busy = true;
        refresh();
        const label = slot ? "Slot " + slot : "Quick state";
        notice.hidden = false;
        notice.textContent = write ? "Saving…" : "Loading…";
        try {
            if (write) {
                await current.save(machine, slot);
            } else {
                const restored = await current.load(machine, slot);
                if (revision !== ticket) return;
                // Flush the departing timeline before swapping in historical RAM.
                restoring = true;
                syncPlayback();
                await current.flush(machine);
                if (revision !== ticket || !session.restore(machine, restored)) return;
                current.protect(restored);
                loaded = true;
            }
            if (revision === ticket) notice.textContent = label + (write ? " saved." : " loaded.");
        } catch (reason) {
            if (revision !== ticket) return;
            notice.textContent = reason instanceof Error ? reason.message : "Save storage failed.";
        } finally {
            if (revision === ticket) {
                busy = false;
                if (restoring) {
                    restoring = false;
                    syncPlayback(loaded);
                }
                refresh();
            }
        }
    }

    refresh();
    slots.onchange = refresh;
    saveButton.onclick = () => void stateOperation(true, Number(slots.value));
    loadButton.onclick = () => void stateOperation(false, Number(slots.value));
    window.addEventListener("keydown", event => {
        if (!session.machine || event.altKey || event.metaKey || event.ctrlKey ||
            document.querySelector("dialog[open]")) return;
        const digit = /^Digit([1-9])$/.exec(event.code);
        if (!digit && event.code !== "F5" && event.code !== "F8") return;
        event.preventDefault();
        if (event.repeat) return;
        void stateOperation(digit ? event.shiftKey : event.code === "F5", digit ? Number(digit[1]) : 0);
    });

    return { attach, cancel, flush, get restoring() { return restoring; } };
}

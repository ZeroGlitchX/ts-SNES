import type { Snes } from "./snes.js";
import { loadBattery, loadState, saveBattery, saveState } from "./state.js";

const storeName = "progress";
function same(a?: Uint8Array, b?: Uint8Array) {
    return a === b || (a instanceof Uint8Array && b instanceof Uint8Array &&
        a.length === b.length && a.every((v,i) => b[i] === v));
}

function openDatabase() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("ts-snes", 1);
        let expired = false;
        const fail = () => {
            expired = true;
            clearTimeout(timer);
            reject(new Error("Browser storage unavailable"));
        };
        const timer = setTimeout(fail, 3000);
        request.onblocked = request.onerror = fail;
        request.onupgradeneeded = () => request.result.createObjectStore(storeName);
        request.onsuccess = () => {
            clearTimeout(timer);
            const db = request.result;
            if (expired) return db.close();
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}

// Resolve on transaction completion, including durable writes. Battery writes
// compare against the last record read in this tab inside the same transaction.
function transaction<T>(db: IDBDatabase, mode: IDBTransactionMode,
    start: (store: IDBObjectStore) => IDBRequest<T>) {
    return new Promise<T>((resolve, reject) => {
        const tx = db.transaction(storeName,mode);
        const request = start(tx.objectStore(storeName));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error ?? new Error("Save changed in another tab"));
    });
}

const unavailable = "Browser storage unavailable. F5 and F8 still work until you eject or reload.";
const protectedRam = "Stored battery progress is protected. Use a state slot to keep progress from this point.";

export class GameSaves {
    readonly slots = new Set<number>();
    private db?: IDBDatabase;
    private quick?: Uint8Array;
    private stored?: Uint8Array;
    private lastRam?: Uint8Array;
    private pending = Promise.resolve();
    private locked = false;
    warning = "";

    constructor(private readonly id: string) {}

    get persistent() { return !!this.db; }
    private get batteryKey() { return this.id + "/battery"; }

    async open(machine: Snes) {
        try {
            const db = this.db = await openDatabase();
            const prefix = this.id + "/slot/";
            const keys = await transaction(db,"readonly",store =>
                store.getAllKeys(IDBKeyRange.bound(prefix+"1",prefix+"9")));
            for (const key of keys) this.slots.add(Number(String(key).slice(prefix.length)));
            if (!machine.cartridge.battery || !machine.cartridge.ramSize) return;
            this.stored = await transaction(db,"readonly",store => store.get(this.batteryKey));
            if (this.stored !== undefined) {
                try { loadBattery(machine,this.stored); }
                catch {
                    this.warning = "Invalid battery data. The original record is protected. Save progress in a slot.";
                    this.locked = true;
                    return;
                }
            }
            this.lastRam = machine.cartridge.copyRam();
        } catch {
            this.close();
            this.warning = unavailable;
        }
    }

    close() {
        const db = this.db;
        this.db = undefined;
        this.quick = undefined;
        void this.pending.then(() => db?.close());
    }

    flush(machine: Snes) {
        const db = this.db;
        if (!db || !this.lastRam || this.locked) return this.pending;
        const ram = machine.cartridge.copyRam();
        if (same(this.lastRam,ram)) return this.pending;
        this.lastRam = ram;
        const data = saveBattery(machine);
        this.pending = this.pending.then(async () => {
            if (this.locked) return;
            try {
                await transaction(db,"readwrite",store => {
                    const check = store.get(this.batteryKey);
                    check.onsuccess = () => {
                        if (!same(check.result,this.stored)) store.transaction.abort();
                        else store.put(data,this.batteryKey);
                    };
                    return check;
                });
                this.stored = data;
            } catch {
                this.locked = true;
                this.warning = "Battery write failed or another tab saved first. Keep progress in a state slot.";
            }
        });
        return this.pending;
    }

    // Restoring the working RAM in an older timeline must never roll back
    // a separate, newer battery record, even on pagehide or a later reset.
    protect(machine: Snes) {
        if (this.lastRam && !this.locked) {
            const different = !same(this.lastRam,machine.cartridge.copyRam());
            if (different && this.stored) {
                this.locked = true;
                this.warning = protectedRam;
            }
        }
    }

    private key(slot: number) {
        if (!Number.isInteger(slot) || slot < 1 || slot > 9) throw new Error("Invalid slot");
        return this.id + "/slot/" + slot;
    }

    async save(machine: Snes, slot: number) {
        if (slot === 0) {
            this.quick = saveState(machine);
            return;
        }
        if (!this.db) throw new Error(unavailable);
        const key = this.key(slot), data = saveState(machine);
        await transaction(this.db,"readwrite",store => store.put(data,key));
        this.slots.add(slot);
    }

    async load(machine: Snes, slot: number) {
        let data = this.quick;
        if (slot !== 0) {
            if (!this.db) throw new Error(unavailable);
            const key = this.key(slot);
            data = await transaction(this.db,"readonly",store => store.get(key));
        }
        if (data === undefined) throw new Error(slot ? "This slot is empty." : "Press F5 to create a quick save first.");
        return loadState(machine,data);
    }
}

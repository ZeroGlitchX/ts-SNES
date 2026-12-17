import { hash } from "fast-sha256";
import type { Mapping } from "./cartridge.js";
import { Snes } from "./snes.js";

// No property names, object graphs, ROM, boot firmware, host queues
// or callbacks come from the file. All lengths follow from the current board.
const header = 84, digest = 32;
const mappingId: Record<Mapping, number> = {LoROM:0, HiROM:1, ExHiROM:2};
const byteOrder = new Uint8Array(new Uint16Array([1]).buffer)[0];
type Kind = "slot" | "battery";

function envelope(machine: Snes, kind: Kind, length: number, input?: Uint8Array) {
    const cart = machine.cartridge, clock = machine.bus.clock;
    // Snapshots include the board's device payload. Battery records
    // contain only cartridge RAM, independent of processor revision.
    const version = kind === "battery" ? 1 : cart.cx4 ? 5 : cart.sa1 ? 4 : cart.gsu ? 3 : cart.dsp1 ? 2 : 1;
    const size = header + length + digest;
    const bytes = input ?? new Uint8Array(size);
    if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw new Error("Incorrect save size");
    const meta = new Uint8Array(header);
    meta.set([0x53,0x4e,0x45,0x53, version, kind === "slot" ? 1 : 2, mappingId[cart.header.mapping]]);
    const view = new DataView(meta.buffer);
    view.setUint32(8, size, true);
    view.setUint32(12, cart.ramSize, true);
    for (let i = 0; i < 32; i++) meta[16+i] = parseInt(cart.identity.slice(i*2,i*2+2),16);
    if (kind === "slot") {
        // Separate-chip CPU/PPU revisions 2/1/3. Battery data is portable
        // between console profiles, snapshots include the sound boot identity.
        meta[7] = clock.pal ? 3 : clock.region === "NTSC-J" ? 2 : 1;
        meta.set(hash(machine.bus.smp.copyIpl()),48);
        meta.set([2,1,3,byteOrder],80);
    }
    if (!input) bytes.set(meta);
    else {
        if (bytes[4] !== version) throw new Error("Incompatible save version");
        if (meta.subarray(16,48).some((b,i) => b !== bytes[16+i])) throw new Error("Save belongs to another game");
        if (meta.some((b,i) => b !== bytes[i])) throw new Error("Incompatible save type or hardware profile");
        const sum = hash(bytes.subarray(0, size-digest));
        if (sum.some((b,i) => b !== bytes[size-digest+i])) throw new Error("Save checksum failed");
    }
    return bytes;
}

function seal(bytes: Uint8Array) {
    const end = bytes.length - digest;
    bytes.set(hash(bytes.subarray(0,end)),end);
    return bytes;
}

export function saveBattery(machine: Snes) {
    const cart = machine.cartridge;
    if (!cart.battery || !cart.ramSize) throw new Error("No battery RAM");
    const bytes = envelope(machine,"battery",cart.ramSize);
    bytes.set(cart.copyRam(),header);
    return seal(bytes);
}

export function loadBattery(machine: Snes, bytes: Uint8Array) {
    const cart = machine.cartridge;
    if (!cart.battery || !cart.ramSize) throw new Error("No battery RAM");
    if (!(bytes instanceof Uint8Array)) throw new Error("Invalid battery record");
    envelope(machine,"battery",cart.ramSize,bytes);
    cart.restoreRam(bytes.subarray(header,header+cart.ramSize));
}

// A fixed, ordered layout. Change the version if a device's stored fields
// change. Scalar slots are binary64 to retain absolute clocks and Infinity.
function layout(machine: Snes) {
    const {bus, cpu, cartridge} = machine;
    const {clock, dma, io, ppu, smp} = bus;
    const {video} = ppu, {dsp} = smp;
    const fields: {owner: object, name: string, boolean: boolean}[] = [];
    const arrays: ArrayBufferView[] = [];
    function device(owner: object, names: string) {
        for (const name of names.split(" ")) {
            const value = Reflect.get(owner,name);
            if (typeof value === "boolean" || typeof value === "number") {
                fields.push({owner,name,boolean: typeof value === "boolean"});
            } else if (ArrayBuffer.isView(value)) arrays.push(value);
            else throw new Error("Unknown state field " + name);
        }
    }
    const cpuFields = "a x y s d db pb pc p emulation waiting stopped irq";
    device(cpu,cpuFields);
    if (cartridge.sa1) {
        device(cartridge.sa1.cpu,cpuFields);
        cartridge.sa1.state(device);
    }
    device(bus,"wram wramAddress residue irqSample nmiSample");
    device(clock,"ticks lineStart line field fields overscan interlace soundCycles soundPhase lineEnd refresh hdma init nmi joy irq irqMode htime vtime previousLength");
    device(io,"fast irq nmi nmiPending enable port htime vtime");
    device(io.pads,"buttons shift result strobe phase");
    device(io.math,"a dividend quotient result shift multiply divide");
    device(dma,"r pending delay enabled active transfer terminated init line started patternIndex");
    device(ppu,"vram cgram oam registers vm buffer cg cgLatch oa oaLatch h v latched highH highV ppu1 ppu2");
    device(video,"lineStart drawn scroll latch matrix m7Latch fixed overflow main sub masks selected");
    device(video.frame,"height pixels widths");
    device(video["drawing"],"height pixels widths");
    device(smp,"ram input output cycles aux target divider result test control index waits");
    device(smp.cpu,"pc a x y sp psw halted request haltRead start replies progress");
    device(dsp,"r mix send filtered history stereo phase counter noise poll keyRequest kon koff pmon non eon dir esa offset length echoAddress echoEnabled head flags envLatch outLatch");
    for (const v of dsp["voices"]) {
        device(v,"history cursor position offset address first header hidden stage level delay pointer adsr source pitch output envx ended");
    }
    cartridge.dsp1?.state(device);
    cartridge.gsu?.state(device);
    cartridge.cx4?.state(device);
    const length = fields.length * 8 + arrays.reduce((n,a) => n + a.byteLength, cartridge.ramSize);
    return {fields, arrays, length};
}

function transfer(machine: Snes, input?: Uint8Array) {
    const {fields, arrays, length} = layout(machine);
    const bytes = envelope(machine,"slot",length,input);
    const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    let pos = header;
    for (const {owner,name,boolean} of fields) {
        if (input) {
            const value = view.getFloat64(pos,true);
            const deadline = owner === machine.bus.clock && ["init","hdma","irq","nmi","joy"].includes(name);
            if ((!Number.isSafeInteger(value) && !(deadline && value === Infinity)) ||
                (boolean && value !== 0 && value !== 1)) throw new Error("Invalid save field " + name);
            Reflect.set(owner,name,boolean ? !!value : value);
        } else view.setFloat64(pos,Number(Reflect.get(owner,name)),true);
        pos += 8;
    }
    for (const array of arrays) {
        const raw = new Uint8Array(array.buffer,array.byteOffset,array.byteLength);
        if (input) raw.set(bytes.subarray(pos,pos+raw.length));
        else bytes.set(raw,pos);
        pos += raw.length;
    }
    if (input) machine.cartridge.restoreRam(bytes.subarray(pos,pos+machine.cartridge.ramSize));
    else bytes.set(machine.cartridge.copyRam(),pos);
    return bytes;
}

export function saveState(machine: Snes) { return seal(transfer(machine)); }

// Only publish the returned machine after all checks have passed. Replaying
// the SPC generator rebuilds its local variables without repeating I/O.
export function loadState(current: Snes, bytes: Uint8Array): Snes {
    if (!(bytes instanceof Uint8Array)) throw new Error("Invalid state record");
    const {cartridge, bus} = current;
    const candidate = new Snes(cartridge.copyImage(), {
        mapping: cartridge.header.mapping, region: bus.clock.region,
        ipl: bus.smp.externalIpl ? bus.smp.copyIpl() : undefined, sample: bus.smp.dsp.sample
    });
    transfer(candidate, bytes);
    const {clock, ppu, smp} = candidate.bus;
    if (clock.ticks < 0 || clock.line < 0 || clock.line > (clock.pal ? 312 : 262) ||
        clock.field < 0 || clock.field > 1 || clock.h < 0 || clock.h >= 1368 ||
        clock["lineEnd"] <= clock.ticks || clock["lineEnd"] > clock.lineStart + 1368 ||
        ["irq","nmi","joy","init","hdma"].some(k => Reflect.get(clock,k) <= clock.ticks) ||
        smp.cycles !== clock.soundCycles || smp.dsp["phase"] < 0 || smp.dsp["phase"] > 31 ||
        ppu.video["drawn"] < 0 || ppu.video["drawn"] > 256) throw new Error("Invalid machine timing");
    for (const frame of [ppu.video.frame, ppu.video["drawing"]]) {
        if (![224,239,448,478].includes(frame.height) || frame.widths.some(w => w !== 256 && w !== 512)) {
            throw new Error("Invalid picture geometry");
        }
    }
    candidate.cartridge.dsp1?.validate();
    candidate.cartridge.gsu?.validate();
    candidate.cartridge.cx4?.validate();
    candidate.cartridge.sa1?.validate(clock.ticks);
    smp.cpu.resumeInstruction();
    return candidate;
}

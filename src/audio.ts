import { Smp } from "./smp.js";

// Stereo interleaved 32 kHz input, planar float host output. This class is
// also embedded in the worklet, so all of its dependencies must be local.
export class PcmQueue {
    private readonly data: Int16Array;
    private head = 0;
    private phase = 0;
    frames = 0;
    underflows = 0;
    overflows = 0;

    constructor(private readonly rate: number, readonly capacity = 2048) {
        if (!Number.isFinite(rate) || rate < 8000 || !Number.isInteger(capacity) || capacity < 4) {
            throw new RangeError("Invalid PCM configuration");
        }
        this.data = new Int16Array(capacity * 2);
    }

    flush() { this.frames = this.phase = this.head = 0; }

    push(block: Int16Array) {
        const frames = block.length / 2;
        if (!Number.isInteger(frames)) throw new RangeError("Incomplete stereo pair");
        if (this.frames + frames > this.capacity) {
            this.overflows++;
            return false;
        }
        const start = ((this.head + this.frames) % this.capacity) * 2;
        const count = Math.min(block.length, this.data.length - start);
        this.data.set(block.subarray(0, count), start);
        if (count < block.length) this.data.set(block.subarray(count));
        this.frames += frames;
        return true;
    }

    // Leave a sample for interpolation across adjacent scheduled buffers.
    // At the end of a finite stream render the last sample too.
    outputFrames(end: boolean) {
        const span = (this.frames - (end ? 0 : 1)) * this.rate - this.phase;
        return Math.max(0, end ? Math.ceil(span / 32000) : Math.floor(span / 32000));
    }

    render(left: Float32Array, right: Float32Array, gain: number, end = false) {
        const scale = gain / 32768;
        for (let i = 0; i < left.length; i++) {
            const advance = Math.floor((this.phase + 32000) / this.rate);
            if (!this.frames || (!end && this.frames < Math.max(advance, 2))) {
                left.fill(0, i);
                right.fill(0, i);
                if (!end) this.underflows++;
                return;
            }
            const a = this.head * 2, b = this.frames === 1 ? a : (a + 2) % this.data.length;
            const t = this.phase / this.rate, pcm = this.data;
            left[i] = (pcm[a] + (pcm[b] - pcm[a]) * t) * scale;
            right[i] = (pcm[a+1] + (pcm[b+1] - pcm[a+1]) * t) * scale;
            this.phase += 32000 - advance * this.rate;
            this.head = (this.head + advance) % this.capacity;
            this.frames = Math.max(0, this.frames - advance);
        }
    }
}

// Host backends may render several quanta per callback. Reserve space for
// requests in flight so batching cannot stall the producer or overfill the ring.
export function workletSource(blockSize: 532 | 640 = 532) {
    return `
    const Queue = ${PcmQueue.toString()};
    class Player extends AudioWorkletProcessor {
        constructor() {
            super();
            this.pcm = new Queue(sampleRate);
            this.reserved = this.pcm.capacity;
            this.started = this.end = this.closed = false;
            this.gain = 0;
            this.port.onmessage = ({data}) => {
                if (typeof data === "number") this.gain = data;
                else if (data === "stop") { this.pcm.flush(); this.closed = true; }
                else {
                    this.started = true;
                    if (data) this.reserved -= data.length / 2;
                    if (data === null) this.end = true;
                    else this.pcm.push(data);
                }
            };
        }
        process(inputs, outputs) {
            if (this.closed) return false;
            if (!this.started) return true;
            const [left, right] = outputs[0];
            this.pcm.render(left, right, this.gain, this.end);
            if (this.end && !this.pcm.frames) {
                this.port.postMessage({done:true, underflows:this.pcm.underflows});
                return false;
            }
            // Roughly one field of native PCM per message.
            const need = ${blockSize};
            if (!this.end && this.pcm.frames + this.reserved <= this.pcm.capacity - need) {
                this.reserved += need;
                this.port.postMessage({need, queued:this.pcm.frames, underflows:this.pcm.underflows});
            }
            return true;
        }
    }
    registerProcessor("ts-snes", Player);`;
}

type Source = (frames: number) => Int16Array | null;

export class AudioOutput {
    private context?: AudioContext;
    private node?: AudioWorkletNode;
    private bufferGain?: GainNode;
    private level = 0;
    underflows = 0;
    queued = 0;

    constructor(private readonly finished: (error?: string) => void) {}
    get running() { return !!(this.node || this.bufferGain) && this.context?.state === "running"; }
    get active() { return !!this.context; }

    set gain(value: number) {
        this.level = value;
        this.node?.port.postMessage(value);
        if (this.bufferGain) this.bufferGain.gain.value = value;
    }

    // A drop can precede the first user gesture permitted to start audio.
    unlock() {
        if (this.context?.state === "suspended") void this.context.resume().catch(() => {});
    }

    stop(error?: string) {
        const ctx = this.context;
        if (!ctx) return;
        this.context = undefined;
        this.queued = 0;
        ctx.onstatechange = null;
        if (this.node) {
            this.node.port.postMessage("stop");
            this.node.port.close();
            this.node.disconnect();
            this.node = undefined;
        }
        this.bufferGain?.disconnect();
        this.bufferGain = undefined;
        if (ctx.state !== "closed") void ctx.close();
        this.finished(error);
    }

    // Plain HTTP can expose Web Audio without AudioWorklet. Keep three
    // field-sized buffers scheduled on the audio clock. Each completion
    // replaces just one buffer, even after a long main-thread stall.
    private playBuffered(ctx: AudioContext, source: Source, size: number) {
        const gain = this.bufferGain = ctx.createGain();
        gain.gain.value = this.level;
        gain.connect(ctx.destination);
        const queue = new PcmQueue(ctx.sampleRate);
        let next = 0, ending = false;
        const schedule = (block: Int16Array | null) => {
            if (block) queue.push(block);
            ending = !block || block.length < size * 2;
            const frames = queue.outputFrames(ending);
            if (!frames) return this.stop();
            const buffer = ctx.createBuffer(2, frames, ctx.sampleRate);
            queue.render(buffer.getChannelData(0), buffer.getChannelData(1), 1, ending);
            const player = ctx.createBufferSource();
            player.buffer = buffer;
            player.connect(gain);
            const last = ending;
            player.onended = () => {
                if (ctx !== this.context) return;
                if (last) return this.stop();
                if (!ending) schedule(source(size));
            };
            const now = ctx.currentTime;
            if (next && next < now) this.underflows++;
            next = Math.max(now, next);
            player.start(next);
            next += buffer.duration;
            this.queued = Math.round((next - now) * 32000);
        };
        // Prepare the initial fields before the first buffer starts.
        const initial = source(size * 3);
        if (!initial) return this.stop();
        const samples = size * 2;
        for (let i = 0; i < initial.length; i += samples) {
            schedule(initial.subarray(i, i + samples));
        }
    }

    async play(source: Source, blockSize: 532 | 640 = 532) {
        this.stop();
        this.underflows = 0;
        const failure = "Could not start sound. Check browser audio permissions and try again.";
        let ctx: AudioContext | undefined;
        try {
            ctx = this.context = new AudioContext();
            await ctx.resume();
            if (ctx !== this.context) return;
            let node: AudioWorkletNode | undefined;
            if (ctx.audioWorklet && typeof AudioWorkletNode === "function") {
                try {
                    // A data URL also works from file:// where a blob can have an opaque origin.
                    const url = "data:text/javascript;charset=utf-8," + encodeURIComponent(workletSource(blockSize));
                    await ctx.audioWorklet.addModule(url);
                    if (ctx !== this.context) return;
                    node = new AudioWorkletNode(ctx, "ts-snes", {
                        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2]
                    });
                } catch {
                    // Module loading may be blocked even when Web Audio works.
                    if (ctx !== this.context) return;
                }
            }
            ctx.onstatechange = () => {
                if (ctx === this.context && ctx?.state !== "running") this.stop();
            };
            if (!node) return this.playBuffered(ctx, source, blockSize);
            this.node = node;
            const send = (frames: number) => {
                const block = source(frames);
                node.port.postMessage(block, block ? [block.buffer] : []);
            };
            node.onprocessorerror = () => { if (this.node === node) this.stop(failure); };
            node.port.onmessage = ({data}) => {
                if (this.node !== node) return;
                this.queued = data.queued ?? 0;
                this.underflows = data.underflows;
                if (data.done) this.stop();
                else send(data.need);
            };
            node.port.postMessage(this.level);
            send(2048);
            node.connect(ctx.destination);
        } catch {
            if (!ctx) this.finished(failure);
            else if (this.context === ctx) this.stop(failure);
        }
    }
}

// Short original three-note sound check. Use a separate sound computer so a
// preview never advances the selected cartridge or disturbs its port state.
export function chime(): Source {
    let block: Int16Array, index = 0, frames = 0;
    const smp = new Smp({sample(left, right) {
        block[index++] = left;
        block[index++] = right;
    }});
    smp.ram.set([0,0x20,0,0x20],0x1000);
    smp.ram.set([0xb3,0x03,0x56,0x76,0x53,0x0d,0xba,0x9a,0xbd],0x2000);
    const dsp = smp.dsp;
    dsp.write(0x5d,0x10);
    dsp.write(0x0c,90);
    dsp.write(0x1c,90);
    dsp.write(0x6d,0x80);
    dsp.write(0x7d,6);
    dsp.write(0x7f,127);
    dsp.write(0x0d,32);
    dsp.write(0x2c,34);
    dsp.write(0x3c,34);
    dsp.write(0x4d,7);
    dsp.write(0x6c,0);
    [536,675,803].forEach((pitch, i) => {
        const base = i * 16;
        dsp.write(base, 74 - 15 * i);
        dsp.write(base + 1, 44 + 15 * i);
        dsp.write(base + 2, pitch & 255);
        dsp.write(base + 3, pitch >>> 8);
        dsp.write(base + 5, 0x9c);
        dsp.write(base + 6, 0x98);
    });
    return requested => {
        if (frames >= 40960) return null;
        const count = Math.min(requested, 40960 - frames);
        block = new Int16Array(count * 2);
        index = 0;
        for (let i = 0; i < count; i++, frames++) {
            if (frames === 0 || frames === 5120 || frames === 10240) dsp.write(0x4c,1 << (frames / 5120));
            if (frames === 23040) dsp.write(0x5c,7);
            smp.run(32);
        }
        return block;
    };
}

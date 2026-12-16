import type { AudioOutput } from "./audio.js";
import type { Snes } from "./snes.js";
import type { Frame } from "./video.js";

// Build once in native byte order. ImageData stores RGBA bytes.
const rgba = new Uint32Array(32768);
const bytes = new Uint8ClampedArray(rgba.buffer);
for (let c = 0; c < rgba.length; c++) {
    bytes[4*c] = (c & 31) * 255 / 31;
    bytes[4*c+1] = ((c >> 5) & 31) * 255 / 31;
    bytes[4*c+2] = (c >> 10) * 255 / 31;
    bytes[4*c+3] = 255;
}

// Keep the host PCM, wall time and presentation out of machine state.
export class Playback {
    private machine?: Snes;
    private pending = 0;
    // Even a single CPU step can span all eight 64 KiB DMA transfers.
    // Allow their stereo output in addition to the initial worklet fill.
    private readonly samples = new Int16Array(32768);
    private raf = 0;
    private deadline = 0;
    private produced = 0;
    private presented = 0;
    private lastDraw = 0;
    private readonly images: {image: ImageData, pixels: Uint32Array, cost: number}[] = [];
    private readonly context: CanvasRenderingContext2D;
    private readonly execution = new Timings();
    private readonly presentation = new Timings();
    private readonly interval = new Timings();

    constructor(private readonly canvas: HTMLCanvasElement, private readonly audio: AudioOutput) {
        this.context = canvas.getContext("2d")!;
    }

    stats(machine?: Snes) {
        const clock = machine?.bus.clock;
        return {
            region: clock?.region, masterHz: clock?.masterHz,
            fields: clock?.fields ?? 0, ticks: clock?.ticks ?? 0, samples: clock?.samples ?? 0,
            audio: this.audio.running, queued: this.audio.queued, pending: this.pending / 2,
            underruns: this.audio.underflows, execution: this.execution.report(),
            presentation: this.presentation.report(), interval: this.interval.report()
        };
    }

    clearStats() {
        this.execution.clear();
        this.presentation.clear();
        this.interval.clear();
    }

    start(machine: Snes) {
        this.machine = machine;
        this.presented = this.produced = 0;
        this.deadline = this.lastDraw = 0;
        void this.audio.play(this.pull, machine.bus.clock.pal ? 640 : 532);
        this.raf = requestAnimationFrame(this.display);
    }

    stop() {
        cancelAnimationFrame(this.raf);
        this.audio.stop();
        this.machine = undefined;
        this.pending = 0;
    }

    readonly sample = (left: number, right: number) => {
        this.samples[this.pending++] = left;
        this.samples[this.pending++] = right;
    };

    private run() {
        const time = performance.now();
        const frame = this.machine!.runField();
        const ready = performance.now();
        this.execution.record(ready - time);
        this.convert(frame, ready);
    }

    private readonly pull = (frames: number) => {
        const count = frames * 2;
        while (this.pending < count) this.run();
        const block = this.samples.slice(0, count);
        this.samples.copyWithin(0, count, this.pending);
        this.pending -= count;
        return block;
    };

    private readonly display = (now: number) => {
        const machine = this.machine!;
        // Keep video live while audio is unavailable or waiting for a gesture.
        // Drop host time after long stalls instead of running an unbounded loop.
        if (!this.audio.running) {
            const clock = machine.bus.clock;
            const fieldMs = (clock.pal ? 425568 : 357366) * 1000 / clock.masterHz;
            if (now - this.deadline > 2 * fieldMs) this.deadline = now;
            while (now >= this.deadline) {
                const before = machine.bus.ticks;
                this.run();
                this.pending = 0;
                this.deadline += (machine.bus.ticks - before) * 1000 / clock.masterHz;
            }
        }
        // One host callback may request two fields at once. Present one
        // per animation tick and limit stale pictures after a slow refresh.
        if (this.presented < this.produced) {
            this.presented = Math.max(this.presented, this.produced - 2);
            const {image, cost} = this.images[this.presented++ % 3];
            const time = performance.now();
            this.paint(image);
            this.presentation.record(performance.now() - time + cost);
            if (this.lastDraw) this.interval.record(now - this.lastDraw);
            this.lastDraw = now;
        }
        this.raf = requestAnimationFrame(this.display);
    };

    show(frame: Frame) {
        this.convert(frame, performance.now());
        this.paint(this.images[(this.produced - 1) % 3].image);
        this.presented = this.produced;
    }

    private paint(image: ImageData) {
        if (image.width !== this.canvas.width || image.height !== this.canvas.height) {
            this.canvas.width = image.width;
            this.canvas.height = image.height;
        }
        this.context.putImageData(image, 0, 0);
    }

    private convert(frame: Frame, start: number) {
        const { width, height, pixels, widths } = frame;
        const index = this.produced++ % 3;
        let slot = this.images[index];
        if (!slot || width !== slot.image.width || height !== slot.image.height) {
            const image = this.context.createImageData(width, height);
            slot = this.images[index] = {image, pixels: new Uint32Array(image.data.buffer), cost: 0};
        }
        let i = 0;
        for (let y = 0; y < height; y++) {
            const shift = widths[y] < width ? 1 : 0;
            for (let x = 0; x < width; x++) slot.pixels[i++] = rgba[pixels[y*512 + (x >> shift)]];
        }
        slot.cost = performance.now() - start;
    }
}

class Timings {
    private readonly times = new Float32Array(600);
    private count = 0;
    clear() { this.count = 0; }
    record(ms: number) { this.times[this.count++ % this.times.length] = ms; }
    report() {
        const values = this.times.slice(0, this.count).sort();
        const at = (p: number) => values[Math.ceil(values.length*p)-1] ?? 0;
        return {count: this.count, p50: at(.5), p95: at(.95), max: at(1)};
    }
}

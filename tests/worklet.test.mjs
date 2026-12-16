import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { workletSource } from "../dist/audio.js";

// Exercise the same serialized processor as the standalone app. A device
// callback can consume multiple render quanta before any message is answered.
for (const [sampleRate,block] of [[44100,532],[48000,532],[44100,640],[48000,640]]) {
    test("Worklet tolerates batched 1024-sample host callbacks at " + sampleRate + " Hz, block " + block, () => {
        let Player;
        const requests = [];
        runInNewContext(workletSource(block), {
            sampleRate,
            AudioWorkletProcessor: class {
                port = {postMessage(data) { requests.push(data); }};
            },
            registerProcessor(name, processor) { Player = processor; }
        });
        const player = new Player();
        const send = data => player.port.onmessage({data});
        const supply = frames => send(new Int16Array(frames * 2).fill(16384));
        const output = [new Float32Array(128),new Float32Array(128)];
        send(1);
        supply(2048);
        for (let i = 0; i < 200; i++) {
            for (let j = 0; j < 8; j++) {
                assert.equal(player.process([], [output]), true);
                assert.ok(output.every(buffer => buffer.every(value => value === 0.5)));
            }
            for (const request of requests.splice(0)) {
                assert.equal(request.underflows, 0);
                supply(request.need);
            }
        }
        assert.equal(player.pcm.overflows, 0);
        send("stop");
        assert.equal(player.process([], [output]), false);
        assert.equal(player.pcm.frames, 0);
    });
}

# ts-SNES technical design

[Overview](../README.md) · [Implementation plan](PLAN.md) · [Hardware references](#hardware-references)

**Milestone 2 · December 16, 2026.** The headless machine runs 65C816 instructions, schedules NTSC timing, polls two controllers and transfers data through PPU and WRAM ports. The [results](#milestone-2-results) include CPU comparisons, master ticks and remaining uncertainties.

## Console preview

[The template](../index.html) and [styles](../styles.css) present an upright Super Famicom shell. [main.ts](../src/main.ts) draws the original Mount Fuji scene onto the 256 × 224 canvas and passes local files to [Session](../src/snes.ts). A selection receives a revision number before the read begins. A later selection or eject invalidates that number, even if the older read fails. Only a successfully constructed candidate replaces the current machine. The display filter is applied after drawing. The Japanese controller styling is independent of the future hardware region.

[input.ts](../src/input.ts) merges keyboard, pointer and Player 1 gamepad masks by source. Release or cancellation clears only that source. [gamepads.ts](../src/gamepads.ts) defines the logical button bits and assignments without browser dependencies. [padSetup.ts](../src/padSetup.ts) handles both ports and persists reviewed changes under the ts-SNES storage prefix. Both port masks reach the selected machine. Only Player 1 drives the illuminated controls. A new selection inherits the current masks.

Run `npm ci`, `npm run typecheck`, `npm test` and `npm run test:browser` with Node 22 and Chrome. The [seven unit checks](../tests/gamepads.test.mjs) exercise layouts, raw inputs, port ownership, remapping and guided capture. The [browser checks](../tests/preview.mjs) use generated files and simulated pads offline. They compare the artwork in both builds, exercise both themes and confirm that a button held through setup must be released before use. The [packager](../scripts/build-app.mjs) embeds the font, license, image, CSS and script into a standalone file. It does not scan local cartridge directories.

## Hardware references

Nintendo of America supplied a two-volume [Super Nintendo development manual](https://archive.org/details/SNESDevManual). The copies available here are third-party archival scans. Use the printed section numbers below. Search the [Book I text](https://archive.org/stream/SNESDevManual/book1_djvu.txt) and [Book II text](https://archive.org/stream/SNESDevManual/book2_djvu.txt) to locate a topic, then check the scan for diagrams, port numbers and bit fields. OCR can misread them.

| Manufacturer source | Where to start | What to model |
| --- | --- | --- |
| [Nintendo, Book I](https://gamingdoc.org/technical-documentation/consoles/super-nintendo/official/sdk/book-i/) | §1-2, ROM registration data, and §2-21 | Header locations, mapping and address-dependent access speeds |
| Book I | §§2-2–2-12, 2-18–2-20, 2-27 and Appendix A | Objects, backgrounds, affine transforms, windows, main/sub screens, high resolution and PPU ports |
| Book I | §§2-13–2-17, 2-24–2-28 and Appendix B | Controller protocol, math, H/V timer, DMA, cautions, documented problems and CPU registers |
| Book I | §3 and Appendices C and D | Audio subsystem, SPC700 commands, timers, DSP interface and program upload |
| Book I | §4, especially 4-7 through 4-11 | Instruction timing, compatibility differences, addressing and flags |
| [Western Design Center, W65C816S data sheet](https://www.westerndesigncenter.com/wdc/documentation/w65c816s.pdf) | March 13, 2024 edition, §§2–3, tables 5-2 through 5-5 and 5-7 | Programming model, vectors, opcodes, bus sequence and conditional cycles. Use console evidence for Ricoh 5A22 integration. |
| [Nintendo, Book II](https://gamingdoc.org/technical-documentation/consoles/super-nintendo/official/sdk/book-ii/) | §§1–4 respectively | SA-1, Super FX, DSP-1 and peripherals including the mouse, Super Scope and multiplayer adapter |

**How to resolve a disagreement.** Start with documented behavior. Distinguish a recommended initialization sequence from a measured power-on value. For undocumented behavior, look for a hardware experiment on the same board. Record the source, revision, setup, observed value and uncertainty. If results disagree, reduce the case and keep it provisional. Never fix an instruction or a timing path by matching a game's name.

## Machine boundaries

One headless [Snes](../src/snes.ts) instance owns all mutable machine state. Construction creates fresh memory and reads the reset vector. `reset()` reinitializes the CPU and device controls while preserving elapsed time, work RAM, cartridge RAM and PPU memories. `step()` returns the master ticks consumed by one instruction, one block-move byte, interrupt entry or a waiting cycle. `runUntil(predicate, limit)` tests after each step and raises an error on budget exhaustion. `setPad(1 | 2, mask)` changes a controller at the current machine time. Keep file handles, browser time, storage, rendering filters and host audio queues outside snapshots.

```text
                Node tests or browser host
              inputs ↓      ↑ native video and PCM

    S-CPU (5A22) ── CPU core, DMA / HDMA, timer and pad I/O
         │
         ├── A bus ── WRAM, cartridge ROM / SRAM, optional chips
         │
         └── B bus ── PPU ports, WRAM port, sound ports
                                                │
                                   four bidirectional ports
                                   with separate data latches
                                                │
                         S-SMP ⇄ audio RAM ⇄ S-DSP
                             independent oscillator
```

| Module or planned module | Owns | First observation |
| --- | --- | --- |
| `snes.ts`, `timing.ts` | Assembly, master ticks, beam, pending edges and sound-clock phase | Same result in one long run and irregular steps |
| `cpu.ts` | 65C816 registers, modes, flags, opcode sequencing, bus and idle cycles | Reset fetches and width transitions |
| `bus.ts`, `cpuIo.ts` | Mapping, 128 KiB WRAM, open-bus state, access times, multiply/divide and interrupt latches | A status read can acknowledge a flag. A debugger peek cannot. |
| `cartridge.ts` | Detection, normalized identity, ROM mirroring, SRAM and optional board devices | Mapping, save bounds and unsupported-board report |
| `dma.ts` | Shared channel registers, transfer phases, HDMA tables and arbitration | CPU waits while the beam and sound continue |
| `ppu.ts`, `video.ts` | Memory ports, counters, fetch/latch state, layer priority, windows and pixel output | An HDMA write changes only the affected lines or pixels |
| `spc700.ts`, `smp.ts`, `dsp.ts` | Sound instructions, boot overlay, audio RAM, ports, timers, voices and echo | An uploaded program answers and produces known samples |
| `cpuIo.ts` (controllers) | Strobe, latched bits, serial shifts and automatic polling | Manual and automatic reads agree on held inputs |
| `state.ts` | Bounded encoding and validation of complete machine state | Exact future replay, including pending work |

Combine small, related modules when they share one responsibility. Keep register masks and constants beside the device that owns them. Give the cartridge decoder hooks for reads, writes, clocks and IRQs. Keep board-specific behavior inside those hooks.

## Cartridge loading

Use [Nintendo's registration data](https://archive.org/stream/SNESDevManual/book1_djvu.txt), the [ROM header layout](https://snes.nesdev.org/wiki/ROM_header) and [file format notes](https://snes.nesdev.org/wiki/ROM_file_formats). The console sees wiring and bytes. The loader must infer the wiring from a file.

1. Consider raw data and a possible 512-byte copier prefix. Test bounds before reading. An extension or file length alone cannot select a layout.
2. For each candidate payload, inspect title starts at `$007FC0`, `$00FFC0` and `$40FFC0` for LoROM, HiROM and ExHiROM. Preserve the optional 16 preceding bytes. Score the map, chipset, size, checksum pair, recomputed mirrored checksum, mapped reset vector and plausibility of the first opcode. Log reasons. Support an explicit override for ambiguous media.
3. Decode region and speed as hints. Keep board detection independent of region. Treat chip codes as candidates, especially for custom hardware. Consult the [DSP family](https://snes.nesdev.org/wiki/DSP_Expansion), [Super FX](https://snes.nesdev.org/wiki/Super_FX) and [Cx4](https://snes.nesdev.org/wiki/CX4) references. Report unavailable devices or unsupported interleaving before replacing a session.
4. Hash the normalized payload with SHA-256. Separate identity from filename, copier metadata and UI settings. Model physical mirroring for odd sizes. Test the high-bank windows and RAM separately. Validate a candidate machine before swapping it in, and discard stale asynchronous reads after another selection or eject.

### Local header survey

Read-only planning sample on December 15, 2026. No game was executed. Of 84 files, 82 used `.smc` in varying case and two used `.sfc`. **76** had a 512-byte remainder modulo 32 KiB. Six of the `.smc` files were aligned without that remainder.

For a reproducible preliminary screen, try both offsets and all three title locations above. Count candidates whose 64-byte header/vector area fits, whose map byte satisfies `(map & $E0) == $20`, whose checksum and complement XOR to `$FFFF` and whose reset vector is at least `$8000`. This checks internal consistency only.

| Result | Files | Implication |
| --- | ---: | --- |
| One candidate, ordinary LoROM | 51 | Start here for reset and WRAM checks |
| One candidate, ordinary HiROM | 21 | Test distinct banking and FastROM early |
| One candidate, extra hardware indicated | 8 | Report board requirements separately |
| Multiple candidates | 1 | Score overlapping headers and mapped reset execution |
| No candidate under this rule | 3 | Inspect nonstandard map bytes and checksum mismatches before rejecting |

The 80 files with one candidate yielded 80 distinct normalized SHA-256 hashes. For the two ordinary groups, the chipset byte ranged from `$00` to `$02`. The four exceptions motivate synthetic fixtures. Two files had plausible headers with unusual map bytes `$53` and `$92`. One had matching header fields in two banks with different reset vectors. A 6 MiB image had repeated `$35` map headers with invalid checksum pairs. Preserve the originals. Compatibility remains untested.

### Milestone 1 inspection

[The cartridge decoder](../src/cartridge.ts) checks whole 32 KiB banks with either zero or 512 leading bytes. It scores each in-bounds location independently. A plausible mapped reset vector is mandatory. A conflicting known map byte, a truncated declared bank range, or a score below 10 rejects a candidate. An unusual map byte needs a valid checksum pair. The difference between two viable scores must be at least three points for automatic selection. The scores are loader heuristics. The [tests](../tests/cartridge.test.mjs) cover explicit overrides, uneven ROM sizes, dual candidates and malformed files.

[The inspector](../scripts/inspect.mjs) rechecked the 84 local images on December 16. It compared the vector fetched by the bus and a silent peek at the entry point against the bytes in the selected payload.

| Outcome | Files |
| --- | ---: |
| LoROM | 53 |
| HiROM | 22 |
| Super FX | 3 |
| DSP family | 2 |
| Cx4 | 2 |
| SA-1 | 1 |
| ExHiROM | 1 |

The 75 accepted images had distinct hashes. Five had warnings, including four recalculated checksum mismatches and two unusual map bytes, with one image in both groups. The duplicate-header case resolved to LoROM. The six MiB image was identified as ExHiROM and declined. These checks stop before executing any game instruction.

[The bus](../src/bus.ts) gives WRAM precedence at banks `$7E–$7F` and mirrors the first 8 KiB into the low system windows. It follows the [ordinary cartridge maps](https://snes.nesdev.org/wiki/Memory_map) for ROM and uses the common SRAM windows at `$70–$7D/$F0–$FF:0000–7FFF` for LoROM and `$20–$3F/$A0–$BF:6000–7FFF` for HiROM. Cartridge RAM is volatile in this milestone. Undriven CPU data bits retain the last bus value. Reads can acknowledge interrupts or advance memory ports, while `peek()` leaves them intact. The speed hint in a header never enables FastROM by itself.

## Reset probe

Generate a 64 KiB cartridge with a valid header and a [reset vector](https://snes.nesdev.org/wiki/CPU_vectors) pointing to `$00:8000`. Put the program at payload offset `$0000` for LoROM or `$8000` for HiROM. Store the vector at `$7FFC` or `$FFFC` respectively. Trace the little-endian vector reads and the first opcode fetch.

```asm
        SEI
        CLC
        XCE
        REP #$30
        LDA #$1234       ; 16-bit accumulator
        STA.l $7E0000
        SEP #$20
        LDA #$5A         ; 8-bit accumulator
        STA.l $7E0002
loop:   BRA loop
```

Stop on the first taken branch. Expect native mode, 8-bit accumulator, 16-bit index registers, and WRAM bytes `34 12 5A` at `$7E:0000` and its `$00:0000` mirror. Check that the hidden high accumulator byte remains `$12`. Ensure a silent peek leaves time, flags and bus residue unchanged.

### Reproduce the trace

Run `npm run trace` to build and execute [the diagnostic](../scripts/trace.mjs). [The fixture](../tests/probe.mjs) creates all four inputs in memory. [The boot tests](../tests/boot.test.mjs) independently assert addresses, bytes, instruction boundaries, clocks and flags. A trace has a configurable event limit with a dropped-event count. An optional event filter keeps a long transfer from consuming space reserved for interrupt edges.

| Observation | Expected and measured |
| --- | --- |
| Vector low, vector high, first opcode | `$00:FFFC → $00`, `$00:FFFD → $80`, `$00:8000 → $78` |
| Work RAM writes, measured at the start of each bus cycle | Tick 136 writes `$34`, 144 writes `$12`, 222 writes `$5A` |
| Final CPU state | `PC=$8014`, `A=$125A`, `E=0`, `M=1`, `X flag=0` |
| Clock total | 2 vector reads, 22 program reads and 3 writes at 8 ticks each, plus 6 internal cycles at 6 ticks each, totaling 252 |

[CPU implementation](../src/cpu.ts) covers all opcodes. The original reset probe exercises a small subset. The timings use the [WDC operation tables](https://www.westerndesigncenter.com/wdc/documentation/w65c816s.pdf), [65C816 opcode reference](https://undisbeliever.net/snesdev/65816-opcodes.html) and the reset speed map. Tick zero is the start of the first vector read. Reset circuitry before that point, refresh, DMA contention and interrupt sampling are outside this measurement. The trace verifies the software against the calculated sequence. A physical console timing capture remains open.

## Milestone 2 results

**CPU comparison.** Run `npm run vectors -- /path/to/65816/v1` with the [pinned SingleStepTests revision](https://github.com/SingleStepTests/65816/tree/307c63f5673c8c6b861c52f71ddb89212a227480). The [runner](../scripts/vectors.mjs) compared **5,080,400 cases and 26,144,846 cycles with zero differences** across 512 files. It tests both modes, registers, memory, active bus address, direction, value and idle positions. It masks the emulation stack to page one, treats cycles with no valid address signal as internal and excludes the terminal no-clock marker for WAI/STP. It reports the first differing case and cycle per file. The corpus uses flat memory and provides no SNES timing or physical pin validation.

**Clock and I/O.** [Timing tests](../tests/timing.test.mjs) reached field boundaries at 357,368 and 714,732 ticks with single ticks, irregular chunks and a single advance. The nominal sound clock reached 34,077 cycles with phase 24,999. Enabling MEMSEL changed the high mirror from eight ticks to six while the low mirror stayed at eight. [CPU I/O](../src/cpuIo.ts) separates an interrupt source, enable, pending edge and CPU sample. Reads sample four ticks before the end of the access. Writes commit at the end. Refresh stalls affect elapsed time inside the current bus cycle. `Timing.advance` advances only device time for probes. Run CPU steps to service DMA requests.

**Transfers.** [Transfer tests](../tests/dma.test.mjs) check all eight patterns, priority, zero count, conflicts, direct and indirect tables, line repeats and HDMA preemption. A pattern-1 transfer from `$7E:FFFE` reads `FFFE, FFFF, 0000, 0001` in bank `$7E` and writes VRAM words `$2211` and `$4433`. The trace check reports the first divergent tick. See [Nintendo Book I, Appendix B](https://archive.org/stream/SNESDevManual/book1_djvu.txt), [DMA registers](https://snes.nesdev.org/wiki/DMA_registers) and [HDMA examples](https://snes.nesdev.org/wiki/HDMA_examples).

The second `npm run trace` program switches to native mode, enables automatic reads and NMI, then starts a fixed-source DMA to the WRAM port. This is the reference sequence for the chosen reset phase.

| Master tick | Observation |
| --- | --- |
| 434 | After the post-request opcode fetch, DMA waits six ticks for alignment |
| 456 | First byte after two eight-tick setup periods |
| 306,900 / 306,902 | VBlank begins and the NMI edge becomes pending during DMA |
| 307,198–311,422 | The automatic controller read holds busy for 4,224 ticks |
| 316,936 | 38,400 bytes × 8 ticks plus 232 refresh pauses × 40 ticks have elapsed since the first byte |
| 316,946 | Four resynchronization ticks and a six-tick internal CPU cycle later, native NMI entry starts |
| 317,340 | After acknowledgement and RTI, STP has executed. WRAM at `$7F:0000` holds `10 88 50 44` |

**Scope.** A separate local check stepped each of 75 accepted images 30,000 times. All reached that bound and 27 read the sound-port range. Nine unsupported images remained excluded. Boot completion, gameplay and output fidelity are unverified. The browser still stops before game code. The sound clock is a phase accumulator only. The [PPU ports](../src/ppu.ts) cover memory access and beam latches. Active-display fetch conflicts, raster output, sound ports, PAL, physical power-up phase, exact DMA sampling and resumption, interrupt races, disturbed controller reads and board-specific glitches remain open for hardware comparison. The implementation uses a four-tick read and four-tick write split for DMA and the NTSC phase in [Anomie's timing notes](https://github.com/akatsuki105/snes-docs-ja/blob/main/others/anomie/timing.txt).

## Timing contract

Use [SNESdev timing](https://snes.nesdev.org/wiki/Timing), [Anomie's timing observations](https://github.com/akatsuki105/snes-docs-ja/blob/main/others/anomie/timing.txt) and [revision differences](https://snes.nesdev.org/wiki/Version_differences) alongside Book I §2-21. Start with separate chips reporting CPU/PPU1/PPU2 versions 2/1/3. The version bits alone cannot distinguish every board.

- Count integer master ticks. For NTSC use nominal `945,000,000 / 44` Hz. Resolve each CPU access at its actual address and phase. A bus cycle can take 6, 8 or 12 ticks. Test `$00:8000` and `$80:8000` before and after enabling MEMSEL at `$420D` on a FastROM board. Only the eligible high-bank read should change from 8 to 6.
- Track field parity and H/V positions. A normal line takes 1,364 ticks, including a 40-tick WRAM refresh stall. The beam continues during the stall. Do not add refresh to line length. In non-interlaced NTSC, field 1 line 240 takes 1,360 ticks. VBlank begins at line 225 normally or 240 with overscan. Model dot widths and PAL/interlaced exceptions explicitly.
- Advance to observable boundaries such as a bus sample, write commit, refresh, DMA request, interrupt edge or port read. Define ordering for coincident events with tests around each edge. Keep separate latches for an interrupt source, its enable and CPU recognition. Use [MMIO registers](https://snes.nesdev.org/wiki/MMIO_registers) for read side effects and partially driven bits.

### Two-field check

Starting on field 0 with zero audio phase, the two non-interlaced NTSC fields take `262 × 1364 = 357368` and `357364` ticks. Their sum is **714732 ticks**. At nominal [SPC700 speed](https://snes.nesdev.org/wiki/S-SMP), the ratio is `1024000 × 44 / 945000000 = 5632 / 118125` sound cycles per master tick.

```text
phase += elapsedMasterTicks * 5632
cycles = floor(phase / 118125)
phase -= cycles * 118125
```

Expect **34,077 complete SPC700 cycles** and phase **24,999**. With a zero-based 32-cycle DSP divider this spans **1,064 sample periods plus 29 cycles**. Test whole fields, single ticks and irregular chunks. Use bounded deltas to keep integer arithmetic exact in JavaScript. Save both remainders. This calculation tests the nominal schedule. Physical oscillators vary.

### Catching timing errors early

| Experiment | Expected observation |
| --- | --- |
| Read status twice with an NMI flag already set, away from its transition | The first CPU read of `$4210` sees bit 7 set and acknowledges it. A debugger peek before that read leaves the bit set. |
| Change `$420D` before a pair of mirrored reads | The returned byte matches in both banks. Time spent fetching it can differ. |
| Scatter the same recorded pad inputs across different host frame rates | Latch and shift events occur at identical machine ticks. |
| Trigger an IRQ during a transfer | The flag can become pending during the stall. The CPU cannot enter the handler in the middle of a DMA byte. |

## Transfers, input and video

**DMA.** Share eight channel register sets between general DMA and HDMA. Follow the [DMA register reference](https://snes.nesdev.org/wiki/DMA_registers) for bus restrictions, transfer patterns and direct/indirect HDMA. Trace arbitration, setup, byte transfers and CPU resumption independently. For a small test, force blank, set VRAM word address zero and increment after high byte, then send four bytes in pattern 1 to B-bus address `$18`. Expect writes to `$2118, $2119, $2118, $2119` and two words in VRAM. Repeat across a source bank boundary and check the bank remains fixed. Include a zero transfer count and an HDMA collision.

**Pads.** Feed timestamped button changes into two standard controllers. Test strobe and shift reads at `$4016/$4017` alongside automatic reads enabled by `$4200`. Compare the busy bit at `$4212` and results at `$4218–$421F` before, during and after the transfer. [Controller reading](https://snes.nesdev.org/wiki/Controller_reading) describes the interval between VBlank start and automatic polling.

**PPUs.** Keep 64 KiB VRAM, 544 bytes OAM and 512 bytes CGRAM behind [timed ports](https://snes.nesdev.org/wiki/PPU_registers). Model address remapping, read buffers, write pairs, blanking restrictions and distinct PPU bus latches. Trace fetches and register sampling before batching pixels. Allow changes within a scanline. Check [object evaluation](https://snes.nesdev.org/wiki/Sprites) at 32 versus 33 objects and 34 versus 35 eight-pixel slices. Verify priority, window masks, main/sub composition, color addition and subtraction, brightness and forced blank. Retain the native 15-bit result and per-line width before applying a browser filter.

Use the [INIDISP hardware experiments](https://www.undisbeliever.net/snesdev/registers/inidisp.html) as a revision-sensitive case. Vary the timing of a forced-blank transition relative to HBlank and inspect the next line's object fetches. Record board and cartridge adapter settings. Do not generalize a revision-specific glitch to all machines.

## Sound and boot

Use Book I §3 and Appendix D alongside [SPC700 startup](https://snes.nesdev.org/wiki/Booting_the_SPC700), [S-SMP](https://snes.nesdev.org/wiki/S-SMP) and [S-DSP register timing](https://snes.nesdev.org/wiki/S-DSP_registers). The cartridge DSP-1 and the console's S-DSP are separate devices.

- Implement the SPC700 instruction set, timers and boot overlay. For the reference path, execute a locally supplied 64-byte IPL at `$FFC0–$FFFF`. Plan an independently written compatible startup path for standalone use. Keep any timing differences visible and test both paths. Exclude third-party firmware from distribution.
- Model separate inbound and outbound latches for `$2140–$2143` ↔ `$F4–$F7`. Verify the ready pair `$AA/$BB`, transfer request `$CC`, byte acknowledgements and entry into uploaded code. Have that code transform two different inputs and return the results. Test port clearing and reads just before and after a write.
- Schedule DSP register sampling, voice processing, [BRR decoding](https://snes.nesdev.org/wiki/BRR_samples), interpolation and echo RAM traffic within the sample period. Check key-on delay, loop/end flags, signed rounding, saturation, noise, envelopes and FIR history. Compare native stereo PCM before resampling or gain.
- Let the browser consume audio through an AudioWorklet. Bound the queue, flush stale output on load or suspension and pace presentation without changing the ratio of device clocks. Track underflows separately from emulation faults.

## Verification and performance

| Evidence | Use | Boundary |
| --- | --- | --- |
| Generated cartridges and scripted input | Reset probe, bus traces, graphics patterns, sound handshake and replay | Always available in a clean build |
| [SingleStepTests 65816](https://github.com/SingleStepTests/65816) and [gilyon CPU/SPC tests](https://github.com/gilyon/snes-tests) | Opcode state, address sequence and execution inside a test cartridge | Flat-memory vectors cannot establish 5A22 bus timing |
| [SNES test collection](https://gitlab.com/higan/snes-test-roms/-/tree/master), [undisbeliever tests](https://github.com/undisbeliever/snes-test-roms) and [blargg tests](https://snescentral.com/article.php?id=1115) | Target DMA, frame timing, display ports, controllers and sound | Identify each individual test, revision and expected hardware result |
| [bsnes](https://github.com/bsnes-emu/bsnes) and [snes_spc](https://github.com/blarggs-audio-libraries/snes_spc) | Compare a reduced sequence with a second implementation | Record revision, accuracy settings and clock profile. Agreement alone cannot prove physical accuracy. |
| Console capture and local gameplay | Confirm timing-sensitive behavior and transitions that matter to players | Keep physical measurements, recorded inputs and subjective play reports distinct |

**Investigating a difference.** Record profile, media fingerprint, input timestamps and cold boot or reset. Capture the first mismatch in a bounded trace containing tick, field, line, horizontal position, device, bank/PC, address, access type, value and duration. Reduce the cause to one event, add a regression and rerun neighboring cases. Report passes, known failures, unexpected failures and unavailable tests separately.

**Replay.** Include registers, RAM, open-bus values, pending interrupts, transfer position and latch state, controller shifts, clocks, active video work, sound timers and DSP history. Use a versioned checksummed format. Validate in a temporary machine. Restore live cartridge RAM for replay while keeping the newer persistent battery record safe from automatic overwrite. Rebuild derived caches and clear queued host audio.

**Optimization.** Prefer typed arrays, reusable buffers and optional tracing with no per-access allocation when disabled. Compare a simple execution path to each optimized one using the same media, inputs and clock profile. Batch only up to the next observable boundary. Measure median and 95th-percentile execution time after warm-up, worst frame and audio underruns. The NTSC average field budget is about 16.64 ms including presentation. Retain changes only when traces, native output and replay remain identical.

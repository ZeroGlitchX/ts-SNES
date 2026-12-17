# ts-SNES technical design

[Overview](../README.md) · [Implementation plan](PLAN.md) · [Hardware references](#hardware-references)

**Milestone 10 · December 16, 2026.** The same TypeScript machine runs cartridges in Node and the browser. See the [raster model](#raster-model), [sound computer](#sound-and-boot), [saves](#milestone-5-results), [DSP-1 results](#milestone-6-results), [Super FX results](#milestone-7-results), [SA-1 results](#milestone-8-results), [Cx4 results](#milestone-9-results) and [ExHiROM results](#milestone-10-results).

## Console preview

[The template](../index.html) and [styles](../styles.css) present an upright Super Famicom shell. [main.ts](../src/main.ts) draws the original Mount Fuji scene onto the 256 × 224 canvas and passes local files to [Session](../src/snes.ts). A selection receives a revision number before the read begins. A later selection or eject invalidates that number, even if the older read fails. Only a successfully constructed candidate replaces the current machine. Playback starts on selection. Pause, tab suspension, reset and eject discard host audio and pending presentations. The display filter is applied after drawing. The controller styling stays the same across all three regions.

[input.ts](../src/input.ts) merges keyboard, pointer and Player 1 gamepad masks by source. Release or cancellation clears only that source. [gamepads.ts](../src/gamepads.ts) defines the logical button bits and assignments without browser dependencies. [padSetup.ts](../src/padSetup.ts) handles both ports and persists reviewed changes under the ts-SNES storage prefix. Both port masks reach the selected machine. Only Player 1 drives the illuminated controls. A new selection inherits the current masks.

Run `npm ci`, `npm run typecheck`, `npm test` and `npm run test:browser` with Node 22 and Chrome. The [seven unit checks](../tests/gamepads.test.mjs) exercise layouts, raw inputs, port ownership, remapping and guided capture. The [browser checks](../tests/preview.mjs) use generated files and simulated pads offline. They compare the artwork in both builds, exercise both themes, check game controls, render the original scene and verify pause, simulated visibility changes, reset, failed replacement, eject and silent fallback. A button held through setup must be released before use. The [packager](../scripts/build-app.mjs) embeds the font, license, image, CSS and script into a standalone file. It does not scan local cartridge directories.

### Standby artwork and packaging

The current 256 × 224 standby WebP was exported in GIMP at 95% quality. The file is 27,282 bytes and adds 36,376 Base64 bytes to the standalone page. `npm run build` embeds it directly. Offline tests check the exact embedded bytes and decoded canvas pixels against the WebP, then compare the preview and standalone screens.

The optional [artwork build](../scripts/build-art.mjs) scales the 1341 × 1173 master PNG in Chrome, checks every decoded RGBA byte and overwrites the working WebP with a lossless version. That earlier version used 140,144 Base64 bytes, down from 2,679,748 for the master. The Milestone 7 standalone page with the GIMP export was 211,832 bytes.

The packager writes `dist/ts-SNES.html` and exposes `dist/app/index.html` via a hard link where supported, with a copy fallback. Either path can be copied as an independent offline page.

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

One DOM-independent [Snes](../src/snes.ts) instance owns all mutable machine state. Construction creates fresh memory and reads the reset vector. `reset()` reinitializes the CPU and device controls while preserving elapsed time, work RAM, cartridge RAM and PPU memories. `step()` returns the master ticks consumed by one instruction, one block-move byte, interrupt entry or a waiting cycle. `runUntil(predicate, limit)` tests after each step and raises an error on budget exhaustion. `setPad(1 | 2, mask)` changes a controller at the current machine time. `runField()` advances to the first CPU step boundary after the field counter changes and returns the latest completed picture. It retains instruction and DMA overshoot. Frame buffers are reused. Copy the active rows before retaining a picture. Keep file handles, browser time, storage, rendering filters and host audio queues outside snapshots.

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

| Module | Owns | First observation |
| --- | --- | --- |
| `snes.ts`, `timing.ts` | Assembly, master ticks, beam, pending edges and sound-clock phase | Same result in one long run and irregular steps |
| `cpu.ts` | 65C816 registers, modes, flags, opcode sequencing, bus and idle cycles | Reset fetches and width transitions |
| `bus.ts`, `cpuIo.ts` | Mapping, 128 KiB WRAM, open-bus state, access times, multiply/divide and interrupt latches | A status read can acknowledge a flag. A debugger peek cannot. |
| `cartridge.ts` | Detection, normalized identity, ROM mirroring, SRAM and optional board devices | Mapping, save bounds and unsupported-board report |
| `dsp1.ts` | Cartridge command port, word deadlines, fixed-point transforms and camera | Poll a multiplication and transfer the result into CGRAM |
| `gsu.ts` | Super FX processor, instruction cache, memory grants and pixel rows | STOP wakes the main CPU after a plotted pixel is read back |
| `sa1.ts` | Second 65C816 bus, memory arbitration, timers, interrupts, math, bit stream and DMA | A cartridge routine wakes the main CPU after writing a product to BW-RAM |
| `dma.ts` | Shared channel registers, transfer phases, HDMA tables and arbitration | CPU waits while the beam and sound continue |
| `ppu.ts`, `video.ts` | Memory ports, counters, fetch/latch state, layer priority, windows and pixel output | An HDMA write changes only the affected lines or pixels |
| `spc700.ts`, `smp.ts`, `dsp.ts` | Sound instructions, boot overlay, audio RAM, ports, timers, voices and echo | An uploaded program answers and produces known samples |
| `audio.ts` | Native PCM queue, sample rate conversion, worklet, scheduled buffers and test chime | Mute leaves DSP output and echo history unchanged |
| `cpuIo.ts` (controllers) | Strobe, latched bits, serial shifts and automatic polling | Manual and automatic reads agree on held inputs |
| `playback.ts` | Host pacing, conversion from 15-bit pixels, presentation and measurements | Browser scaling leaves native pixels unchanged |
| `state.ts` | Bounded encoding and validation of complete machine state | Exact future replay, including pending work |
| `storage.ts` | Per-game IndexedDB slots, battery transactions and the in-memory quick save | Loading a historical state preserves the stored battery record |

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

[The bus](../src/bus.ts) gives WRAM precedence at banks `$7E–$7F` and mirrors the first 8 KiB into the low system windows. It follows the [ordinary cartridge maps](https://snes.nesdev.org/wiki/Memory_map) for ROM and uses the common SRAM windows at `$70–$7D/$F0–$FF:0000–7FFF` for LoROM and `$20–$3F/$A0–$BF:6000–7FFF` for HiROM. The browser persists RAM on battery-backed boards as described in [Milestone 5](#milestone-5-results). Undriven CPU data bits retain the last bus value. Reads can acknowledge interrupts or advance memory ports, while `peek()` leaves them intact. The speed hint in a header never enables FastROM by itself.

## Reset probe

Generate a 64 KiB LoROM or HiROM image or a 6 MiB ExHiROM image with a [reset vector](https://snes.nesdev.org/wiki/CPU_vectors) pointing to `$00:8000`. In that order, the program starts at payload offsets `$0000`, `$8000` and `$408000`. The vector offsets are `$7FFC`, `$FFFC` and `$40FFFC`. Trace the little-endian vector reads and the first opcode fetch.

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

Run `npm run trace` to build and execute [the diagnostic](../scripts/trace.mjs). [The fixture](../tests/probe.mjs) creates all six inputs in memory. [The boot tests](../tests/boot.test.mjs) independently assert addresses, bytes, instruction boundaries, clocks and flags. A trace has a configurable event limit with a dropped-event count. An optional event filter keeps a long transfer from consuming space reserved for interrupt edges.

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

**Scope.** A separate local check stepped each of 75 accepted images 30,000 times. All reached that bound and 27 read the sound-port range. Nine unsupported images remained excluded. That early test covered startup only. The browser still stopped before game code at this checkpoint. Milestone 3 connected the sound clock to the S-SMP. The [PPU ports](../src/ppu.ts) cover memory access and beam latches. Active-display fetch conflicts, raster output, PAL, physical power-up phase, exact DMA sampling and resumption, interrupt races, disturbed controller reads and board-specific glitches remain open for hardware comparison. The implementation uses a four-tick read and four-tick write split for DMA and the NTSC phase in [Anomie's timing notes](https://github.com/akatsuki105/snes-docs-ja/blob/main/others/anomie/timing.txt).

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

### Raster model

[PPU ports](../src/ppu.ts) own 64 KiB of VRAM, 544 bytes of OAM and 512 bytes of CGRAM. CPU, DMA and HDMA writes use the same latches and address remapping. [Video](../src/video.ts) commits the preceding span before a display write. The timing model takes dot 22 as the first visible pixel and four master clocks per low-resolution pixel, following [Anomie’s timing notes](https://github.com/gilligan/snesdev/blob/master/docs/timing.txt). The end-of-line event finishes the remainder. VBlank publishes a complete buffer. Lines 1–224 or 1–239 map to output rows starting at zero.

- [Nintendo Book I](https://archive.org/stream/SNESDevManual/book1_djvu.txt), chapter 2 and Appendix A, describes the graphics registers and screen modes. The [background tables](https://snes.nesdev.org/wiki/Backgrounds) give bit depths and the layer order used in each mode. Tile lookup includes quadrant selection, flips, 8- and 16-pixel tiles, palette selection and [offset-per-tile](https://snes.nesdev.org/wiki/Offset-per-tile) for modes 2, 4 and 6. The renderer reuses the decoded address of the current eight-pixel row within one span.
- [Fullsnes](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm) covers Mode 7 fixed-point products, screen overflow, direct color and the shared scroll and affine latches. The renderer handles rotation, scaling, signed centers, wrapping, transparent outside pixels, tile zero and EXTBG.
- [Object evaluation](https://snes.nesdev.org/wiki/Sprites) selects up to 32 objects in rotated OAM order and fetches up to 34 eight-pixel slices in reverse order. Sprite overlap resolves before background priority. Range and time overflow latch even with OBJ display masked.
- Window masks combine two inclusive ranges for backgrounds, objects and color. Main and sub screens resolve separately before fixed/subscreen addition, subtraction, halving, clipping, brightness and forced blank. The native picture contains BGR555 words with a stride of 512 and a width per line. High resolution and pseudo-hires interleave pixels. Interlace retains the other field. Browser conversion duplicates narrow pixels only when necessary to present a mixed-width picture.

**Accuracy limits.** The renderer uses spans and a dot estimate for register effects. It does not track individual tile fetches, exact prior-line object evaluation times, active-display VRAM/OAM/CGRAM conflicts, Mode 7 multiplier activity during rendering, mid-block mosaic size transitions, all interlace and hires color-math quirks or analog video. Switching geometry mid-field is approximate. A physical PPU capture remains open.

Use the [INIDISP hardware experiments](https://www.undisbeliever.net/snesdev/registers/inidisp.html) as a revision-sensitive case. Vary the timing of a forced-blank transition relative to HBlank and inspect the next line's object fetches. Record board and cartridge adapter settings. Do not generalize a revision-specific glitch to all machines.

## Sound and boot

[Nintendo Book I §3 and Appendix D](https://archive.org/stream/SNESDevManual/book1_djvu.txt) describe the sound source, BRR format, DSP registers and shared memory. See also the [S-SMP](https://snes.nesdev.org/wiki/S-SMP), [SPC700 instruction set](https://snes.nesdev.org/wiki/SPC-700_instruction_set), [startup protocol](https://snes.nesdev.org/wiki/Booting_the_SPC700), [DSP register map](https://snes.nesdev.org/wiki/S-DSP_registers) and [Fullsnes](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm) sections on BRR pitch, interpolation coefficients and DSP memory timing. The console S-DSP and optional cartridge DSP chips are separate devices.

### Machine timing and startup

- [Timing](../src/timing.ts) drives the [S-SMP](../src/smp.ts) with the rational phase above, including during refresh and DMA. Each sound cycle services the DSP, divider edges and one [SPC700](../src/spc700.ts) bus request. The CPU yields between reads, writes and internal cycles. DSP reads see physical 64 KiB audio RAM. The SPC700 can read a 64-byte overlay at `$FFC0–$FFFF` while writes still reach RAM.
- CPU ports `$2140–$2143` mirror through `$217F` and exchange data with `$F4–$F7` through eight directional latches. `$F1` clears the input pairs independently. Timers 0 and 1 divide 8 kHz and timer 2 divides 64 kHz. A zero target divides by 256. Reading a four-bit count clears it.
- The standalone build runs an original upload program on the SPC700. It announces `$AA` and `$BB` on cycles 2,641 and 2,642. The [generated 65C816 sender](../tests/sound-probe.mjs) issues `$CC`, checks each byte acknowledgement, uploads a jump and a second block crossing a 256-byte boundary, then starts the program at `$0200`. The uploaded loop XORs inputs `$11` and `$83` with `$5A`. `npm run sound` verifies the replies `$4B` and `$D9` after 218,394 master ticks, or 10,412 complete sound cycles.
- Pass a local file with `npm run sound -- --ipl=local/boot.ipl` or supply `{ipl: bytes}` to `Snes`. The [overlay test](../tests/smp.test.mjs) runs a synthetic replacement, switches it out and checks the RAM underneath. No original IPL was supplied. The standalone sequence has its own instruction timings. Real IPL timing, sub-cycle port collisions, unusual TEST settings, power-on contents and exact timer phase still need hardware checks.

### DSP and browser audio

[The DSP](../src/dsp.ts) staggers eight voices across 32 clocks per output pair. Directory and BRR reads, pitch modulation, [Gaussian interpolation](https://snes.nesdev.org/wiki/BRR_samples), noise, [envelopes](https://snes.nesdev.org/wiki/DSP_envelopes), key events and output registers have separate phases. It processes echo through an eight-tap filter and writes left and right feedback on separate clocks. Reading sample bytes from the same RAM as the sound program makes echo overlap observable.

[AudioOutput](../src/audio.ts) embeds its AudioWorklet as a data URL for offline use. The worklet reserves space for every outstanding request of 532 native stereo frames for NTSC or 640 for PAL. It holds up to 2,048 native stereo frames (64 ms), linearly resamples with a retained fractional phase and applies volume after emulation. Starvation fills the remaining output with silence and increments an underflow counter. Stopping, hiding the page, replacing a file or ejecting discards the node and its queue. The standby chime uses a private sound machine.

Browsers restrict [AudioWorklet](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet) to secure contexts. When the worklet is missing or its module fails to load, the chime and cartridge playback both use [scheduled stereo buffers](https://developer.mozilla.org/en-US/docs/Web/API/AudioBufferSourceNode/start). The fallback converts the same 32 kHz stream at the output rate and retains interpolation state across buffers. It prepares three blocks before starting, then replaces one as each finishes. A gain node controls the queued sound. If the main thread stalls beyond the queued audio, the next buffer starts at the current audio time and the underrun counter advances.

The [browser suite](../tests/preview.mjs) serves the standalone page through an intercepted, non-loopback HTTP origin in offline desktop Chrome. The optional `--mobile` flag uses a Pixel 7 profile for this check and enables narrow layouts and multi-touch tests on both pages. It checks that the page is outside a secure context and measures the signal before the audio destination. The [generated cartridge](../tests/sound-probe.mjs) uploads a looping waveform and an SPC700 player for NTSC and PAL. The file-based checks still exercise the worklet.

[Playback](../src/playback.ts) advances whole fields on audio demand and retains surplus PCM between requests. A bounded presentation queue spreads batched updates over animation frames. If Web Audio is unavailable or waiting for user interaction, a master-tick deadline with bounded catch-up paces silent video. Mute changes only host gain. A manual pause survives a tab switch.

### Milestone 3 checks

| Check | Result |
| --- | --- |
| [SPC vectors](../scripts/spc-vectors.mjs) with [SingleStepTests revision 67d15f4](https://github.com/SingleStepTests/spc700/tree/67d15f492b2740964abd4efd1229e0ec9c342228) | 256,000 cases, 1,182,940 cycles and zero failures, including address, direction, specified data, internal waits, registers and memory |
| [DSP fixtures](../tests/dsp.test.mjs) against the accurate SPC_DSP from [snes_spc 0.9.0](https://github.com/blarggs-audio-libraries/snes_spc/tree/ec8ee2bbe30451614c1d02a83f7af1c97d497d45) | All seven cases matched native PCM, RAM and DSP registers over 4,096 stereo frames each. Coverage includes dry, echo, eight voices, ADSR, noise and pitch modulation. |
| [Queue and resampling](../tests/dsp.test.mjs) | 64, 256 and 512 frame chunks with different gains including mute preserved native dry and echo hashes. Checked 44.1 and 48 kHz output, wrap, overflow, flush and starvation. |
| [Offline Chrome](../tests/preview.mjs) | Both builds measured active output, silence on mute, resumed audio, manual stop and natural completion. |

To regenerate the DSP comparisons, initialize the reference with the RAM returned by `loopImage(options)`, load 128 zero registers, write the generated register bytes in ascending order, then run 131,072 clocks. SHA-256 covers interleaved signed 16-bit little-endian stereo before host gain, with a separate digest for RAM followed by all 128 registers. Tests keep only the expected digests. No reference implementation, game payload or external firmware is bundled.

Local 180-field startup checks produced the first nonzero stereo pair in field 89 for Super Mario World, 170 for F-Zero and 150 for Chrono Trigger (zero-based). The last case exposed a missing [PPU signed product](https://snes.nesdev.org/wiki/PPU_registers) used to clear WRAM via DMA. The [regression](../tests/smp.test.mjs) covers that use during forced blank. These checks established audio activity. Subjective sound quality and comparison to physical console output remain open.

## Milestone 4 results

### Original scene and deterministic replay

The [Mode 1 cartridge](../tests/scene.mjs) runs a 65C816 program from reset. It loads a striped background and two overlapping objects, masks a 16-pixel window and advances horizontal scroll in VBlank. HDMA writes $20 and $3F to $2132 at master ticks 358,488 and 423,960. The red component appears below the first 48 rows. The [raster tests](../tests/video.test.mjs) compare all 57,344 pixels for each of two scroll positions. Separate cases cover modes 0–7, interlace, overscan, window logic, color math, mosaic, offset columns, sprite limits and mid-line writes.

Run `npm run replay` with Node 22 and Chrome. The [runner](../scripts/replay.mjs) executes the same field-indexed inputs in Node and a minified core in offline Chrome. Each field compares the master tick, stereo pair counts and separate 32-bit hashes of active 15-bit pixels including row widths, native signed samples and machine state. The state check traverses numeric and Boolean fields and arrays including CPU registers, WRAM, SRAM, PPU memory and latches, DMA, controllers, clocks, sound RAM and DSP history. It skips the immutable ROM and the two picture buffers. These hashes check reproducibility across environments. They do not implement snapshots or establish hardware fidelity.

These hashes describe the Milestone 4 build. Adding device fields in Milestone 5 changes the state hash.

| Input | Fields compared, zero-based | Last tick | Last frame / PCM / state hashes | Result |
| --- | --- | ---: | --- | --- |
| Generated Mode 1 scene | 0–599 | 214,419,610 | 780041527 / 2009651173 / 2116945986 | 600 matches, intentionally silent |
| Local Super Mario World | 2,100–2,699 | 964,888,212 | 1315732127 / 3382404971 / 3752152433 | 600 matches, 247,005 nonzero stereo pairs |

For the second row run `npm run replay -- "roms/Super Mario World.smc"`. Both runtimes start from cold power. The first 2,100 fields navigate the menus and overworld before the measured window. The replay includes level entry, movement and jumps. Different cartridge revisions can change the recorded results.

### Local gameplay

| Cartridge | Observed sequence |
| --- | --- |
| Super Mario World | Selected a new file, reached the overworld, entered Yoshi’s Island 2, moved and jumped. In the scripted run, player coordinates changed from (72, 352) at field 2,390 to (122, 287) at 2,430 and (208, 352) at 2,500. The standalone Chrome page also reached gameplay with keyboard input and nonzero worklet output, then restarted on Reset. |
| F-Zero | Selected Grand Prix, Blue Falcon and Knight League. The Mode 7 track scrolled as the car accelerated through the start at Mute City. |
| Chrono Trigger | The HiROM game advanced from its title and battle-mode selection through character naming to the moving world scene. |
| Street Fighter II – The World Warrior | Two separately scripted pad masks selected versus mode and controlled Ryu and Ken. Both attacked. Two rounds finished and the win-loss screen appeared. |

The last three runs used the headless core. Browser tests also exercised simulated pads on both ports. No physical two-player session or listening test was performed. The four sequences establish specific checkpoints only.

In a separate startup survey, 73 of 75 accepted images drew a nonuniform picture within 360 fields and 41 emitted a nonzero stereo pair. Final Fantasy 3 and Super Castlevania 4 showed pictures on longer runs. Extending the silent cases to 2,000 fields yielded 71 images with sound. Ms. Pac-Man and the local modified Super Mario All-Stars produced sound after input. The European Super Metroid and Donkey Kong Country 2 images displayed region checks under NTSC. At this checkpoint the loader only warned about likely PAL images. [Milestone 5](#milestone-5-results) adds automatic regional timing. The nine unsupported boards in the [inspection](#milestone-1-inspection) remain excluded. No private cartridge, screenshot or sound recording is part of the tests.

### Performance and pacing

Measurements used Node 22.22.1 and headless Chrome 159.0.8154.58 on an AMD Ryzen 7 260 with Radeon 780M Graphics running Linux. The [benchmark](../scripts/bench.mjs) loads the standalone page offline, holds both pads neutral in Super Mario World and warms up for at least 120 fields. Execution measures the machine step loop. Presentation includes pixel conversion and canvas submission. The interval measures animation timestamps between displayed pictures. Percentiles and maxima use at most the last 600 observations per metric. Queue depth is native stereo frames remaining at the latest refill request. Underruns count worklet quanta starved of samples since startup.

| Chrome run | Execution p50 / p95 / max, ms | Presentation p50 / p95, ms | Interval p50 / p95, ms | Queued | Underruns | Emulated minus elapsed |
| --- | --- | --- | --- | ---: | ---: | ---: |
| Initial desktop, 10 s | 5.9 / 8.6 / 14.3 | 0.4 / 1.0 | 16.7 / 33.4 | 448 | 1,149 | −2,203.49 ms |
| Reserved refills, 10 s | 5.9 / 8.5 / 11.7 | 0.4 / 0.9 | 16.7 / 33.4 | 1,435 | 0 | −6.10 ms |
| Plus tile-row reuse and queued RGBA presentation, 10 s | 5.7 / 8.4 / 9.6 | 0.1 / 0.2 | 16.7 / 16.7 | 1,480 | 0 | +10.04 ms |
| Final desktop, 600.062 s | 6.0 / 8.9 / 10.1 | 0.1 / 0.2 | 16.7 / 16.7 | 1,452 | 0 | −0.14 ms |
| Pixel 7 viewport on desktop, 480.361 s | 5.8 / 6.8 / 9.2 | 0.1 / 0.2 | 16.7 / 16.8 | 1,515 | 0 | −1.70 ms |

The initial limit of one outstanding request starved the worklet when the host processed several quanta at once. Reserving space for all requests in flight fixed that case. [Regression tests](../tests/worklet.test.mjs) simulate 1,024-sample callbacks at 44.1 and 48 kHz. Reusing an eight-pixel tile row and converting through a 32,768-entry RGBA table reduced presentation cost. In a separate Node run over the same 600 neutral fields after 120 warm-up fields, process CPU time averaged 6.39 ms per field before the renderer optimization and 6.29 ms after. The original and optimized cores matched on the 600 gameplay fields. Small CPU changes may reflect measurement noise.

Run `npm run bench -- "roms/Super Mario World.smc" 600 desktop` to repeat the sustained test. The final run ended at field counter 36,183 including warm-up. Emulated time measured 600,061.76 ms against 600,061.90 ms of wall time. The difference at minute checkpoints ranged from −7.30 to +24.14 ms as the queue refilled. This measures pacing, not end-to-end audio latency. The desktop test completed after interrupted earlier attempts. The mobile row is the last complete checkpoint of an interrupted run on the desktop using the Pixel 7 profile. For optional testing on a phone, use `window.snesStats()` to sample time, counts, pending audio and costs on the device.


## Milestone 5 results

### Save format and persistence

[Format 1](../src/state.ts) uses a fixed 84-byte header, a payload sized from the current board and a trailing SHA-256 digest of the header and payload. Both record types identify the normalized ROM, mapping and RAM size. Snapshots also identify region, CPU/PPU revisions 2/1/3, boot program hash and typed-array byte order. The field order is explicit. Change the version whenever that order or meaning changes. Battery records contain just the cartridge RAM as payload and work across console profiles.

Loading constructs a candidate with the current cartridge and sound boot program. It validates the header, checksum, timing and picture geometry before swapping machines. Snapshots include both picture buffers, the current DMA byte pattern, HDMA latches, controller shifts, sound RAM, echo history and clock phases. The SPC700 rebuilds a suspended instruction from its starting registers and recorded bus replies without repeating external I/O. Browser playback starts with an empty host queue. The UI takes snapshots between machine steps. A bounded DMA grant also allows a test to stop after a completed byte.

[Browser storage](../src/storage.ts) uses the `progress` store in IndexedDB database `ts-snes`. Keys start with the normalized cartridge SHA-256 followed by `/battery` or `/slot/1` through `/slot/9`. F5/F8 use a single memory buffer. Each battery write checks the previous record in the same transaction to avoid overwriting another tab's changes. Restoring differing RAM protects an existing battery record for the rest of the session. A damaged record also blocks automatic writes. Eject and reopen to start from persistent RAM. See the [player instructions](../README.md#save-and-resume) for storage limits.

- [Restore tests](../tests/state.test.mjs) paused a 1,024-byte VRAM transfer after byte 137, between low and high writes. A separate capture included active HDMA, an SPC700 instruction in progress and an audible echo tail. In both cases master ticks, pixels, row widths and native samples matched for 120 fields, followed by identical serialized state. [Sound checks](../tests/smp.test.mjs) also exercise instruction recovery across all 256 SPC700 opcodes.
- Truncated, corrupt, wrong-game, wrong-version, wrong-firmware and wrong-region inputs left the current machine intact. [Offline Chrome tests](../tests/preview.mjs) covered both pages, including renamed copier-prefixed images, slot controls, stale reads, blocked storage, quick saves and preservation of newer battery data. A fresh source-only build produced identical `dist/app/index.html` and `dist/ts-SNES.html` files.
- A local A Link to the Past file survived eject, reloading the standalone page and reopening the game. A separate state returned to master tick 715,804,124 and resumed with sound.

### Save UI and format compatibility

[progress.ts](../src/progress.ts) owns the panel, shortcuts, status messages and cancellation of late slot operations. The host pauses playback while flushing the outgoing cartridge RAM and refreshes the display after a validated restore. [storage.ts](../src/storage.ts) keeps the existing IndexedDB keys. [state.ts](../src/state.ts) retains the version 1 field order. Keep the device fields and this layout in sync. A future incompatible change needs a versioned reader for existing saves.

The [compatibility test](../tests/state.test.mjs) reads two Brotli-compressed fixtures produced by the original Milestone 5 serializer after five fields of the synthetic `batteryProbe()`. They contain no private game data. A little-endian host must reproduce both records byte for byte. Version 1 rejects a snapshot if the host byte order differs.

In an isolated offline Chrome profile, the two builds loaded each other's slots at the original ticks. The battery counter survived three boots including a restore of an older slot. A separate startup check loaded and resumed snapshots in both directions for 75 accepted local images, including battery comparisons for 28. Nine unsupported images were excluded. This checks the format and early execution only.

### Regional timing and gameplay

[Country codes](https://snes.nesdev.org/wiki/ROM_header) select the console in [timing.ts](../src/timing.ts). Decimal 0 selects NTSC-J, 2–12 and 17 select PAL and the other values default to NTSC-U. Headers are hints. Core callers can override the selection with `new Snes(bytes, {region: "PAL"})`. The two NTSC profiles share timing. The console models separate chips. Revision-specific and 1CHIP behavior still needs hardware comparison.

[Timing tests](../tests/timing.test.mjs) check the [beam schedule](https://snes.nesdev.org/wiki/Timing), the PAL bit in `$213F`, both controller results and the independent audio phase. At 21,281,370 master ticks per second, a normal PAL field has 312 lines of 1,364 ticks, or 425,568 ticks. Interlace adds a line to the even field and lengthens line 311 of the odd field by four ticks. Irregular advances over one PAL second produced 1,024,000 sound cycles, 32,000 stereo sample periods and zero phase remainder.

| Profile | Local observation |
| --- | --- |
| NTSC-U | Node and offline Chrome matched 600 Super Mario World gameplay fields. The last picture and audio hashes matched Milestone 4. The expanded state hash was 1144400155. |
| NTSC-J | Mario no Super Picross reached data selection with scripted input. |
| PAL | Donkey Kong Country 2 reached the deck of Gangplank Galleon. Super Metroid reached its multilingual opening after file selection. Both previously stopped at region checks. |

The 75 accepted local headers selected 64 NTSC-U, four NTSC-J and seven PAL profiles. For all 75, a snapshot after five fields reproduced the exact serialized state immediately and after advancing both machines one more field. This checks early startup only. That run excluded the nine images unsupported in Milestone 5. A 12-second offline desktop Chrome run of PAL Donkey Kong Country 2 recorded zero audio underruns and a 9.1 ms 95th-percentile execution time.

### Super Ghouls ’n Ghosts

The local image has country code 1 (NTSC-U). Gameplay showed the status strip above an empty black playfield. A trace showed an interrupt on line 38 enabling HDMA through `$420C` with an initial line count of one. The first transfer consumed a table count as register data, misaligning the background mode and main/sub screen writes.

[DMA](../src/dma.ts) now advances the line counter first when starting mid-field with no channels enabled. For this setup, the first HBlank fetches the table count and the next sends the payload. A terminated channel stays terminated until the next initialization. See [Fullsnes, Starting HDMA midframe](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm) and [SNESdev HDMA examples](https://snes.nesdev.org/wiki/HDMA_examples). Adding a new channel alongside an active one still needs physical verification. A [generated regression](../tests/dma.test.mjs) checks the register sequence. Local gameplay checks with movement and a jump showed the graveyard, trees, terrain, sprites and enemies together. No title-specific code is involved.

## Milestone 6 results

### DSP-1 board and timing

The [cartridge decoder](../src/cartridge.ts) selects a board using the map, chipset, maker and normalized image size. The [SNESdev board overview](https://snes.nesdev.org/wiki/DSP_Expansion) and [Snes9x mapping code](https://github.com/snes9xgit/snes9x/blob/master/memmap.cpp) help distinguish DSP programs that share a header type. The Milestone 6 inspector verified reset vectors and entry bytes for 77 distinct payloads out of 84 local files. The two additions are NTSC-U DSP-1 boards. That run excluded three Super FX, two Cx4, one SA-1 and one ExHiROM image. Five of the accepted files have warnings.

| Board | Banks, including mirrors | Data (DR) | Status (SR) |
| --- | --- | --- | --- |
| LoROM through 1 MiB | `$30–3F`, `$B0–BF` | `$8000–BFFF` | `$C000–FFFF` |
| LoROM above 1 MiB | `$60–6F`, `$E0–EF` | `$0000–3FFF` | `$4000–7FFF` |
| HiROM | `$00–1F`, `$80–9F` | `$6000–6FFF` | `$7000–7FFF` |

[Nintendo Book II, DSP-1 §§3-4 and 3-5](https://floating.muncher.se/bot/manual/book2_text.pdf#page=288) gives the transfer protocol, processing clock and per-word delays. [Dsp1](../src/dsp1.ts) accepts an eight-bit command, then little-endian parameter and result words. The command and each completed word set an absolute deadline in console ticks, rounding the 7.6 MHz cycle count up using the region's master rate. RQM (bit 7) signals readiness. Bit 4 indicates a pending high byte and bit 2 indicates command mode. CPU and DMA use the same port. A debugger peek leaves the transfer unchanged.

Two timing details are provisional. A low input byte may latch up to eight master ticks before the deadline if the high byte arrives when ready. Pilotwings writes the low byte two ticks early on some multiplies. Command `$0A` produces successive four-word raster rows until the host replaces D with `$8000`. Super Mario Kart reads a word from SR and writes the echoed `$8080` back to DR. The emulator also accepts this value on a host write to D. These rules need measurement on a physical cartridge.

The command model implements signed arithmetic, reciprocal and angle interpolation, rotations, three attitude matrices, camera setup, projection, target and continuous raster output. A separate local comparison ran two sets of 25,500 commands against the [bsnes DSP-1 arithmetic implementation](https://github.com/bsnes-emu/bsnes/blob/master/bsnes/sfc/coprocessor/dsp1/dsp1emu.cpp). Both sets matched, including signed endpoints and widely separated axis magnitudes. The comparison exercised arithmetic directly, with matrix setters checked through subsequent transforms. [Generated tests](../tests/dsp1.test.mjs) cover the public bus, reset, DMA, busy polling, fixed results and both raster stop sequences. The model does not execute chip firmware, expose the internal ROM dump or distinguish every DSP-1 revision. Diagnostic responses are simplified. The separate sound DSP is unchanged.

### Saves and local runs

[Format 2](../src/state.ts) adds 174 bytes to DSP-1 snapshots for command state, the data latch, timing deadline, input and output words, matrices and camera. Base console snapshots and all battery records retain format 1. The original Milestone 5 fixtures still round-trip byte for byte. The tests cover snapshots halfway through a word and while the next raster row is busy.

Local checks reached the first light-plane lesson in Pilotwings and a 50 cc Mushroom Cup race in Super Mario Kart. Inputs banked the plane and accelerated and steered the kart. Both games produced stereo audio. The [replay script](../scripts/replay.mjs) compared every field across Node 22 and offline Chrome 159 using the same cold boot and button sequence.

| NTSC-U cartridge | Fields | Last master tick | Last picture / audio / state hashes | Nonzero stereo pairs |
| --- | --- | ---: | --- | ---: |
| Pilotwings, LoROM | 1,550–2,149 | 768,337,088 | 2149115341 / 1799151857 / 2947659163 | 319,451 |
| Super Mario Kart, HiROM | 2,100–2,699 | 964,888,378 | 3445749752 / 175881773 / 4195453103 | 319,473 |

To reproduce with matching local images, run the following commands.

```sh
npm run replay -- "roms/Pilotwings.smc" pilotwings
npm run replay -- "roms/Super Mario Kart.smc" kart
```

Snapshots after 1,695 and 2,450 fields respectively restored on the corresponding images with copier prefixes removed. Each matched the uninterrupted machine for 120 more fields of video, audio and master time and produced identical final snapshot bytes. Super Mario Kart also passed a separate battery round trip.

In a fresh offline Chrome profile, both games reloaded slot 6 at the saved master tick after a page reload and resumed play. Over separate 600-field windows in the standalone desktop page, Pilotwings took 5.5 ms median and 8 ms at the 95th percentile per field. Super Mario Kart took 6 ms and 9 ms respectively. Both recorded zero audio underruns during those windows. These short checks do not establish sustained mobile performance.

## Milestone 7 results

### Super FX boards and timing

The [cartridge decoder](../src/cartridge.ts) accepts LoROM map byte `$20` with types `$13`, `$14`, `$15` and `$1A` up to 2 MiB. The extended header (maker `$33`) gives the expansion RAM size at `$FFBD`. Codes 5–7 select 32, 64 or 128 KiB. Older headers default to 32 KiB. Types `$15` and `$1A` persist this RAM on battery. Layouts with separate CPU backup RAM at `$FFD8` are unsupported. The [inspector](../scripts/inspect.mjs) verified reset vectors and entry bytes for 80 distinct payloads in 84 local files, up from 77 in Milestone 6. Five had warnings. The four remaining files require Cx4 (two), SA-1 or ExHiROM.

[Nintendo Book II, section 2, chapters 3–9](https://floating.muncher.se/bot/manual/book2_text.pdf) describes GSU programming, registers, instruction timing and graphics. [fullSNES](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm), [SnesLab](https://www.sneslab.net/wiki/GSU) and the [ares Super FX implementation](https://github.com/ares-emulator/ares/tree/master/ares/sfc/coprocessor/superfx) provide additional detail on mapping, bus ownership and the instruction pipeline.

- In banks `$00–3F` and `$80–BF`, the CPU sees GSU ports at `$3000–34FF`, the first 8 KiB of shared RAM at `$6000–7FFF` and LoROM at `$8000–FFFF`. Banks `$40–5F` and `$C0–DF` map ROM linearly. Banks `$70–71` and `$F0–F1` map shared RAM.
- The [GSU](../src/gsu.ts) advances on the [master clock](../src/timing.ts), including DMA, memory refresh and CPU waits. R15's high byte starts execution. SCMR grants ROM and RAM separately. While the GSU owns ROM, the CPU reads a fixed vector pattern. While it owns RAM, CPU reads return open bus and writes have no effect. STOP can interrupt the CPU. Reading `$3031` acknowledges only the GSU interrupt.
- The pipeline prefetches a byte before executing a branch, so the following instruction runs in the delay slot. The 512-byte cache holds 32 lines. A cached byte costs two master ticks at normal speed or one at high speed. An external byte costs six or five ticks respectively. R14 initiates a buffered ROM read. A word store queues the low byte at the requested address and the high byte at the other address in the same aligned word.
- PLOT buffers two rows of eight pixels. A partial row preserves untouched bits in each plane. RPIX flushes both rows before reading RAM. Tests exercise transparency, dithering, 2/4/8-bit planes, screen heights of 128, 160 and 192 pixels and object tile order.

**Accuracy limits.** All boards currently report version 4. The model charges transfer time for cache fills and pixel writeback but commits a line or row as a group. Changing ownership partway through a transfer may differ on a physical cartridge. Chip revisions, bus timing and these transitions still need hardware measurements.

### Processor and save checks

The [generated tests](../tests/gsu.test.mjs) include a cartridge that uploads a GSU program to RAM, waits on the 65C816, then displays the pixel value returned by the GSU after its STOP interrupt. A separate local comparison exercised 16,384 deterministic cases across all 256 opcode bytes and four ALT settings against the [ares instruction implementation](https://github.com/ares-emulator/ares/blob/master/ares/component/processor/gsu/instructions.cpp). Registers, arithmetic flags, bank selection and RAM transfer data agreed. That comparison used simulated memory and pixel operations and excluded timing.

[Snapshot format 3](../src/state.ts) applies only to Super FX slots. It preserves the register latch, instruction pipeline, cache, pending transfers, partial pixel rows and shared RAM. Ordinary slots and all battery records keep format 1. DSP-1 slots keep format 2.

### Super FX gameplay checks

Local NTSC-U checks reached interactive training in Star Fox, acceleration and steering in a Stunt Race FX race, and walking and jumping in the Yoshi’s Island tutorial. Node 22.22.1 and offline Chrome 159.0.8154.58 agreed on all 600 fields per game. Each row gives the final field's hashes and the number of nonzero stereo pairs over the whole interval.

| Game | Fields | Final master tick | Video / audio / state | Nonzero pairs |
| --- | ---: | ---: | --- | ---: |
| Star Fox | 1,500–2,099 | 750,468,616 | 1368823683 / 2610484254 / 117273620 | 319,449 |
| Stunt Race FX | 2,500–3,099 | 1,108,192,596 | 3484717391 / 1651296328 / 2790397673 | 319,467 |
| Yoshi’s Island | 4,500–5,099 | 1,823,281,346 | 4216171351 / 661750998 / 2850482759 | 319,473 |

```sh
npm run replay -- "roms/Star Fox.smc" starfox
npm run replay -- "roms/Stunt Race FX.smc" stunt
npm run replay -- "roms/Yoshi's Island.smc" yoshi
```

Separate saves taken with the GSU running at fields 1,502, 2,501 and 4,500 restored on images without the copier prefix. Each matched the uninterrupted machine for the remaining fields of video, audio and master time, down to the final snapshot bytes. Both battery-backed games also passed a battery round trip. Super Mario World and Super Mario Kart reproduced their prior 600-field results.

In desktop Chrome with a Pixel 7 viewport, the standalone page ran 601 Star Fox training fields at 1.001× speed with zero audio underruns. Field time was 8.1 ms median and 10.1 ms at the 95th percentile. After a full reload, slot 5 resumed from master tick 752,271,700. Physical phone performance and full playthroughs remain unverified.

## Milestone 8 results

### SA-1 cartridge and clocks

The [cartridge decoder](../src/cartridge.ts) recognizes [SA-1 headers](https://wiki.superfamicom.org/sa-1) at the LoROM location with map byte `$23` and type `$34` or `$35`. The latter has battery-backed BW-RAM. The supported layout has up to 8 MiB of ROM and 2–256 KiB of BW-RAM. The header determines the board independently of the filename.

[Nintendo Book II, section 1](https://floating.muncher.se/bot/manual/book2_text.pdf#page=16) describes the shared buses, register ownership, interrupts and wait cycles in chapters 2–5. The [SA-1](../src/sa1.ts) runs a second instance of the [65C816 core](../src/cpu.ts). Each processor has its own registers, stack, interrupts and bus. The host starts the cartridge CPU by programming `$2203–04` and releasing reset at `$2200`. Messages and interrupt flags travel in both directions. The host can also redirect its native NMI and IRQ vectors.

- The cartridge advances during main CPU work, DMA, refresh and waits. An internal cycle takes two master ticks. BW-RAM costs four. Access to a device in use by the host adds a wait. Jumps and taken branches to odd ROM addresses account for discarded prefetch data.
- Each CPU sees 2 KiB of I-RAM at `$3000–37FF` with separate page write masks. The SA-1 also sees this memory at `$0000–07FF`. The two `$6000–7FFF` windows can select different BW-RAM pages. Bitmap accesses address individual 2- or 4-bit pixels. Four Super MMC registers select 1 MiB ROM regions for the linear banks and optionally for the corresponding half banks.
- The H/V and linear timers latch both counts on a low H read. Multiplication and division take five SA-1 cycles. Signed 40-bit accumulation takes six. The variable-length data port supports manual shifts and automatic advance on high-byte reads. The [SnesLab hardware tests](https://sneslab.net/wiki/SA-1_Hardware_Behavior) inform the zero-divisor result, even ROM bit-stream start and open-bus behavior. The [ares implementation](https://github.com/ares-emulator/ares/tree/master/ares/sfc/coprocessor/sa1) provided a cross-check for bank projection, BW-RAM protection and planar conversion.
- [Normal DMA](https://www.backoldgaming.com/data/medias/files/documents/book2.pdf#page=88) transfers a byte in two master ticks from ROM to I-RAM or four for routes involving BW-RAM before contention. CPU priority permits concurrent execution during transfers between the RAMs. Completion sets the cartridge DMA interrupt flag. Type 1 character conversion exposes tiles from packed BW-RAM to host DMA. Type 2 accepts successive rows of eight pixels in the bitmap registers.

**Limits.** The scheduler executes complete cartridge CPU instructions and queues writes until their bus times. Reads within the last instruction can run ahead of the host. Wait penalties, concurrent DMA arbitration, character conversion buffering and reads during an unfinished calculation still need physical comparison. Conversion happens a tile or row at a time. Only the NTSC-U Super Mario RPG image was exercised as a local SA-1 game.

### SA-1 tests and saves

The [generated tests](../tests/sa1.test.mjs) include a 65C816 program that uploads a routine, releases the cartridge CPU and waits. The SA-1 multiplies 3 by 7, writes 21 to BW-RAM and interrupts the main CPU. The interrupt handler acknowledges the request and uses the result for the backdrop. Other cases exercise both directions of interrupt delivery, timer latches, ROM projections, protected memory, packed pixels, bit reads, arithmetic, all four valid DMA routes and both conversion modes.

[Snapshot format 4](../src/state.ts) applies only to SA-1 slots. It preserves both CPUs, I-RAM and BW-RAM, clock offsets, pending write strobes, register latches, math, bit position and partial transfers. The other boards retain their slot layouts. Battery records remain format 1. A regression compares the complete save after 2,000 ticks in one advance with the same interval split into three- and seven-tick advances.

### Super Mario RPG gameplay

Run `npm run replay -- "roms/Super Mario RPG.smc" rpg` with the matching local image. The input sequence starts a new file, enters a name, moves through Bowser’s Keep, selects an attack in the first Terrapin battle and returns to the hallway. The 600 replay steps cover indices 5,650–6,249. These are calls to `runField()` from reset. Long startup DMA transfers can cross multiple field boundaries during a single main CPU step.

Node 22.22.1 and offline Chrome 159.0.8154.58 agreed on video, audio, clock and machine state at every step. The last master tick was 2,234,966,972. The final video, audio and state hashes were 1009608036 / 1318656938 / 2743598836. The interval contained 319,474 nonzero stereo pairs. A separate run restored a 1,284,455-byte slot at step 5,650 on the matching copier-prefixed cartridge. All 600 subsequent pictures, stereo samples and master times matched uninterrupted execution. The final snapshots matched byte for byte and the 32 KiB battery payload survived a separate round trip.

In an isolated offline desktop Chrome profile, the standalone page ran 601 fields around the first battle at 1.001× speed with zero audio underruns. The final 600 execution times had a median of 8.4 ms and a 95th percentile of 10.2 ms. After a page reload, slot 6 restored at master tick 2,241,756,928 and resumed.

The previous 600-step results for Super Mario World, Super Mario Kart and Star Fox were unchanged. The local inspector verified reset vectors and entry bytes for 81 distinct payloads in 84 files. The remaining images require Cx4 (two) and ExHiROM (one). Five accepted files retained header warnings. A separate 600-step comparison of the two local Super Mario All-Stars files and Donkey Kong Country against Milestone 7 reproduced each file’s video, audio, time and final snapshot.

## Milestone 9 results

### Capcom Cx4

The [loader](../src/cartridge.ts) checks the LoROM header at `$7FC0` after copier prefix removal. The supported layout has map byte `$20`, cartridge type `$F3`, extended header marker `$33`, custom subtype `$10`, at most 2 MiB of ROM and no external RAM. The chip’s 3 KiB of working RAM is internal. The filename and title play no part in detection.

I found no public manufacturer instruction manual for this chip. The [Super Famicom Development Wiki](https://wiki.superfamicom.org/capcom-cx4-hitachi-hg51b169) covers the HG51B169 and its host interface. The Capcom CX4 sections of [Fullsnes](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm) document the cartridge layout, math tables, instruction encodings and command entry points. The [ares HG51B core](https://github.com/ares-emulator/ares/tree/master/ares/component/processor/hg51b) and [SNES cartridge interface](https://github.com/ares-emulator/ares/tree/master/ares/sfc/coprocessor/hitachidsp) helped resolve register aliases, cache behavior, flags and IRQ acknowledgment.

The [Cx4 core](../src/cx4.ts) executes 16-bit instructions from the loaded cartridge. A write to `$7F4F` starts execution at the requested word in the selected program bank. The host can poll bit 6 of `$7F5E`. The same interpreter runs the cartridge’s own startup checks, OAM builder, geometry and graphics routines.

- A 20 MHz oscillator advances by an integer ratio to SNES master time. The core keeps the remaining fraction across calls, including idle periods. It has a 24-bit accumulator, signed 48-bit product, 16 general registers, an eight-level return stack and two 256-word program cache pages.
- The host can access internal RAM at `$6000–6BFF` and `$7000–7BFF` in the system banks. Cache loads, DMA and external accesses take ownership of the ROM bus. During that interval host ROM reads see open bus except for the mapped register and vector window at `$00:FFC0–FFFF` and its mirrors.
- The emulator computes the reciprocal, square root, sine, arcsine, tangent and cosine tables once on demand. A generated Cx4 program reads all 1,024 words through the data ROM instructions and writes them to RAM in little-endian order. The 3,072 bytes match [higan’s published SHA-256](https://higan.readthedocs.io/en/v104/guides/import/). No chip dump or game code ships with the emulator.

**Limits** — The timing of simultaneous host and coprocessor accesses, page transitions, zero wait states and interrupt edges still needs physical measurements. Unknown instruction encodings currently act as no-ops. Subtraction overflow follows the ares model. The ROM configuration bit is readable and writable, with no simulation of separate chip enables. The local game tests cover two NTSC-U opening stages. Later bosses and wireframe effects remain unverified.

### Cx4 tests and saves

The [generated tests](../tests/cx4.test.mjs) include a host program that moves its polling loop into WRAM while the Cx4 fetches a page, multiplies 3 by 7 and supplies the backdrop color. Another program rotates (4, 10) by 45 degrees and stores the signed integer coordinates (−5, 9) in shared RAM. Additional cases cover register mirrors, branches, page locks, aborts, IRQs, delayed reads, suspension, DMA and split clock advances.

[Snapshot format 5](../src/state.ts) applies only to Cx4 slots. It includes the running program, partially filled cache pages, stack, RAM, registers, pending bus transactions, interrupts and fractional clock phase. The generated math tables are immutable and excluded. Other boards keep their existing slot and battery versions.

### Mega Man X2 and X3 gameplay

Run these [input sequences](../scripts/replay.mjs) with matching local cartridges.

```sh
npm run replay -- "roms/Mega Man X2.smc" x2
npm run replay -- "roms/Mega Man X3.smc" x3
```

The input starts each game, then runs, jumps and fires. X2 entered the factory. X3 advanced from the opening dialogue to the first enemies. Independent calls to each cartridge’s own Cx4 code at base `$02:8000` returned −84 for −12 × 7 (page 2, PC `$25`), 5 for the length of (3, 4) (page 2, PC `$15`) and 289 for the square of −17 (page 14, PC `$54`).

Node 22.22.1 and offline Chrome 159.0.8154.58 matched video, audio, master time and state at every step of both 600-step intervals. Each interval contained 319,474 nonzero stereo pairs.

| Game | Replay indices | Final master tick | Video hash | Audio hash | State hash |
| --- | --- | ---: | ---: | ---: | ---: |
| Mega Man X2 | 2,230–2,829 | 1,011,345,808 | 945860162 | 931008185 | 693095839 |
| Mega Man X3 | 3,300–3,899 | 1,393,727,490 | 3542611374 | 2255344400 | 221366683 |

A separate restore test saved 1,253,675 bytes at the start of each interval, then added a copier header to X2 and removed one from X3 in memory. All 600 subsequent pictures, stereo samples and master times matched uninterrupted execution for each game. Both final snapshots matched byte for byte.

In separate 600-field gameplay intervals on an AMD Ryzen 7 260, the offline desktop page ran at 1.0001× (X2) and 0.9982× (X3) with zero audio underruns. Median execution times at the end of those runs were 5.9 and 6.2 ms. The 95th percentiles were 7.2 and 8.0 ms. After a page reload in an isolated profile, slot 6 restored X2 at master tick 1,012,417,888 and X3 at 1,394,799,514. Both resumed.

The Super Mario RPG replay preserved its Milestone 8 hashes. The [inspector](../scripts/inspect.mjs) verified reset vectors and entry bytes for 82 distinct payloads in 83 local files. Three accepted images carry header warnings. Tales of Phantasia requires ExHiROM mapping.

The current copies of Super Mario All-Stars and Donkey Kong Country (USA, Rev 2) pass the checksum and map checks in both Milestone 8 and Milestone 9. The latter has map byte `$31`. For each image, the first 600 steps produced matching pictures, stereo samples, master times and final snapshots across these two builds. The warning rules are unchanged.

## Milestone 10 results

### Mode 25 ROM and SRAM

[Nintendo Book I](https://archive.org/stream/SNESDevManual/book1_djvu.txt), §1-2 and Figure 2-21-4, places Mode 25 registration data at `$40FFB0–40FFDF`. The [loader](../src/cartridge.ts) checks the title at `$40FFC0`, accepts map bytes `$25` and `$35`, and reads the reset vector from `$40FFFC`. Offsets refer to the payload after removal of an optional 512-byte copier prefix. These boards use the normal CPU and DMA buses and have no additional processor. Add-ons such as S-RTC remain unsupported.

The [SNESdev map](https://snes.nesdev.org/wiki/ExHiROM) describes inverted address line A23. [SNES Central’s SHVC-LJ3M board entry](https://snescentral.com/pcbboards.php?chip=SHVC-LJ3M-01) and the [Fullsnes HiROM tables](https://patrickjohnston.org/ASM/ROM%20data/snestek.htm) identify the save RAM window used by Tales of Phantasia.

| CPU addresses | Backing storage |
| --- | --- |
| `$C0–FF:0000–FFFF` and `$80–BF:8000–FFFF` | First 4 MiB of ROM, with only the upper halves visible in system banks |
| `$40–7D:0000–FFFF` and `$00–3F:8000–FFFF` | Remaining ROM from offset `$400000`, including the bank-zero header and vectors |
| `$80–BF:6000–7FFF` | Cartridge RAM, mirrored at the physical RAM size |
| `$7E–7F:0000–FFFF` | Console WRAM, with priority over cartridge space |

A 6 MiB file has a 4 MiB region followed by a 2 MiB region that appears twice in the address space and the checksum. The existing mirror function handles both chip sizes without padding the file. FastROM access still requires the CPU to enable high-bank speed through `$420D`.

The [generated map tests](../tests/cartridge.test.mjs) exercise 5, 6 and 8 MiB layouts, a duplicated header, ROM mirrors, WRAM, SRAM, open bus and timing. [All six reset traces](#reset-probe) match. A [generated cartridge](../tests/probe.mjs) calls the first ROM from the second, reads the last byte of the first and adds a mirrored byte twice. It writes 21 to SRAM and reads it back through another bank to set the backdrop. The [save test](../tests/state.test.mjs) resumes this program inside the call. Format 1 retains mapping IDs 0 and 1 for LoROM and HiROM and assigns 2 to ExHiROM for slots and batteries.

### Tales of Phantasia gameplay

The local DeJap English translation has a 512-byte copier prefix, a 6 MiB payload, map byte `$35`, NTSC-J timing, 8 KiB of battery RAM and reset address `$00:F01A`. Its header has an invalid checksum pair and the stored checksum differs from the mirrored sum. Both warnings remain visible. The emulator leaves the payload intact.

- Run `npm run replay -- "roms/Tales of Phantasia.smc" phantasia` with the matching translation. The [replay](../scripts/replay.mjs) starts a game, accepts the default name and covers indices 2,740–3,339 of the opening battle. Node 22.22.1 and offline Chrome 159.0.8154.58 agreed on video, audio, master time and state at all 600 steps. The last tick was 1,196,104,004. Final hashes were 3716168708 / 2232060581 / 1912965467 for video, audio and state. The interval contained 319,474 nonzero stereo pairs.
- A longer input run crossed the town bridge, passed the gate and reached the world map. A 1,257,403-byte snapshot from the town at master tick 5,899,040,568 loaded on the same image without its copier prefix. The next 600 steps matched across both copies for geometry, pixels, audio samples and time. The final snapshots were byte-identical. An in-game save in the first file survived a separate battery transfer and a cold boot through Continue.
- An isolated offline desktop Chrome profile started from the world map menu using a local snapshot. Saving through the game, reloading the page and choosing Continue returned to the world map. Over 601 fields the standalone page ran at 1.002× speed with zero audio underruns. The reported median and 95th percentile execution times were 5.7 and 7.9 ms. After another reload, emulator slot 6 resumed from tick 683,641,168.
- The inspector verified reset vectors and entry bytes for 99 distinct images in 99 local files, five with warnings. For Chrono Trigger, Super Mario World and Mega Man X2, the first 600 steps matched Milestone 9 for video, audio, master times and final snapshots.

**Limits** — This verifies an English translation through the first world map. The original Japanese release, full playthrough, physical cartridge timing and alternate board wiring remain unverified. A successful reset-vector check alone does not establish gameplay compatibility.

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

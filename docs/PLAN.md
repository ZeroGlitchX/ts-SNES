# ts-SNES implementation plan

[Overview](../README.md) · [Technical design](TECHNICAL.md) · [Hardware references](TECHNICAL.md#hardware-references)

**[Release v1.0.0](https://github.com/ZeroGlitchX/ts-SNES/releases/tag/v1.0.0) · Milestones 0–10 complete, December 16, 2026.** The [console](../index.html) runs standard ExHiROM cartridges. See the [Tales of Phantasia gameplay and save checks](TECHNICAL.md#milestone-10-results). Use desktop browsers for milestone checks. Phone layouts, touch controls and on-device playback are optional follow-ups.

## First playable target

Start with a North American NTSC console using separate CPU and PPU chips, revision IDs 2/1/3, standard controllers, LoROM and HiROM, with and without battery RAM. Start at 256 × 224, preserve the hardware's field timing and produce stereo sound from the emulated audio processor. Treat region, chip revision and cartridge wiring as separate choices.

Use **Super Mario World** for the first local playthrough. From cold power-on, reach the title, start a file, move, jump, enter a level and cross a scene boundary with continuous sound. Check reset separately, then replay from the same initial state. Use **F-Zero** to check Mode 7 and **Chrono Trigger** to exercise HiROM, FastROM and saves. Generated programs remain the reproducible tests for every step.

## Milestones

### 0. Establish the console and project layout

- [x] Protect local cartridges, firmware, saves, traces, dependencies and output before any Git staging. Check mixed-case extensions and the whole `roms/` directory. Keep the project independent of the other checkouts.
- [x] Use one upright shell on phones and desktops. Use the Super Famicom’s light grey plastic, a charcoal screen recess, blue X, green Y, red A, yellow B, a beveled D-pad and reachable L/R shoulder controls. Put X above, A right, B below and Y left. Give Select and Start their own buttons. Use original 16-bit standby artwork.
- [x] Show a 512 × 448 viewport at desktop size when space permits. Keep the panel beside the console on wide screens and below on phones. Include light/dark page themes, Pixel/Smooth/CRT, file selection and drop, volume, Mute, Pause, Reset, Eject, State and Controls. Disable actions that need a running machine.
- [x] Support simultaneous touch and keyboard feedback plus **Gamepad → Set up** for two ports. Include automatic or pinned assignment, direction axes, a live input monitor, guided remapping, restore defaults, Apply and Cancel. Default to physical positions and let players choose label matching. Test 8BitDo and Xbox layouts explicitly.

**Verified** — The [console preview](console.png) runs from the development page and standalone HTML. Both themes passed Chrome layout checks at 1440 × 900, 1280 × 720, 1024 × 768, 870 × 720, 768 × 1024, 390 × 844 and 320 × 640. At 1440 × 900 the viewport measures 512 × 448. Checks included keyboard focus, simulated multi-touch diagonals with B, Y and R, cancellation, remapping, two ports, reconnect, file replacement, display settings and eject. See [reproduction steps](TECHNICAL.md#console-preview). The automated tests simulated 8BitDo and Xbox controllers. The user also confirmed successful hands-on checks with Xbox and zBuffalo SNES controllers.

### 1. Boot a generated cartridge in Node

- [x] Set up a locked Node 22 build, strict TypeScript targeting ES2022, Node tests and a separate type check without DOM libraries. Keep the browser preview usable.
- [x] Parse raw and copier-prefixed images, record candidate scores and compute a normalized identity. Test missing headers, two possible maps, non-power-of-two sizes and an unsupported board. Reject an invalid replacement without losing the running session.
- [x] Implement the 24-bit bus, WRAM and mirrors, vector reads, the first 65C816 instructions and the trace recorder. Stop with a bounded diagnostic on an unimplemented instruction.

**Verified** — A clean Node 22 install with no local games passed both type checks and 26 tests. `npm run trace` matched all four [reset probes](TECHNICAL.md#reset-probe) through the first branch, with equal normalized hashes within each mapping. Each run wrote `34 12 5A` at `$7E:0000` in 252 master ticks starting at the first vector read. Chrome checked both pages offline, including a late read after eject and a failed replacement.

**Local inspection** — `npm run inspect` verified reset vectors and entry bytes in 75 of 84 files. The remaining nine require additional mapping or cartridge hardware. [Inspection details](TECHNICAL.md#milestone-1-inspection) separate header warnings from unsupported boards. No game instructions were executed during the survey.

### 2. Establish timing, interrupts and transfers

- [x] Complete the 65C816 instruction set, including native and emulation modes, variable widths, decimal arithmetic, bank wrapping, block moves, interrupt entry, WAI and STP. Compare bus cycles as well as final CPU state.
- [x] Add the [master clock and beam counters](TECHNICAL.md#timing-contract), memory speed selection, refresh stalls, arithmetic unit, VBlank NMI, H/V IRQ and manual and automatic controller reads. Keep cold power and reset distinct.
- [x] Implement all eight DMA channels and HDMA using the live bus and PPU ports. Check transfer patterns, address wrapping, startup overhead, channel priority and collisions.

**Exit check** — Match the two-field clock total. Demonstrate a FastROM access changing duration while the low-bank mirror stays slow. Check a transfer over a bank boundary, an interrupt pending during DMA and a controller read around the busy interval. Record the first divergent tick on failure.

**Verified** — The [CPU comparison and timing probes](TECHNICAL.md#milestone-2-results) passed. The two fields took 714,732 master ticks. A native-mode probe exercised DMA, NMI, both automatic controller results and RTI. At this checkpoint the browser still stopped at reset.

### 3. Bring up the sound computer

- [x] Implement the S-SMP, SPC700, timers, 64 KiB of audio RAM and directional ports. Complete an upload and execute a changing challenge/response before relying on a game to boot.
- [x] Add eight S-DSP voices, BRR decoding, interpolation, envelope control, pitch modulation, noise, stereo mixing and echo. Check access order against shared audio RAM.
- [x] Run the sound clock independently. Route native samples through a bounded browser queue and resampler. Mute must leave the emulated audio processor running.

**Exit check** — Pass the [clock accumulator](TECHNICAL.md#timing-contract) and [sound upload](TECHNICAL.md#sound-and-boot) checks. Compare native stereo samples for a generated looping sound with and without echo. Repeat with different host buffer sizes and audio muted.

**Verified** — The [sound computer checks](TECHNICAL.md#sound-and-boot) passed the two-block upload and changing response, 256,000 instruction vectors and seven DSP comparisons. Both browser builds played the generated chime offline. Three local targets produced nonzero stereo samples in headless runs. Hardware capture and a comparison with an original IPL remain open.

### 4. Render and play

- [x] First render an original Mode 1 scene with a scrolling tile layer, overlapping objects, a window and an HDMA color change. Compare native pixels and line events before browser filtering.
- [x] Add Mode 7 transforms, windows, priority, color math and timed writes. Complete modes 0–7, mosaic, offset-per-tile, high resolution, overscan and interlace in independently reported tests.
- [x] Wire the same machine into the browser. Run the first playable sequence, an F-Zero race start, a HiROM scene change and a two-pad round in Street Fighter II. Check pause, resume, reset, tab suspension and eject.
- [x] Measure execution and presentation separately. Record CPU time, frame-time percentiles, queued audio and underruns for the same input before and after optimizations.

**Exit check** — Verify the first playable sequence with movement and sound. Repeat 600 recorded fields in Node and the browser with identical native frame, sample and state hashes. Check ten minutes of foreground playback for drift and underruns on a named desktop and browser. List missing effects or speed shortfalls explicitly.

**Verified** — The [Mode 1 probe](../tests/scene.mjs) and [raster tests](../tests/video.test.mjs) passed. The four local sequences reached gameplay or a scene change. Node and Chrome matched both 600-field replays. See the [timing and compatibility notes](TECHNICAL.md#milestone-4-results) for the worklet fix and the ten-minute desktop run.

### 5. Protect progress and prepare an offline build

- [x] Persist battery RAM separately from snapshots. Provide nine per-game IndexedDB slots, Shift+1–9 to save, 1–9 to load and session-only F5/F8 quick save/load. Test blocked storage and stale asynchronous operations.
- [x] Validate version, profile, game identity, size and checksum before loading. Preserve newer battery data when loading a historical snapshot. Test a renamed image and its raw/copier equivalents.
- [x] Verify both NTSC regions and PAL timing with appropriate inputs. Keep revision-specific differences and unsupported cartridges visible. Document the tested combinations.
- [x] Package `dist/app/index.html` as the single-file `ts-SNES.html` with CSS, original artwork, fonts, notices, code and audio worklet. Document actual build commands, controls and remaining limits.

**Exit check** — Restore during a transfer and an echo tail, then compare the next 120 fields exactly. Reject truncated, wrong-game and wrong-profile saves without changing the session. Confirm in-game progress through power-off and reload. Build in a clean checkout with no private media and play the generated test offline.

**Verified** — Both 120-field restores matched. A local A Link to the Past file survived eject and a full page reload. Generated tests checked invalid saves, copier headers, blocked storage and stale operations. Both pages passed offline Chrome checks from a fresh source-only build. See [Milestone 5 results](TECHNICAL.md#milestone-5-results) for the regional tests and the Super Ghouls ’n Ghosts graphics fix.

### 6. Run DSP-1 cartridges

- [x] Decode the DSP-1 board from the cartridge header. Map both LoROM layouts and HiROM, including mirrored ports and battery RAM. Reject other DSP programs separately.
- [x] Implement command framing, status polling, timed word transfers and signed fixed-point math. Test the camera, continuous raster output, three matrices and DMA with generated inputs.
- [x] Preserve in-flight transfers and camera state in snapshots. Keep existing base-console slots and all battery records compatible.
- [x] Enter the first Pilotwings flying lesson and a Super Mario Kart race. Compare 600 gameplay fields per game in Node and offline Chrome and verify 120 fields after a restore.

**Verified** — The [DSP-1 tests](../tests/dsp1.test.mjs) and [local gameplay checks](TECHNICAL.md#milestone-6-results) passed. The inspector verified 77 of 84 local reset vectors, up from 75. The command model still needs physical timing measurements.

### 7. Run Super FX cartridges

- [x] Decode LoROM boards with expansion RAM. Grant ROM and RAM separately to the GSU, preserve CPU interrupt vectors during contention and acknowledge the completion IRQ.
- [x] Run GSU code from ROM, RAM and the instruction cache. Include the prefetched byte, delay slots, alternate instructions, buffered memory and both clock settings.
- [x] Plot and read planar pixels, including masked writes, dithering and object layouts. Check the result with a generated cartridge whose main CPU waits for the GSU.
- [x] Preserve in-flight execution, shared RAM and partial pixel rows in snapshots. Replay 600 fields each of Star Fox, Stunt Race FX and Yoshi’s Island on Node and offline Chrome.

**Verified** — The [generated tests](../tests/gsu.test.mjs) and [gameplay checks](TECHNICAL.md#milestone-7-results) passed. The inspector verified reset and entry bytes for 80 of 84 local images. Hardware comparisons of access timing and revision differences remain open.

### 8. Run SA-1 cartridges

- [x] Reuse the 65C816 core for the second processor. Check reset release, shared memory, write protection, bank switching, wait cycles and interrupt delivery.
- [x] Implement arithmetic, bit-stream reads, timers, normal DMA, bitmap windows and both character conversion modes.
- [x] Save and restore both CPUs and transfers in progress. Preserve the other boards’ save formats.
- [x] Start a new file in Super Mario RPG, enter Bowser’s Keep, finish a battle and replay the sequence in Node and desktop Chrome.

**Verified** — The [SA-1 tests](../tests/sa1.test.mjs) and [gameplay checks](TECHNICAL.md#super-mario-rpg-gameplay) passed. The inspector verified 81 of 84 local reset vectors and entry bytes. Hardware comparison of simultaneous accesses and conversion timing remains open.

### 9. Run Cx4 cartridges

- [x] Detect the extended header and run the cartridge’s HG51B instructions at 20 MHz. Generate the internal math tables and verify their SHA-256.
- [x] Exercise shared RAM, cache loads, DMA, interrupt signaling and coordinate rotation using generated programs.
- [x] Resume partial operations, preserve previous save versions and check the Super Mario RPG replay against Milestone 8.
- [x] Reach the first playable stages of Mega Man X2 and X3. Compare 600 steps per game across Node and desktop Chrome and after restoring a snapshot.

**Verified** — The [Cx4 tests](../tests/cx4.test.mjs) and [gameplay checks](TECHNICAL.md#mega-man-x2-and-x3-gameplay) passed. The inspector verified 82 of 83 local reset vectors and entry bytes. Physical comparison of bus timing and later game effects remains open.

### 10. Map ExHiROM cartridges

- [x] Follow Nintendo’s Mode 25 header and reset map. Keep high-bank timing under CPU control and distinguish the two ROM regions.
- [x] Test raw and copier-prefixed images, mirrored checksums, 5, 6 and 8 MiB layouts, and the SHVC-LJ3M save RAM window.
- [x] Verify a 600-step opening battle replay in Node and desktop Chrome. Reach the world map in Tales of Phantasia, save in-game and resume after a reload.
- [x] Preserve earlier save identifiers and compare representative LoROM, HiROM and Cx4 games with Milestone 9.

**Verified** — The [inspector](../scripts/inspect.mjs) verified reset vectors and entry bytes for 99 of 99 local files. The [gameplay checks](TECHNICAL.md#tales-of-phantasia-gameplay) cover the English translation. Other boards that add hardware such as S-RTC need separate support.

## Further checks

Keep cartridge warnings available for diagnosing modified or damaged files. The current Donkey Kong Country Rev 2 image passes validation. The local Tales of Phantasia translation runs with two nonfatal checksum warnings.

Keep later boards, accessories and 1CHIP differences in separate test groups. A recognized board, a boot, a title screen, interactive play and verified save restoration are distinct results.

# ts-SNES · Super Nintendo Entertainment System / Super Famicom

**Milestone 4 · Render and play.** Play local LoROM and HiROM cartridges with stereo sound, two controllers and the Super Famicom handheld layout. The TypeScript machine models an NTSC system and renders modes 0–7. See the [gameplay checks and remaining limits](docs/TECHNICAL.md#milestone-4-results).

**Progress lasts for this session.** Ejecting, loading a different cartridge or closing the page loses in-game saves. Battery storage and save states are planned for Milestone 5.

![Super Famicom-inspired handheld with a Mount Fuji sunset and the companion panel](docs/console.png)

## Play offline

With Node.js 22 and npm, run the following in this directory.

```sh
npm ci
npm run build
```

Open [index.html](index.html) for development or open `dist/ts-SNES.html` for the portable offline version. The build also writes the same page to `dist/app/index.html`. All artwork, the [Press Start 2P font and license](assets/press-start-2p-LICENSE.txt), scripts and styles are included. Use `npm run build:preview` to refresh just the development bundle after changing TypeScript.

Choose **Load ROM**, click the screen or drop a local `.sfc` or `.smc` file to start. The loader removes a confirmed copier prefix in memory and shows the mapping and normalized size. Hover over the mapping for the header title, speed hint and SHA-256. Files stay on your device.

**Pause** freezes the machine. **Resume** continues from that point. Leaving the tab suspends playback until you return and respects a manual pause. **Reset** restarts the cartridge with RAM retained. **Eject** returns to the original standby art. If a replacement fails validation, the previous cartridge stays loaded.

Choose **Test** beside Volume before loading a cartridge to hear the DSP chime. Mute leaves emulation running. AudioWorklet needs a supported browser and a secure context. Try the standalone file, localhost or HTTPS. If sound is unavailable, video continues on the browser clock.

The console shows warnings for checksum discrepancies and likely PAL cartridges. Games requiring PAL timing may stop at a region check. Ambiguous layouts and unsupported boards report an error. There is no support yet for expansion chips such as Super FX, SA-1, Cx4 or cartridge DSPs.

## Run the hardware checks

```sh
npm run trace
```

This command generates LoROM and HiROM images with and without a 512-byte copier prefix. It compares the traces and prints the first ten instructions with their bus activity. All four should write `34 12 5A` to work RAM and loop at `$00:8014` after 252 master ticks counted from the first reset-vector read.

The second probe runs a native-mode program that starts a 38,400-byte transfer. VBlank interrupts the CPU while DMA owns the bus. Once the CPU resumes, the handler copies both controller results to WRAM, returns and reaches `STP` at tick 317,340. See the [measured timeline and limits](docs/TECHNICAL.md#milestone-2-results).

Run `npm run sound` to upload a two-block program to the sound computer and check both replies. Supply a local cartridge to measure the first 180 fields, for example `npm run sound -- "roms/example.sfc"`. The command reports native audio activity without playing or saving the samples. The [sound notes](docs/TECHNICAL.md#sound-and-boot) explain the standalone bootstrap, optional local IPL and measurements.

To inspect optional local cartridges, run `npm run inspect` for a summary of `roms/` or `npm run inspect -- "path/to/cartridge.sfc"` for a candidate breakdown. Pass `--verbose` after the npm separator for per-file results in a directory. For a genuinely ambiguous image, add `--map=LoROM` or `--map=HiROM` to choose between valid candidates. Inspection reads the reset vector and checks the entry byte without running game instructions.

## Controls

Hold multiple controls with a keyboard, mouse or touch. Slide across the D-pad to change direction. The keycaps and buttons reflect Player 1 input.

| Console input | Keyboard |
| --- | --- |
| D-pad | Arrow keys |
| Y / X | A / S |
| B / A | Z / X |
| L / R | Q / W |
| Select / Start | Shift / Enter |

Press a button on each gamepad, then open **Gamepad → Set up**. Choose a port and leave it on **Automatic** or pin a controller. **SNES positions** assigns the bottom, right, left and top buttons to B, A, Y and X. **Xbox labels** follows the Xbox letters. Raw USB adapters vary. Watch the input monitor, select a slot to reassign it or choose **Test buttons** for a guided check. Finish with **Use mapping**, then **Apply**. Cancel discards the draft.

Theme, Pixel/Smooth/CRT, volume, mute and gamepad preferences use browser storage when available. Switching themes leaves the shell and game display unchanged. For gamepad access, try the local file, HTTPS or localhost.

## Development

- `npm run typecheck` checks the browser app, then checks the core and gamepad mappings again without DOM types.
- `npm test` builds both pages and runs the generated cartridge, bus, CPU, raster, sound, worklet and gamepad tests without any local game files.
- `npm run vectors -- /path/to/65816/v1` optionally checks CPU state and bus cycles against a separate local copy of [SingleStepTests/65816](https://github.com/SingleStepTests/65816). Keep the 512 JSON files outside the project.
- `npm run vectors:spc -- /path/to/spc700/v1` checks all 256 sound CPU opcodes against an external [SPC700 test corpus](https://github.com/SingleStepTests/spc700).
- `npm run test:browser` uses an installed Google Chrome to check both pages offline with simulated controls and measured AudioWorklet output. Set `SCREENSHOTS` to an output directory to record layouts.
- `npm run replay` compares 600 fields of native video, audio and machine state in Node and offline Chrome using a generated Mode 1 scene. Pass `-- "roms/Super Mario World.smc"` to exercise the local level-entry sequence.
- `npm run bench -- "roms/example.sfc" 600 desktop` measures ten minutes in offline Chrome. Use `mobile` for a Pixel 7 viewport simulation on the same computer. Read `window.snesStats()` in the browser console for timing and audio queue statistics.

See the [implementation plan](docs/PLAN.md), [technical design](docs/TECHNICAL.md) and [hardware references](docs/TECHNICAL.md#hardware-references) for the next milestones.

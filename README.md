# ts-SNES · Super Nintendo Entertainment System / Super Famicom

**[Download ts-SNES.html](https://github.com/ZeroGlitchX/ts-SNES/releases/latest/download/ts-SNES.html)** · [v1.0.0 release notes](https://github.com/ZeroGlitchX/ts-SNES/releases/tag/v1.0.0)

ts-SNES is a TypeScript emulator for the Super Nintendo and Super Famicom. It runs offline in a browser with stereo sound, two controllers, battery saves and nine save slots per game.

![Super Famicom-inspired handheld with a Mount Fuji sunset and the companion panel](docs/console.png)

## Play offline

Download the single HTML file above and open it in a modern browser. No installation or local server is required. Bring your own cartridge image. The download contains no games.

Choose **Load ROM**, click the screen or drop a local `.sfc` or `.smc` file to start. The loader removes a confirmed copier prefix in memory and shows the mapping, normalized size and selected region. Hover over the mapping for the header title, speed hint and SHA-256. Files stay on your device.

**Pause** freezes the machine. **Resume** continues from that point. Leaving the tab suspends playback until you return and respects a manual pause. **Reset** restarts the cartridge with RAM retained. **Eject** returns to the original standby art. If a replacement fails validation, the previous cartridge stays loaded.

Choose **Test** beside Volume before loading a cartridge to hear the DSP chime. Mute leaves emulation running. The chime and game audio use AudioWorklet when available. On plain HTTP, including a phone connected over a local network, the emulator schedules short stereo buffers through Web Audio. If the browser needs a tap to enable playback, tap a control. If audio is unavailable, video continues on the browser clock.

## Cartridge support

The emulator supports LoROM, HiROM and ExHiROM, plus DSP-1, Super FX, SA-1 and Cx4 cartridges. It selects NTSC-U, NTSC-J or PAL timing from the header. Compatibility varies by game. The [technical notes](docs/TECHNICAL.md) cover tested games, [ExHiROM results](docs/TECHNICAL.md#milestone-10-results) and known limitations.

A payload checksum warning means the cartridge bytes differ from the checksum in its header. An unusual map byte means the loader used other header evidence to select the mapping. These warnings allow play. A bad or modified cartridge header can select the wrong region. Ambiguous layouts and unsupported boards report an error. The information panel identifies DSP-1, Super FX, SA-1 and Cx4 boards automatically. DSP-1 and Cx4 work without external firmware files. ExHiROM supports standard Mode 25 cartridges. Separate hardware such as S-RTC and DSP-2 through DSP-4 remains unsupported.

## Save and resume

Use the game's own save command for cartridges with battery RAM. The console checks for changes once a second and when you pause, reset, hide the tab, replace the game or eject. Reopen the game to use its saved files.

For an exact snapshot, choose a slot under **State** and press **Save** or **Load**. A check mark identifies an occupied slot. Saving again replaces the selected snapshot.

| Action | Shortcut |
| --- | --- |
| Save to a persistent slot | Shift + 1–9 |
| Load a persistent slot | 1–9 |
| Quick save / quick load | F5 / F8 |

Quick saves stay in memory until you eject, replace the game or reload the page. They also work when browser storage is blocked.

**Resuming an older state** restores its copy of cartridge RAM. If it differs from an existing battery save, the console protects the stored file and suspends battery writes for that session. Use a state slot to keep playing from the older point. Eject and reopen the cartridge to return to the stored file.

Battery saves and numbered slots use IndexedDB in the current browser profile and origin. Renaming a game or adding a recognized copier header preserves its identity. Keep using the same page and profile. Private browsing, clearing site data or restrictions on local files can make saves unavailable.

## Controls

Hold multiple controls with a keyboard, mouse or touch. Slide across the D-pad to change direction. The keycaps and buttons reflect Player 1 input. On a phone, a wired or Bluetooth gamepad makes it easier to use L and R while pressing the face buttons.

| Console input | Keyboard |
| --- | --- |
| D-pad | Arrow keys |
| Y / X | A / S |
| B / A | Z / X |
| L / R | Q / W |
| Select / Start | Shift / Enter |

Press a button on each gamepad, then open **Gamepad → Set up**. Choose a port and leave it on **Automatic** or pin a controller. **SNES positions** assigns the bottom, right, left and top buttons to B, A, Y and X. **Xbox labels** follows the Xbox letters. Raw USB adapters vary. Watch the input monitor, select a slot to reassign it or choose **Test buttons** for a guided check. Finish with **Use mapping**, then **Apply**. Cancel discards the draft.

Theme, Pixel/Smooth/CRT, volume, mute and gamepad preferences use browser storage when available. Switching themes leaves the shell and game display unchanged. For gamepad access, try the local file, HTTPS or localhost.

## Inside ts-SNES

![The 5A22 CPU and DMA channels share bus time. Video, controllers and the separately clocked SPC700 and DSP connect to browser adapters.](assets/snes-architecture.svg)

DMA can pause the CPU while the video and sound hardware keep running. The [timing model](docs/TECHNICAL.md) explains how the emulator schedules these events. The [raster model](docs/TECHNICAL.md#raster-model) follows the picture through each scanline.

## Build from source

With Node.js 22 and npm, run the following in the repository directory.

```sh
npm ci
npm run build
```

Open [index.html](index.html) for development or open `dist/ts-SNES.html` for the portable offline version. The same offline page is available at `dist/app/index.html`. Both paths share one file on systems that support hard links. All artwork, the [Press Start 2P font and license](assets/press-start-2p-LICENSE.txt), scripts and styles are included. Use `npm run build:preview` to refresh just the development bundle after changing TypeScript.

## Run the hardware checks

```sh
npm run trace
```

This command generates LoROM, HiROM and ExHiROM images with and without a 512-byte copier prefix. It compares the traces and prints the first ten instructions with their bus activity. All six should write `34 12 5A` to work RAM and loop at `$00:8014` after 252 master ticks counted from the first reset-vector read.

The second probe runs a native-mode program that starts a 38,400-byte transfer. VBlank interrupts the CPU while DMA owns the bus. Once the CPU resumes, the handler copies both controller results to WRAM, returns and reaches `STP` at tick 317,340. See the [measured timeline and limits](docs/TECHNICAL.md#milestone-2-results).

Run `npm run sound` to upload a two-block program to the sound computer and check both replies. Supply a local cartridge to measure the first 180 fields, for example `npm run sound -- "roms/example.sfc"`. The command reports native audio activity without playing or saving the samples. The [sound notes](docs/TECHNICAL.md#sound-and-boot) explain the standalone bootstrap, optional local IPL and measurements.

To inspect optional local cartridges, run `npm run inspect` for a summary of `roms/` or `npm run inspect -- "path/to/cartridge.sfc"` for a candidate breakdown. Pass `--verbose` after the npm separator for per-file results in a directory. For a genuinely ambiguous image, add `--map=LoROM`, `--map=HiROM` or `--map=ExHiROM` to choose between valid candidates. Inspection reads the reset vector and checks the entry byte without running game instructions.

## Development

- Both pages use the [256 × 224 WebP](assets/standby.webp) exported in GIMP at 95% quality. Run `npm run build` to embed it unchanged. The [master PNG](assets/standby.png) stays at full resolution. The optional `npm run build:art` command overwrites the WebP with a larger lossless export from Chrome.
- `npm run typecheck` checks the browser app, then checks the core and gamepad mappings again without DOM types.
- `npm test` builds both pages and runs the generated cartridge, bus, CPU, raster, sound, DSP-1, Super FX, SA-1, Cx4, worklet, regional timing, save restoration and gamepad tests without any local game files.
- `npm run vectors -- /path/to/65816/v1` optionally checks CPU state and bus cycles against a separate local copy of [SingleStepTests/65816](https://github.com/SingleStepTests/65816). Keep the 512 JSON files outside the project.
- `npm run vectors:spc -- /path/to/spc700/v1` checks all 256 sound CPU opcodes against an external [SPC700 test corpus](https://github.com/SingleStepTests/spc700).
- `npm run test:browser` checks both pages offline in desktop Chrome with keyboard and gamepad input, measured AudioWorklet output and save checks including blocked storage. It also verifies the HTTP audio fallback with generated NTSC and PAL cartridges.
- Optionally run `npm run test:browser -- --mobile` to include narrow layouts, multi-touch input and the Pixel 7 profile for HTTP audio. Set `SCREENSHOTS` to an output directory to record layouts.
- `npm run replay` compares 600 fields of native video, audio and machine state in Node and offline Chrome using a generated Mode 1 scene. Pass `-- "roms/Super Mario World.smc"` to exercise the local level-entry sequence. The DSP-1 sequences use `npm run replay -- "roms/Pilotwings.smc" pilotwings` and `npm run replay -- "roms/Super Mario Kart.smc" kart`. [Super FX replay commands](docs/TECHNICAL.md#super-fx-gameplay-checks) use the `starfox`, `stunt` and `yoshi` profiles. Run `npm run replay -- "roms/Super Mario RPG.smc" rpg` for the [first battle](docs/TECHNICAL.md#super-mario-rpg-gameplay). The [Mega Man replays](docs/TECHNICAL.md#mega-man-x2-and-x3-gameplay) use the `x2` and `x3` profiles. Run `npm run replay -- "roms/Tales of Phantasia.smc" phantasia` for the [opening battle](docs/TECHNICAL.md#tales-of-phantasia-gameplay).
- `npm run bench -- "roms/example.sfc" 600 desktop` measures ten minutes in offline Chrome. Use `mobile` for a Pixel 7 viewport simulation on the same computer. Read `window.snesStats()` in the browser console for timing and audio queue statistics.

See the [implementation plan](docs/PLAN.md), [technical design](docs/TECHNICAL.md) and [hardware references](docs/TECHNICAL.md#hardware-references) for the next milestones.

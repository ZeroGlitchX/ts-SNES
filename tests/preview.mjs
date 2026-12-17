import assert from "node:assert/strict";
import { chromium, devices } from "playwright-core";
import { pathToFileURL } from "node:url";
import { toneProbe } from "./sound-probe.mjs";
import { scene } from "./scene.mjs";
import { probe, batteryProbe, dsp1Probe, gsuProbe, sa1Probe, cx4Probe, exHiRomProbe } from "./probe.mjs";
import { mkdir, readFile } from "node:fs/promises";

const mobile = process.argv.includes("--mobile");
const viewports = [[1440,900],[1024,768],[1280,720],[870,720]];
if (mobile) viewports.push([768,1024],[390,844],[320,640]);

const browser = await chromium.launch({ channel: "chrome" });
const failures = [];
let referenceScreen;
const shots = process.env.SCREENSHOTS;
if (shots) await mkdir(shots, {recursive: true});

// Measure the signal immediately before the speakers on either audio path.
function observeAudio() {
    const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (destination, ...args) {
        if (destination !== this.context.destination) return connect.call(this, destination, ...args);
        window.outputNode = this.constructor.name;
        const meter = window.meter = this.context.createAnalyser();
        meter.fftSize = 512;
        connect.call(this, meter);
        return connect.call(meter, destination);
    };
    window.signal = () => {
        if (!window.meter || window.meter.context.state !== "running") return false;
        const samples = new Float32Array(window.meter.fftSize);
        window.meter.getFloatTimeDomainData(samples);
        return samples.some(value => Math.abs(value) > 0.0001);
    };
}

async function check(path, standalone) {
    const page = await browser.newPage({ hasTouch: mobile });
    page.on("pageerror", e => failures.push(e.message));
    page.on("request", request => {
        const url = request.url();
        if (/^https?:/.test(url) || (standalone && !request.isNavigationRequest() && url.startsWith("file:"))) failures.push(url);
    });
    await page.context().setOffline(true);
    await page.addInitScript(observeAudio);
    await page.addInitScript(() => {
        window.pads = [];
        Object.defineProperty(navigator, "getGamepads", {value: () => window.pads});
    });
    await page.goto(pathToFileURL(path).href);
    await page.evaluate(() => document.fonts.ready);
    const by = selector => page.locator(selector);
    const click = selector => by(selector).click({timeout: 2000});
    const has = (selector, value = true) => page.waitForSelector(selector, {state: value ? "visible" : "hidden", timeout: 2000});
    const held = async (...expected) => {
        const pressed = await by(".deck .held").evaluateAll(buttons => buttons.map(b => b.dataset.pad));
        assert.deepEqual(pressed.sort(), expected.sort());
    };
    // Chrome restricts pixel readback for local file images. Compare the rendered views.
    assert.deepEqual(await by("#art").evaluate(img => [img.naturalWidth, img.naturalHeight]), [256, 224]);
    const image = await by("canvas").screenshot();
    if (standalone) {
        const webp = "data:image/webp;base64," + await readFile("assets/standby.webp", "base64");
        const matches = await page.evaluate(async source => {
            const original = new Image();
            original.src = source;
            await original.decode();
            const canvas = document.querySelector("canvas");
            const expected = canvas.cloneNode().getContext("2d");
            expected.drawImage(original, 0, 0);
            const pixels = canvas.getContext("2d").getImageData(0, 0, 256, 224).data;
            return document.querySelector("#art").src === source &&
                expected.getImageData(0, 0, 256, 224).data.every((byte, i) => byte === pixels[i]);
        }, webp);
        assert.ok(matches, "Standalone page must embed and display the exact standby WebP");
        referenceScreen = image;
    } else assert.ok(image.equals(referenceScreen), "Preview artwork must match the standalone build");
    assert.equal(await by(".transport button:disabled, .state > :disabled").count(), 5);
    for (const [width, height] of viewports) {
        await page.setViewportSize({ width, height });
        const screen = await by("canvas").boundingBox();
        assert.ok(Math.abs(screen.width / screen.height - 8/7) < .001);
        if (width === 1440) assert.ok(Math.abs(screen.width-512) < .02 && Math.abs(screen.height-448) < .02);
        const deck = await by(".deck").boundingBox();
        const panel = await by(".panel").boundingBox();
        assert.ok(deck.y + deck.height <= height, "Console fit at " + width);
        assert.ok(width >= 870 ? panel.x > deck.x + deck.width : panel.y > deck.y + deck.height);
        assert.ok(await page.evaluate(() => document.body.scrollWidth <= innerWidth), "Overflow at " + width);
        const rects = await by(".deck button").evaluateAll(nodes => nodes.map(b => b.getBoundingClientRect().toJSON()));
        for (const r of rects) {
            assert.ok(r.left >= deck.x && r.right <= deck.x+deck.width && r.top >= deck.y && r.bottom <= deck.y+deck.height);
        }
        for (const theme of ["light","dark"]) {
            assert.equal(await by("html").getAttribute("data-theme"), theme);
            await page.mouse.move(2, 2);
            if (standalone && shots) await page.screenshot({path: shots+"/"+width+"-"+theme+".png", fullPage: true});
            await click("#theme-toggle");
        }
    }
    await page.setViewportSize({width: 1024,height: 768});
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press("Tab");
    assert.ok(await by(":focus-visible").count());
    await page.evaluate(() => document.activeElement.blur());
    for (const key of ["ArrowUp","ArrowLeft","KeyQ","KeyZ","KeyA"]) await page.keyboard.down(key);
    await held("up","left","l","b","y");
    for (const key of ["ArrowUp","ArrowLeft","KeyQ","KeyZ","KeyA"]) await page.keyboard.up(key);
    await held();
    if (mobile) {
        const client = await page.context().newCDPSession(page);
        const touch = async (type, touchPoints) => client.send("Input.dispatchTouchEvent",{type,touchPoints});
        const point = async (selector, id, x=.5, y=.5) => {
            const box = await by(selector).boundingBox();
            return {x:box.x+box.width*x,y:box.y+box.height*y,id};
        };
        const combo = [await point(".dpad",1,.25,.25), await point("[data-pad=b]",2),
            await point("[data-pad=y]",3), await point("[data-pad=r]",4)];
        await touch("touchStart",combo);
        await held("up","left","r","b","y");
        combo[0] = await point(".dpad",1,.77,.8);
        await touch("touchMove",combo);
        await held("down","right","r","b","y");
        await page.keyboard.down("KeyZ");
        await touch("touchCancel",[]);
        await held("b");
        await page.keyboard.up("KeyZ");
        await held();
    }
    await page.keyboard.down("KeyX");
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await held();
    await page.keyboard.up("KeyX");

    await click("#controls");
    await has("#help");
    await page.keyboard.press("Escape");
    await click("[data-mode=smooth]");
    assert.equal(await by(".screen").getAttribute("data-display"), "smooth");
    await click("[data-mode=crt]");
    await click("#theme-toggle");
    await click("#sound-test");
    await page.waitForFunction(() => window.signal() || !document.querySelector("#error").hidden, null, {timeout:3000});
    assert.equal(await by("#error").innerText(), "");
    assert.equal(await page.evaluate(() => window.outputNode),"AudioWorkletNode");
    await click("#mute");
    await page.waitForFunction(() => !window.signal() && window.meter.context.state === "running", null, {timeout:1000});
    await click("#mute");
    await page.waitForFunction(() => window.signal(), null, {timeout:1000});
    await click("#sound-test");
    await page.waitForFunction(() => window.meter.context.state === "closed");
    await click("#sound-test");
    await page.waitForFunction(() => window.signal());
    await has("#sound-test:text-is('Test')");
    await has("#error",false);
    await by("#volume").focus();
    await page.keyboard.press("ArrowRight");
    await click("#mute");
    await page.reload();
    assert.equal(await by("#mute").getAttribute("aria-pressed"), "true");
    assert.equal(await by("#volume").inputValue(), "51");
    assert.equal(await by(".screen").getAttribute("data-display"), "crt");
    assert.equal(await by("html").getAttribute("data-theme"), "dark");
    const select = (name, buffer) => page.setInputFiles("#rom-file", {name, mimeType:"application/octet-stream", buffer});
    await click("#mute");
    const picker = page.waitForEvent("filechooser");
    await click("#load-rom");
    await (await picker).setFiles({name:"Demo.SmC", mimeType:"application/octet-stream", buffer:scene()});
    await has("#info-title:text-is('Demo.SmC')");
    assert.equal(await by("#metadata").innerText(),"LoROM · 64 KiB · NTSC-U");
    await has("#info-status:text-is('Playing')");
    await has("#open-screen", false);
    assert.equal(await by(".transport button:disabled, .state > :disabled").count(), 1);
    const stats = () => page.evaluate(() => window.snesStats());
    await page.waitForFunction(() => window.snesStats().fields > 6 && window.snesStats().audio);
    if (standalone) {
        const colors = await page.evaluate(() => {
            const ctx = document.querySelector("canvas").getContext("2d");
            return [[24,47],[24,48],[44,64],[50,64]].map(([x,y]) => [...ctx.getImageData(x,y,1,1).data]);
        });
        assert.deepEqual(colors, [[0,0,255,255],[255,0,255,255],[255,0,0,255],[255,255,255,255]]);
    }
    await click("#pause-btn");
    await has("#info-status:text-is('Paused')");
    const frozen = await stats();
    assert.equal(frozen.audio, false);
    const hide = hidden => page.evaluate(value => {
        Object.defineProperty(document, "hidden", {configurable:true, value});
        document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await hide(true);
    await hide(false);
    await page.waitForTimeout(100);
    assert.equal((await stats()).ticks, frozen.ticks);
    await click("#pause-btn");
    await page.waitForFunction(n => window.snesStats().fields > n+2, frozen.fields);
    await hide(true);
    const suspended = await stats();
    await page.waitForTimeout(100);
    assert.equal((await stats()).ticks, suspended.ticks);
    assert.equal(suspended.audio, false);
    await hide(false);
    await page.waitForFunction(n => window.snesStats().fields > n+2 && window.snesStats().audio, suspended.fields);
    await page.evaluate(() => { window.oldMeter = window.meter; });
    await click("#reset-btn");
    await page.waitForFunction(() => window.oldMeter.context.state === "closed" &&
        window.meter !== window.oldMeter && window.snesStats().audio);
    const beforeBad = await stats();
    for (const bad of [Buffer.alloc(0), Buffer.alloc(65536), probe("LoROM", {chipset:0x35})]) {
        await select("bad.sfc",bad);
        await has("#error");
        assert.equal(await by("#info-title").innerText(),"Demo.SmC");
    }
    assert.match(await by("#error").textContent(), /SA-1/);
    await page.waitForFunction(n => window.snesStats().fields > n && window.snesStats().audio, beforeBad.fields);
    // A usable header with nonfatal warnings still replaces the game.
    const unusual = probe("HiROM");
    unusual[0xffd5] = 0x92;
    await select("Unusual.sfc",unusual);
    await has("#info-title:text-is('Unusual.sfc')");
    await has("#error",false);
    await has("#advisory");
    assert.equal(await by("#advisory").innerText(),"Unusual map byte $92 · Payload checksum mismatch");
    await page.waitForFunction(() => window.snesStats().fields > 4);
    await page.evaluate(bytes => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([new Uint8Array(bytes)], "Test.SFC"));
        window.dispatchEvent(new DragEvent("drop", {dataTransfer}));
    }, Array.from(probe("HiROM")));
    await has("#info-title:text-is('Test.SFC')");
    await has("#advisory",false);
    assert.equal(await by("#metadata").innerText(),"HiROM · 64 KiB · NTSC-U");
    await has("#error",false);
    for (const [image,metadata] of [
        [dsp1Probe(),"HiROM · 64 KiB · NTSC-U · DSP-1"],
        [gsuProbe(),"LoROM · 64 KiB · NTSC-U · Super FX"],
        [sa1Probe(),"LoROM · 64 KiB · NTSC-U · SA-1"],
        [cx4Probe(),"LoROM · 64 KiB · NTSC-U · Cx4"],
        [exHiRomProbe(true),"ExHiROM · 6144 KiB · NTSC-J"]
    ]) {
        await select("Math.sfc",image);
        await has("#info-title:text-is('Math.sfc')");
        assert.equal(await by("#metadata").innerText(),metadata);
        await page.waitForFunction(() => window.snesStats().fields > 4);
        await click("#pause-btn");
        const saved = await stats();
        await page.keyboard.press("F5");
        await has("#save-notice:text-is('Quick state saved.')");
        await click("#pause-btn");
        await page.waitForFunction(n => window.snesStats().fields > n+3, saved.fields);
        await click("#pause-btn");
        await page.keyboard.press("F8");
        await has("#save-notice:text-is('Quick state loaded.')");
        assert.equal((await stats()).ticks,saved.ticks);
        await click("#eject");
    }
    const european = probe("LoROM", {region:2});
    await select("Regional.sfc", european);
    await has("#info-title:text-is('Regional.sfc')");
    assert.match(await by("#metadata").innerText(), /PAL/);
    assert.equal((await stats()).masterHz,21281370);
    await click("#eject");
    await checkSaves(page, select, click, has, stats, standalone);
    // Hold one file open until after Eject. Its late result must be ignored.
    await page.evaluate(() => {
        const read = File.prototype.arrayBuffer;
        File.prototype.arrayBuffer = function () {
            return new Promise(resolve => {
                window.finishRead = async () => resolve(await read.call(this));
            });
        };
    });
    await select("Late.sfc",probe());
    await page.waitForFunction(() => !!window.finishRead);
    await click("#eject");
    await page.evaluate(async () => {
        await window.finishRead();
        await new Promise(resolve => requestAnimationFrame(resolve));
    });
    assert.equal(await by("#info-title").innerText(),"No ROM loaded");
    await has("#open-screen");
    assert.equal((await stats()).audio, false);
    assert.equal((await stats()).fields, 0);
    await checkGamepads(page, click, has);
    await page.evaluate(() => Object.defineProperty(window, "indexedDB", {get() {
        throw new DOMException("Storage denied", "SecurityError");
    }}));
    // The silent scheduler must continue even when AudioContext is absent.
    await page.evaluate(() => { window.AudioContext = undefined; });
    await select("Silent.sfc", scene());
    await has("#storage-warning");
    assert.equal(await by("#save-state").isDisabled(), true);
    await page.waitForFunction(() => window.snesStats().fields >= 5);
    assert.equal((await stats()).audio, false);
    await page.keyboard.press("F5");
    await has("#save-notice:text-is('Quick state saved.')");
    await page.keyboard.press("F8");
    await has("#save-notice:text-is('Quick state loaded.')");
    await click("#eject");
    await page.close();
    console.log(path + " passed layout, controls, simulated pads, sound, rendering, transport, slots, battery protection, tab suspension and file checks.");
}

async function checkGamepads(page, click, has) {
    const connect = (both = true) => page.evaluate(both => {
        window.pads = ["8BitDo Pro 2","Xbox Wireless Controller"].map((id, index) => ({
            id, index, connected: index === 0 || both, mapping:"standard",
            buttons: Array.from({length: 17}, () => ({pressed:false})), axes:[0,0,0,0]
        }));
        window.dispatchEvent(new Event(both ? "gamepadconnected" : "gamepaddisconnected"));
    },both);
    const press = async (index, button) => page.evaluate(async ([index,button]) => {
        window.pads[index].buttons.forEach((b,i) => b.pressed = button === i);
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, [index, button]);
    const choose = (selector, value) => page.selectOption(selector,value,{timeout:2000});
    await connect();
    await press(0,0);
    await has("[data-pad=b].held");
    await press(0,-1);
    await click("#pad-setup");
    await choose("#pad-player","1");
    assert.match(await page.innerText("#pad-name"),/Xbox/);
    await press(1,4);
    await has("[data-bind=l].held");
    await press(1,-1);
    await choose("#pad-player","0");
    await choose("#pad-select",{index:2});
    await choose("#pad-layout","labels");
    await click("#pad-apply");
    await press(1,0);
    await has("[data-pad=a].held");
    await connect(false);
    await has("[data-pad=a].held",false);
    await press(0,0);
    await has("[data-pad=b].held",false);
    await connect();
    await press(1,0);
    await has("[data-pad=a].held");
    // A press held through setup must not leak into the live controls on close.
    await click("#pad-setup");
    await press(1,0);
    await click("#pad-cancel");
    await press(1,0);
    await has("[data-pad=a].held",false);
    await press(1,-1);
    await press(1,0);
    await has("[data-pad=a].held");
    await press(1,-1);
    await page.reload();
    await connect();
    await click("#pad-setup");
    assert.equal(await page.inputValue("#pad-layout"),"labels");
    assert.match(await page.innerText("#pad-name"),/Xbox/);
    await click("#pad-defaults");
    await click("#pad-cancel");
    await click("#pad-setup");
    assert.equal(await page.inputValue("#pad-layout"),"labels");
    await click("[data-bind=b]");
    await press(1,0);
    await has("[data-bind=b].held");
    await press(1,-1);
    await click("#pad-test");
    await press(1,12);
    await press(1,-1);
    await click("#test-back");
    await click("#test-skip");
    await click("#test-cancel");
    await click("#pad-test");
    for (const key of [12,13,14,15,2,3,0,1,4,5,8,9]) {
        await press(1,key);
        await press(1,-1);
    }
    await click("#test-apply");
    await click("#pad-apply");
    await press(1,0);
    await has("[data-pad=b].held");
    await press(1,-1);
    if (mobile) await page.setViewportSize({width:390,height:844});
    await click("#pad-setup");
    await has("[data-bind=a]");
    assert.ok(await page.locator("#pad-dialog").evaluate(d => d.scrollWidth <= d.clientWidth));
    if (shots) await page.screenshot({path:shots+"/gamepad.png"});
    await click("#pad-test");
    await connect(false);
    await has("#button-test",false);
    await click("#pad-cancel");
}

async function checkHttpSound() {
    const page = await browser.newPage(mobile ? devices["Pixel 7"] : {});
    page.on("pageerror", error => failures.push(error.message));
    await page.context().setOffline(true);
    // A non-loopback HTTP origin exercises Chrome's real secure-context gate.
    const url = "http://ts-snes.test/";
    await page.route(url, route => route.fulfill({path:"dist/ts-SNES.html",contentType:"text/html"}));
    await page.addInitScript(observeAudio);
    await page.goto(url);
    assert.equal(await page.evaluate(() => isSecureContext),false);
    const activate = selector => mobile ? page.tap(selector,{timeout:3000}) : page.click(selector,{timeout:3000});
    const audible = () => page.waitForFunction(() => window.signal(), null, {timeout:3000});
    await activate("#sound-test");
    await audible();
    assert.equal(await page.evaluate(() => window.outputNode),"GainNode");
    await page.waitForSelector("#sound-test:text-is('Test')",{timeout:3000});
    assert.equal(await page.isVisible("#error"),false);
    for (const region of [1,2]) {
        await page.setInputFiles("#rom-file", {name:"Tone.sfc", mimeType:"application/octet-stream", buffer:toneProbe(region)});
        await page.waitForFunction(() => window.snesStats().fields > 30 && window.signal(),null,{timeout:4000});
        await activate("#mute");
        await page.waitForFunction(() => !window.signal() && window.snesStats().audio);
        await activate("#mute");
        await audible();
        await activate("#pause-btn");
        const paused = await page.evaluate(() => window.snesStats());
        assert.equal(paused.audio,false);
        await page.waitForTimeout(100);
        assert.equal(await page.evaluate(() => window.snesStats().ticks),paused.ticks);
        await activate("#pause-btn");
        await audible();
        await activate("#eject");
        await page.waitForFunction(() => window.meter.context.state === "closed");
    }
    await page.close();
    console.log(mobile ? "Mobile" : "Desktop", "HTTP passed sound test, NTSC and PAL playback, mute, pause, resume and eject.");
}

try {
    await checkHttpSound();
    await check("dist/ts-SNES.html",true);
    await check("index.html",false);
    assert.deepEqual(failures,[]);
} finally {
    await browser.close();
}

async function checkSaves(page, select, click, has, stats, standalone) {
    const key = code => page.keyboard.press(code);
    const pause = () => click("#pause-btn");
    const notice = message => has("#save-notice:text-is('" + message + "')");
    const readRed = () => page.evaluate(() =>
        document.querySelector("canvas").getContext("2d").getImageData(4,4,1,1).data[0]);
    const loadCart = async (name, prefix) => {
        await select(name,batteryProbe(prefix));
        await page.waitForFunction(() => window.snesStats().fields > 4);
        await pause();
    };
    await loadCart("Count.sfc",false);
    if (standalone) assert.equal(await readRed(),8);
    assert.equal(await page.locator("#save-slot option").count(),9);
    const original = await stats();
    if (mobile) {
        await page.setViewportSize({width:320,height:640});
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.setViewportSize({width:1024,height:768});
    }
    await key("Shift+Digit9");
    await notice("Slot 9 saved.");
    await key("F5");
    await notice("Quick state saved.");
    await pause();
    await page.waitForFunction(n => window.snesStats().fields > n+4,original.fields);
    await pause();
    await click("#save-state");
    await notice("Slot 9 saved.");
    const later = await stats();
    await key("F8");
    await notice("Quick state loaded.");
    assert.equal((await stats()).ticks,original.ticks);
    await click("#load-state");
    await notice("Slot 9 loaded.");
    assert.equal((await stats()).ticks,later.ticks);
    await click("#reset-btn");
    await page.waitForFunction(n => window.snesStats().fields > n+5,later.fields);
    await pause();
    if (standalone) assert.equal(await readRed(),16);
    await key("Digit9");
    await notice("Slot 9 loaded.");
    await has("#storage-warning");
    if (standalone) assert.equal(await readRed(),8);
    assert.equal((await stats()).ticks,later.ticks);
    await click("#eject");
    await page.reload();
    await loadCart("Renamed.smc",true);
    if (standalone) assert.equal(await readRed(),25, "boot count survives an older state and reload");
    await key("F8");
    await notice("Press F5 to create a quick save first.");
    await key("Digit9");
    await notice("Slot 9 loaded.");
    assert.equal((await stats()).ticks,later.ticks);

    // Corrupt only the generated cartridge's test slot.
    await key("Shift+Digit1");
    await notice("Slot 1 saved.");
    await page.evaluate(() => new Promise((resolve,reject) => {
        const request = indexedDB.open("ts-snes");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
            const db = request.result;
            const tx = db.transaction("progress","readwrite");
            const cursor = tx.objectStore("progress").openCursor();
            cursor.onsuccess = () => {
                const item = cursor.result;
                if (!item) return;
                if (item.key.endsWith("/slot/1")) {
                    const broken = item.value;
                    broken[broken.length-1] ^= 1;
                    item.update(broken);
                }
                item.continue();
            };
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onabort = () => reject(tx.error);
        };
    }));
    await key("Digit1");
    await notice("Save checksum failed");
    assert.equal((await stats()).ticks,later.ticks);

    // Delay one real IndexedDB read. A reset must supersede the old result.
    await page.evaluate(() => {
        const get = IDBObjectStore.prototype.get;
        IDBObjectStore.prototype.get = function (key) {
            if (!String(key).endsWith("/slot/9")) return get.call(this,key);
            const request = get.call(this,key);
            const tx = this.transaction;
            const oncomplete = tx.oncomplete;
            Object.defineProperty(tx,"oncomplete",{
                set(callback) {
                    tx.addEventListener("complete", () => { window.releaseSlot = callback; });
                },
                get() { return oncomplete; }
            });
            IDBObjectStore.prototype.get = get;
            return request;
        };
    });
    await key("Digit9");
    await page.waitForFunction(() => !!window.releaseSlot);
    await click("#reset-btn");
    await page.waitForFunction(n => window.snesStats().fields > n+5,later.fields);
    await pause();
    const before = (await stats()).ticks;
    await page.evaluate(() => window.releaseSlot());
    await page.waitForTimeout(60);
    assert.equal((await stats()).ticks,before);
}

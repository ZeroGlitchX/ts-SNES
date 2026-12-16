import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { pathToFileURL } from "node:url";
import { scene } from "./scene.mjs";
import { probe } from "./probe.mjs";
import { mkdir } from "node:fs/promises";

const browser = await chromium.launch({ channel: "chrome" });
const failures = [];
let referenceScreen;
const shots = process.env.SCREENSHOTS;
if (shots) await mkdir(shots, {recursive: true});

async function check(path, standalone) {
    const page = await browser.newPage({ hasTouch: true });
    page.on("pageerror", e => failures.push(e.message));
    page.on("request", request => {
        const url = request.url();
        if (/^https?:/.test(url) || (standalone && !request.isNavigationRequest() && url.startsWith("file:"))) failures.push(url);
    });
    await page.context().setOffline(true);
    await page.addInitScript(() => {
        window.pads = [];
        // Observe actual worklet output while Chrome is offline.
        const connect = AudioWorkletNode.prototype.connect;
        AudioWorkletNode.prototype.connect = function (destination) {
            const meter = window.meter = this.context.createAnalyser();
            meter.fftSize = 512;
            connect.call(this, meter);
            return meter.connect(destination);
        };
        window.signal = () => {
            if (!window.meter || window.meter.context.state !== "running") return false;
            const samples = new Float32Array(window.meter.fftSize);
            window.meter.getFloatTimeDomainData(samples);
            return samples.some(value => Math.abs(value) > 0.0001);
        };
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
    const image = await by("canvas").screenshot();
    if (standalone) {
        assert.equal(await page.evaluate(() => document.querySelector("canvas").getContext("2d").getImageData(124,110,1,1).data[3]), 255);
        referenceScreen = image;
    } else assert.ok(image.equals(referenceScreen), "Preview artwork must match the standalone build");
    assert.equal(await by(".transport button:disabled, .state > :disabled").count(), 5);
    for (const [width, height] of [[1440,900],[1024,768],[1280,720],[870,720],[768,1024],[390,844],[320,640]]) {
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
    assert.equal(await by("#metadata").innerText(),"LoROM · 64 KiB");
    await has("#info-status:text-is('Playing')");
    await has("#open-screen", false);
    assert.equal(await by(".transport button:disabled, .state > :disabled").count(), 3);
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
    for (const bad of [Buffer.alloc(0), Buffer.alloc(65536), probe("LoROM", {chipset:0x13})]) {
        await select("bad.sfc",bad);
        await has("#error");
        assert.equal(await by("#info-title").innerText(),"Demo.SmC");
    }
    assert.match(await by("#error").textContent(), /Super FX/);
    await page.waitForFunction(n => window.snesStats().fields > n && window.snesStats().audio, beforeBad.fields);
    await page.evaluate(bytes => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([new Uint8Array(bytes)], "Test.SFC"));
        window.dispatchEvent(new DragEvent("drop", {dataTransfer}));
    }, Array.from(probe("HiROM")));
    await has("#info-title:text-is('Test.SFC')");
    assert.equal(await by("#metadata").innerText(),"HiROM · 64 KiB");
    await has("#error",false);
    const european = probe();
    european[0x7fc0+25] = 2;
    await select("Regional.sfc", european);
    await has("#advisory");
    assert.match(await by("#advisory").innerText(), /PAL timing.*NTSC/);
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
    // The silent scheduler must continue even when AudioContext is absent.
    await page.evaluate(() => { window.AudioContext = undefined; });
    await select("Silent.sfc", scene());
    await page.waitForFunction(() => window.snesStats().fields >= 5);
    assert.equal((await stats()).audio, false);
    await click("#eject");
    await page.close();
    console.log(path + " passed layout, controls, simulated pads, sound, rendering, transport, tab suspension and file checks.");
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
    await page.setViewportSize({width:390,height:844});
    await click("#pad-setup");
    await has("[data-bind=a]");
    assert.ok(await page.locator("#pad-dialog").evaluate(d => d.scrollWidth <= d.clientWidth));
    if (shots) await page.screenshot({path:shots+"/gamepad.png"});
    await click("#pad-test");
    await connect(false);
    await has("#button-test",false);
    await click("#pad-cancel");
}

try {
    await check("dist/ts-SNES.html",true);
    await check("index.html",false);
    assert.deepEqual(failures,[]);
} finally {
    await browser.close();
}

import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { pathToFileURL } from "node:url";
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
    await by("#volume").focus();
    await page.keyboard.press("ArrowRight");
    await click("#mute");
    await page.reload();
    assert.equal(await by("#mute").getAttribute("aria-pressed"), "true");
    assert.equal(await by("#volume").inputValue(), "51");
    assert.equal(await by(".screen").getAttribute("data-display"), "crt");
    assert.equal(await by("html").getAttribute("data-theme"), "dark");
    const select = (name, buffer) => page.setInputFiles("#rom-file", {name, mimeType:"application/octet-stream", buffer});
    await select("Demo.SmC", probe("LoROM", {prefix:true}));
    await has("#info-title:text-is('Demo.SmC')");
    assert.equal(await by("#metadata").innerText(),"LoROM · 64 KiB");
    assert.match(await by("#hint").innerText(),/Preview only .*00:8000/);
    assert.equal(await by(".transport button:disabled, .state > :disabled").count(), 5);
    for (const bad of [Buffer.alloc(0), Buffer.alloc(65536), probe("LoROM", {chipset:0x13})]) {
        await select("bad.sfc",bad);
        await has("#error");
        assert.equal(await by("#info-title").innerText(),"Demo.SmC");
    }
    assert.match(await by("#error").textContent(), /Super FX/);
    await page.evaluate(bytes => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([new Uint8Array(bytes)], "Test.SFC"));
        window.dispatchEvent(new DragEvent("drop", {dataTransfer}));
    }, Array.from(probe("HiROM")));
    await has("#info-title:text-is('Test.SFC')");
    assert.equal(await by("#metadata").innerText(),"HiROM · 64 KiB");
    await has("#error",false);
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
    await checkGamepads(page, click, has);
    await page.close();
    console.log(path + " passed layout, controls, simulated pads, settings and file checks.");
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

// Foreground playback with no buttons held. No game data leaves this browser.
import { chromium, devices } from "playwright-core";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { cpus } from "node:os";
import assert from "node:assert/strict";

const [image, seconds = "10", profile = "desktop"] = process.argv.slice(2);
const duration = Number(seconds)*1000;
if (!image || !Number.isFinite(duration) || duration < 1000 || !["desktop","mobile"].includes(profile)) {
    throw Error("Usage: npm run bench -- cartridge.sfc [seconds] [desktop|mobile]");
}
const browser = await chromium.launch({channel:"chrome"});
try {
    const mobile = profile === "mobile";
    const page = await browser.newPage(mobile ? devices["Pixel 7"] : {viewport:{width:1440,height:900}});
    await page.context().setOffline(true);
    page.on("pageerror", error => { throw error; });
    console.log(browser.version(), cpus()[0].model, mobile ? "Pixel 7 viewport simulation" : "desktop");
    await page.goto(pathToFileURL("dist/ts-SNES.html").href);
    const picker = page.waitForEvent("filechooser");
    await page.click("#load-rom");
    await (await picker).setFiles(resolve(image));
    await page.waitForFunction(() => window.snesStats().fields >= 120 || !document.querySelector("#error").hidden);
    const sample = () => page.evaluate(() => {
        if (document.hidden || !window.snesStats().audio) throw Error("Playback interrupted");
        return {time:performance.now(), ...window.snesStats()};
    });
    const start = await sample();
    let last = start;
    for (;;) {
        const remaining = duration - (last.time - start.time);
        if (remaining <= 0) break;
        await page.waitForTimeout(Math.max(100, Math.min(60000, remaining)));
        const next = await sample();
        assert.ok(next.fields > last.fields);
        const elapsed = next.time - start.time;
        const emulated = (next.ticks - start.ticks)*1000/start.masterHz;
        console.log(JSON.stringify({elapsed, emulated, differenceMs:emulated-elapsed, ...next}));
        last = next;
    }
} finally {
    await browser.close();
}

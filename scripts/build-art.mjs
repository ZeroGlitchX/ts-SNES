// Bake the original standby canvas once. Normal builds use the checked-in
// output and do not require a browser or an image processing dependency.
import { readFile, writeFile } from "node:fs/promises";
import { chromium } from "playwright-core";

const master = await readFile("assets/standby.png", "base64");
const browser = await chromium.launch({ channel: "chrome" });
try {
    const page = await browser.newPage({ offline: true });
    const data = await page.evaluate(async png => {
        const image = new Image();
        image.src = "data:image/png;base64," + png;
        await image.decode();

        const canvas = document.createElement("canvas");
        canvas.width = 256;
        canvas.height = 224;
        const context = canvas.getContext("2d");
        context.imageSmoothingQuality = "high";
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const pixels = () => context.getImageData(0, 0, canvas.width, canvas.height).data;
        const original = pixels();
        const encoded = canvas.toDataURL("image/webp", 1);
        if (!encoded.startsWith("data:image/webp;base64,")) throw new Error("WebP encoder unavailable");

        // Reject a browser that applied lossy compression even at full quality.
        image.src = encoded;
        await image.decode();
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0);
        if (pixels().some((byte, i) => byte !== original[i])) throw new Error("Standby pixels changed");
        return encoded.split(",")[1];
    }, master);
    await writeFile("assets/standby.webp", data, "base64");
} finally {
    await browser.close();
}

import { copyFile, link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { build, transform } from "esbuild";

const [template, license, hashLicense, art, script, css] = await Promise.all([
    readFile("index.html", "utf8"),
    readFile("assets/press-start-2p-LICENSE.txt", "utf8"),
    readFile("node_modules/fast-sha256/LICENSE", "utf8"),
    readFile("assets/standby.webp"),
    readFile("dist/app.js", "utf8"),
    build({ entryPoints: ["styles.css"], bundle: true, minify: true, write: false,
        target: "es2022", loader: { ".woff2": "dataurl" } })
]);
const js = await transform(script, { minify: true, target: "es2022" });
const page = template
    .replace('<link rel="stylesheet" href="styles.css">', () =>
        `<style>/*\n${license.trim()}\n\nfast-sha256\n${hashLicense.trim()}\n*/\n${css.outputFiles[0].text}</style>`)
    .replace('src="assets/standby.webp"', () => `src="data:image/webp;base64,${art.toString("base64")}"`)
    .replace('<script defer src="dist/app.js"></script>', () => `<script type="module">${js.code}</script>`);

if (/<(?:script|link|img)\b[^>]*\b(?:src|href)="(?!data:)/i.test(page)
    || /(?:^|[:\s,])url\((?!["']?data:)/i.test(css.outputFiles[0].text)) {
    throw new Error("Standalone preview still references an external file");
}
await mkdir("dist/app", { recursive: true });
// Keep both documented entry points usable as ordinary, portable files.
const standalone = "dist/ts-SNES.html";
const index = "dist/app/index.html";
await writeFile(standalone, page);
await rm(index, { force: true });
try {
    await link(standalone, index);
} catch (error) {
    // Filesystems such as FAT and mounts spanning devices may lack hard links.
    if (!["EXDEV", "EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) throw error;
    await copyFile(standalone, index);
}
console.log(`Built ${standalone} (${Buffer.byteLength(page)} bytes)`);

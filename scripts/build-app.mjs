import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build, transform } from "esbuild";

const [template, license, hashLicense, art, script, css] = await Promise.all([
    readFile("index.html", "utf8"),
    readFile("assets/press-start-2p-LICENSE.txt", "utf8"),
    readFile("node_modules/fast-sha256/LICENSE", "utf8"),
    readFile("assets/standby.png"),
    readFile("dist/app.js", "utf8"),
    build({ entryPoints: ["styles.css"], bundle: true, minify: true, write: false,
        target: "es2022", loader: { ".woff2": "dataurl" } })
]);
const js = await transform(script, { minify: true, target: "es2022" });
const page = template
    .replace('<link rel="stylesheet" href="styles.css">', () =>
        `<style>/*\n${license.trim()}\n\nfast-sha256\n${hashLicense.trim()}\n*/\n${css.outputFiles[0].text}</style>`)
    .replace('src="assets/standby.png"', () => `src="data:image/png;base64,${art.toString("base64")}"`)
    .replace('<script defer src="dist/app.js"></script>', () => `<script type="module">${js.code}</script>`);

if (/<(?:script|link|img)\b[^>]*\b(?:src|href)="(?!data:)/i.test(page)
    || /(?:^|[:\s,])url\((?!["']?data:)/i.test(css.outputFiles[0].text)) {
    throw new Error("Standalone preview still references an external file");
}
await mkdir("dist/app", { recursive: true });
await writeFile("dist/app/index.html", page);
await writeFile("dist/ts-SNES.html", page);

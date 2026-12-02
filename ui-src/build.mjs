import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, "..", "ui");
const outHtml = resolve(outDir, "app.html");

const result = await build({
  entryPoints: [resolve(__dirname, "main.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  write: false,
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const cssCode = readFileSync(resolve(__dirname, "styles.css"), "utf-8");

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Context Handoff</title>
<style>${cssCode}</style>
</head>
<body>
<div id="app"></div>
<script>${jsCode}</script>
</body>
</html>
`;

mkdirSync(outDir, { recursive: true });
writeFileSync(outHtml, html, "utf-8");
console.log(`Built ${outHtml} (${Buffer.byteLength(html, "utf-8").toLocaleString()} bytes)`);

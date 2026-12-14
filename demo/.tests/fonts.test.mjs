// .tests/fonts.test.mjs

// `tonka build` cutting fonts on a project made up here, which names its icons every way
// the kit does, one only in its `app.jsx` and one only in a stylesheet.
// `-l` keeps the glyphs those names draw, `FILL` 1 included, and drops icons nobody names;
// `-t` keeps whatever the characters of scripts and styles reach, those icons too,
// and drops the characters neither holds.
// `icons.woff2` is a cut of Material Symbols Outlined by Google, under Apache License 2.0.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fontverter from "fontverter";
import * as hb from "harfbuzzjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TONKA = path.join(HERE, "..", "..", "tonka.js");
const FIXTURE = path.join(HERE, "icons.woff2");
const FAMILY = "Material Symbols Outlined";

let pass = 0, fail = 0;

function ok(name, cond) {
  if(cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}`);
}

// Each icon the project names, and how
const NAMED = [
  ["close", "Icon name"],
  ["check", "icon attribute"],
  ["delete", "icon key"],
  ["search", "icon property"],
  ["check_circle", "map value"],
  ["home", "tag text"],
  ["menu", "only in app.jsx"],
  ["schedule", "only in a stylesheet"],
];

// Icons of the font that nobody names, spelled with letters the names use
const UNNAMED = ["lock", "share", "cloud", "chat"];

const FILES = {
  "app.html": `<!DOCTYPE html>
<html>
<head>
  <link rel="stylesheet" href="styles/icons.css">
</head>
<body>
  <script type="text/babel" src="app.jsx"></script>
</body>
</html>`,
  "styles/icons.css": `
@font-face {
  font-family: "${FAMILY}";
  font-weight: 100 700;
  src: url("fonts/icons.woff2") format("woff2");
}
.icon { font-family: "${FAMILY}"; }
.late::after { content: "schedule"; }`,
  "scripts/View.jsx": `
const KIND = { ok: "check_circle" };
const ROWS = [{ icon: "delete" }];
function arm(button) { button.icon = "search"; }
const View = () => (
  <div>
    <Icon name="close" />
    <Button icon="check" />
    <span class="icon">home</span>
  </div>
);`,
  "app.jsx": "const Main = () => <Button icon=\"menu\" />;",
};

// The page built from `dir` with `flags`, and what the build printed
function build(dir, flags) {
  const run = spawnSync(process.execPath, [TONKA, "build", dir, ...flags], { encoding: "utf8" });
  const file = path.join(dir, "index.html");
  const page = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  fs.rmSync(file, { force: true });
  return { page, log: run.stdout };
}

// A word in the font of `bytes` at `FILL` 0 or 1: the outline of its one glyph,
// or null when the font has no single glyph for it.
async function drawer(bytes) {
  const sfnt = await fontverter.convert(bytes, "sfnt");
  const font = new hb.Font(new hb.Face(new hb.Blob(sfnt)));
  return (word, fill) => {
    font.setVariations([new hb.Variation("FILL", fill)]);
    const buffer = new hb.Buffer();
    buffer.addText(word);
    buffer.guessSegmentProperties();
    hb.shape(font, buffer);
    const glyphs = buffer.getGlyphInfos();
    return glyphs.length === 1 ? font.glyphToPath(glyphs[0].codepoint) : null;
  };
}

// The drawer of the font a built page carries inline, one that draws nothing without it
async function inlineDrawer(page) {
  const data = page.match(/url\(data:font\/woff2;base64,([^)]+)\)/)?.[1];
  return data ? drawer(Buffer.from(data, "base64")) : () => null;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tonka-fonts-"));
for(const [file, text] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}
fs.mkdirSync(path.join(dir, "fonts"));
fs.copyFileSync(FIXTURE, path.join(dir, "fonts", "icons.woff2"));
const source = await drawer(fs.readFileSync(FIXTURE));

const icons = await inlineDrawer(build(dir, ["-l", FAMILY]).page);
for(const [name, how] of NAMED) {
  const kept = [0, 1].every(fill => icons(name, fill) && icons(name, fill) === source(name, fill));
  ok(`-l keeps ${name} (${how}) as drawn at FILL 0 and 1`, kept);
}
ok("-l drops icons nobody names", UNNAMED.every(name => icons(name, 0) === null));

const text = await inlineDrawer(build(dir, ["-t", FAMILY]).page);
const reached = UNNAMED.every(name => text(name, 0) === source(name, 0));
ok("-t keeps icons the characters reach", reached);
ok("-t drops characters neither scripts nor styles hold", text("z", 0) !== source("z", 0));

const { log } = build(dir, ["-l", "Material Symbols"]);
ok("-l naming no family in use says so", log.includes(`No font family "Material Symbols" in use`));

fs.rmSync(dir, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

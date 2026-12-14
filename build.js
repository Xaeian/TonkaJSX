// build.js

// One project packed into one `index.html`: styles and scripts inlined, JSX compiled,
// both minified, and on request remote assets, fonts and SVGs pulled in.

import fs from "fs";
import path from "path";
import http from "http";
import https from "https";
import { useProject, readFile, fileList, bodyScripts, loadBabel, loadVars, replaceVars, hasFlag,
  getFlagValues, flagLimit, JSX_OPTIONS, COLOR as c, Log } from "./utils.js";

const PATH = useProject();

const bytes = (s) => Buffer.byteLength(String(s || ""), "utf8");

const kb = (n) => (n / 1024).toFixed(1);

const size = (n) => n === Infinity ? "no limit" : `${kb(n)}kB`;

// A file over its ceiling stays where it was, so the page reaches for it by address
const external = [];
function tooBig(name, len, max, flag) {
  external.push(`${name} ${size(len)} > ${size(max)} (${flag})`);
  Log.warn(`Too large for ${flag}: ${name} (${size(len)} > ${size(max)})`);
}

const removeExternalTags = (html) => {
  const linkRe = /<link\b[^>]*href=["'](?:\.?\/)?styles\/[^"']+\.css[^"']*["'][^>]*>\s*/gi;
  const scriptRe = new RegExp(/<script\b[^>]*src=["'](?:\.?\/)?scripts\/[^"']+\.(?:js|jsx)/.source
    + /[^"']*["'][^>]*>\s*<\/script>\s*/.source, "gi");
  return html.replace(linkRe, "").replace(scriptRe, "");
};

const removeBabelTags = (html) => {
  const re = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>\s*/gi;
  const removed = [];
  const out = html.replace(re, (tag, src) => {
    const s = String(src || "").trim().toLowerCase();
    const hit = s.includes("babel") && (s.includes("standalone")
      || s.includes("@babel")
      || /(^|\/)babel(\.min)?\.js(\?|#|$)/i.test(s));
    if(!hit) return tag;
    removed.push(String(src || "").trim());
    return "";
  });
  return { html: out, removed };
};

const injectBefore = (html, needle, block) => {
  const i = html.toLowerCase().lastIndexOf(needle.toLowerCase());
  if(i < 0) return null;
  return html.slice(0, i) + block + html.slice(i);
};

const minifyCss = (css) => {
  css = String(css || "");
  let out = "", q = null;
  for(let i = 0; i < css.length; i++) {
    const ch = css[i];
    if(q) {
      if(ch === "\\") { out += ch; if(i + 1 < css.length) out += css[++i]; continue; }
      if(ch === q) q = null;
      out += ch;
      continue;
    }
    if(ch === "'" || ch === '"') { q = ch; out += ch; continue; }
    if(ch === "/" && css[i + 1] === "*") {
      i += 2;
      while(i < css.length && !(css[i] === "*" && css[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  out = out.replace(/\s+/g, " ");
  out = out.replace(/\s*([{}:;,>+~])\s*/g, "$1");
  out = out.replace(/;}/g, "}");
  return out.trim();
};

async function minifyCssSmart(css) {
  css = String(css || "");
  try {
    const lc = await import("lightningcss");
    const { code } = lc.transform({
      filename: "bundle.css",
      code: Buffer.from(css),
      minify: true
    });
    return Buffer.from(code).toString("utf8").trim();
  }
  catch(e) {
    const msg = String(e?.message || e);
    const missing = e?.code === "ERR_MODULE_NOT_FOUND"
      || /Cannot find (package|module) 'lightningcss'/i.test(msg);
    if(missing) {
      Log.warn("lightningcss missing: CSS basic minify only");
      Log.run("npm i -D lightningcss");
    }
    else {
      Log.warn("lightningcss failed: CSS basic minify only");
      Log.info(msg);
    }
    return minifyCss(css);
  }
}

async function minifyJs(js) {
  try {
    const terser = await import("terser");
    const r = await terser.minify(String(js || ""), {
      ecma: 2020,
      toplevel: true,
      compress: {
        defaults: true,
        passes: 3,
        toplevel: true,
        keep_fargs: false,
        // Babel exists only in dev, folding it drops the jsx.js preset bootstrap
        global_defs: { Babel: undefined }
      },
      mangle: {
        toplevel: true,
        keep_fnames: true,
        keep_classnames: true
      },
      format: { comments: false }
    });
    return r?.code || "";
  }
  catch(e) {
    Log.warn("Terser missing: JS not minified");
    Log.run("npm i -D terser");
    return String(js || "");
  }
}

const isRemoteUrl = (u) => /^(https?:)?\/\//i.test(String(u || "").trim());
const normRemoteUrl = (u) => {
  u = String(u || "").trim();
  if(u.startsWith("//")) return "https:" + u;
  return u;
};

/** Remote CSS and JS of the head, each with the tag that asked for it; `html` is untouched. */
function findRemoteHeadAssets(html) {
  const m = html.match(/<head\b[^>]*>[\s\S]*?<\/head>/i);
  if(!m) return { css: [], js: [] };
  const head = m[0];
  const css = [], js = [];
  const seen = new Set();
  const take = (arr, url, tag) => {
    url = normRemoteUrl(url);
    const k = url.toLowerCase();
    if(seen.has(k)) return;
    seen.add(k);
    arr.push({ url, tag });
  };
  for(const [tag] of head.matchAll(/[ \t]*<link\b[^>]*>[ \t]*(?:\r?\n)?/gi)) {
    const hrefM = tag.match(/\bhref=["']([^"']+)["']/i);
    if(!hrefM) continue;
    const href = String(hrefM[1] || "").trim();
    if(!isRemoteUrl(href)) continue;
    const relM = tag.match(/\brel=["']([^"']+)["']/i);
    const rel = String(relM?.[1] || "").toLowerCase();
    const p = href.split("#")[0].split("?")[0].toLowerCase();
    if(!rel.includes("stylesheet") && !p.endsWith(".css")) continue;
    take(css, href, tag);
  }
  const srcRe = /[ \t]*<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>\s*<\/script>[ \t]*(?:\r?\n)?/gi;
  for(const [tag, src] of head.matchAll(srcRe)) {
    const url = String(src || "").trim();
    if(!isRemoteUrl(url)) continue;
    const p = url.split("#")[0].split("?")[0].toLowerCase();
    if(!p || p.startsWith("data:")) continue;
    take(js, url, tag);
  }
  return { css, js };
}

function fetchBytes(url, depth = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); }
    catch(e) { reject(new Error(`Bad URL: ${url}`)); return; }
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(u, {
      method: "GET",
      headers: {
        "user-agent": "inline-remote",
        "accept": "*/*",
        "accept-encoding": "identity"
      }
    }, (res) => {
      const sc = res.statusCode || 0;
      const loc = res.headers?.location;
      if([301, 302, 303, 307, 308].includes(sc) && loc && depth < 5) {
        res.resume();
        const next = new URL(loc, u).toString();
        resolve(fetchBytes(next, depth + 1));
        return;
      }
      if(sc < 200 || sc >= 300) {
        res.resume();
        reject(new Error(`HTTP ${sc} ${url}`));
        return;
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("error", (e) => reject(new Error(`${url}: ${e?.message || e}`)));
    req.end();
  });
}

const fetchText = async (url) => (await fetchBytes(url)).toString("utf8");

/** Bodies that fit under `max`, with the tags they came from for the caller to drop. */
async function fetchWithin(items, label, max) {
  if(!items.length) return { code: "", taken: [] };
  Log.ok(`REMOTE ${label}:${items.length}`);
  const out = [], taken = [];
  for(const { url, tag } of items) {
    Log.info(`+ ${url}`);
    const text = await fetchText(url);
    const len = bytes(text);
    if(len > max) { tooBig(url, len, max, "-i"); continue; }
    Log.info(`  bytes:${len}`);
    out.push(String(text || "").trimEnd());
    taken.push(tag);
  }
  return { code: out.join("\n"), taken };
}

//------------------------------------------------------------------------------------- Font lookup

const FONT_FILE = /\.(?:woff2?|ttf|otf)$/i;

// Every font file the project carries, wherever it sits, keyed by its path from the
// project root. No folder name is a convention, so any layout is read the same way.
function fontIndex(root) {
  const out = [];
  const walk = (dir, rel) => {
    for(const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if(entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const at = rel ? `${rel}/${entry.name}` : entry.name;
      if(entry.isDirectory()) walk(path.join(dir, entry.name), at);
      else if(FONT_FILE.test(entry.name)) out.push({ file: path.join(dir, entry.name), rel: at });
    }
  };
  if(fs.existsSync(root)) walk(root, "");
  return out;
}

// The src path without host or query, then every shorter tail of it:
// "inter/400-italic.woff2" first, "400-italic.woff2" after.
function pathTails(ref) {
  const parts = ref.replace(/^\w+:\/\/[^/]+/, "").replace(/[?#].*$/, "")
    .split("/").filter(part => part && part !== "." && part !== "..");
  return parts.map((_, i) => parts.slice(i).join("/"));
}

/**
 * The local file a font `src` points at, or null when the project does not carry it.
 * The longest tail of the src path that ends a file path wins, so a remote url finds a
 * mirrored folder and a bare name finds the file whatever folder holds it.
 * Nothing is guessed here: a miss means the caller reaches for the address instead.
 */
function findFont(ref, index) {
  for(const tail of pathTails(ref)) {
    const hit = index.find(entry => entry.rel === tail || entry.rel.endsWith(`/${tail}`));
    if(hit) return hit;
  }
  return null;
}

/**
 * The bytes behind a font `src`, with the name to report them under, or null when neither
 * the project nor the network gives them up.
 * What the project carries is read from disk, the rest comes from the address the
 * `@font-face` already states, so a project holding no fonts still builds whole.
 */
async function fontBytes(ref, index) {
  const found = findFont(ref, index);
  if(found) return { buf: fs.readFileSync(found.file), name: path.basename(found.rel) };
  if(!/^https?:/i.test(ref)) return null;
  const name = path.basename(ref.replace(/[?#].*$/, ""));
  try {
    const buf = await fetchBytes(ref);
    Log.info(`  fetched: ${name} (${kb(buf.length)}kB)`);
    return { buf, name };
  }
  catch(e) {
    Log.warn(`Font fetch failed: ${ref} (${e?.message || e})`);
    return null;
  }
}

async function processFonts(css, projectDir, scripts, subsetText, subsetLigature, max) {
  const faces = [];
  const cssBody = css.replace(/@font-face\s*\{[^}]+\}/g, block => {
    faces.push(block); return "";
  });

  // Detect used font-family names (check if defined name appears in rest of CSS)
  const defined = new Set();
  for(const f of faces) {
    const fam = f.match(/font-family:\s*["']?([^"';,}]+)/)?.[1]?.trim().replace(/["']/g, "");
    if(fam) defined.add(fam);
  }
  const usedFamilies = new Set();
  for(const fam of defined) {
    if(cssBody.includes(fam)) usedFamilies.add(fam);
  }
  // A family that no face in use answers to would leave its flag doing nothing
  for(const fam of subsetText) {
    if(!usedFamilies.has(fam)) Log.warn(`No font family "${fam}" in use for -t`);
  }
  for(const fam of subsetLigature) {
    if(!usedFamilies.has(fam)) Log.warn(`No font family "${fam}" in use for -l`);
  }
  if(!faces.length) return css;

  // Detect used weights (shorthand `font: 500 11px` + `font-weight: 600`)
  const usedWeights = new Set(["400"]);
  for(const m of cssBody.matchAll(/font-weight:\s*(\d+)/g)) usedWeights.add(m[1]);
  for(const m of cssBody.matchAll(/font:\s*(\d{3})\b/g)) usedWeights.add(m[1]);
  // Detect italic usage (`font-style: italic` or shorthand `font: italic ...`)
  const usesItalic = /font-style:\s*italic/i.test(cssBody)
    || /font:\s*italic\b/i.test(cssBody);

  // Filter @font-face to only used entries
  let kept = 0, skipped = 0;
  const keptFaces = faces.filter(block => {
    const fam = block.match(/font-family:\s*["']?([^"';,}]+)/)?.[1]?.trim().replace(/["']/g, "");
    const wm = block.match(/font-weight:\s*(\d+)(?:\s+(\d+))?/);
    const style = block.match(/font-style:\s*(\w+)/)?.[1] || "normal";
    if(!fam || !usedFamilies.has(fam)) { skipped++; return false; }
    if(style === "italic" && !usesItalic) { skipped++; return false; }
    if(wm && !wm[2] && !usedWeights.has(wm[1])) { skipped++; return false; }
    kept++; return true;
  });

  Log.ok(`Fonts:${kept} (${skipped} skipped)`);
  for(const f of keptFaces) {
    const fam = f.match(/font-family:\s*["']?([^"';,}]+)/)?.[1]?.trim();
    const wm = f.match(/font-weight:\s*(\d+)(?:\s+(\d+))?/);
    const w = wm ? (wm[2] ? `${wm[1]}-${wm[2]}` : wm[1]) : "400";
    const s = f.match(/font-style:\s*(\w+)/)?.[1] || "normal";
    Log.info(`+ ${fam} ${w}${s === "italic" ? " italic" : ""}`);
  }

  const cutting = subsetText.length > 0 || subsetLigature.length > 0;
  const tools = cutting ? await loadFontTools() : null;
  // A name or a character may stand in a stylesheet alone, as `content: "●"`
  const text = `${scripts}\n${cssBody}`;
  if(tools && subsetText.length) Log.info(`  text chars: ${new Set(text).size} unique`);

  // Every kept face becomes a data uri, cut down first where that was asked for
  const index = fontIndex(projectDir);
  const inlined = [];
  for(const block of keptFaces) {
    const fam = block.match(/font-family:\s*["']?([^"';,}]+)/)?.[1]?.trim().replace(/["']/g, "");
    const srcMatch = block.match(/url\(["']?([^"')]+)["']?\)/);
    if(!srcMatch) { inlined.push(block); continue; }
    const source = await fontBytes(srcMatch[1], index);
    if(!source) {
      Log.warn(`Font missing: ${srcMatch[1]}`);
      inlined.push(block); continue;
    }
    let { buf, name } = source;
    let subsetted = false;
    const icons = subsetLigature.includes(fam);
    if(tools && (icons || subsetText.includes(fam))) {
      const before = buf.length;
      try {
        buf = await cutFace(tools, buf, text, icons);
        subsetted = true;
        Log.info(`  subset: ${name} ${kb(before)}kB → ${kb(buf.length)}kB`);
      }
      catch(e) { Log.warn(`  subset failed: ${name} (${e?.message || e})`); }
    }
    // A cut face is already as small as it gets, so only a whole one meets the ceiling
    if(!subsetted && buf.length > max) {
      tooBig(name, buf.length, max, "-f");
      inlined.push(block);
      continue;
    }
    // Subsetting answers in woff2 whatever went in, and both the type and the hint that
    // follows the url have to name what the data now is.
    const ext = subsetted ? "woff2" : name.split(".").pop().toLowerCase();
    const mime = { woff2: "font/woff2", woff: "font/woff", otf: "font/otf" }[ext] || "font/ttf";
    Log.info(`  inline: ${name} (${kb(buf.length)}kB)`);
    let face = block.replace(srcMatch[0], `url(data:${mime};base64,${buf.toString("base64")})`);
    if(subsetted) face = face.replace(/format\(\s*["']?[\w-]+["']?\s*\)/i, `format("woff2")`);
    inlined.push(face);
  }
  return inlined.join("\n") + "\n" + cssBody;
}

//------------------------------------------------------------------------------- Font cut (-t, -l)

// HarfBuzz to shape and to cut, fontverter to unpack and pack woff2, or null without them.
// `harfbuzzjs` wraps shaping only, so cutting goes through the bare exports of its second module.
async function loadFontTools() {
  try {
    const hb = await import("harfbuzzjs");
    const { default: fontverter } = await import("fontverter");
    const url = import.meta.resolve("harfbuzzjs/dist/harfbuzz-subset.wasm");
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(new URL(url)));
    instance.exports._initialize();
    return { hb, fontverter, subset: instance.exports };
  }
  catch {
    Log.warn("harfbuzzjs or fontverter missing: fonts not subsetted");
    Log.run("npm i -D harfbuzzjs fontverter");
    return null;
  }
}

// One face cut for -l to the icon names `text` spells, or for -t to every character
// it holds, and packed as woff2.
async function cutFace({ hb, fontverter, subset }, buf, text, icons) {
  const ttf = Buffer.from(await fontverter.convert(buf, "sfnt"));
  let cut;
  if(icons) {
    const { names, glyphs } = iconGlyphs(hb, ttf, text);
    const shown = names.slice(0, 12).join(", ") + (names.length > 12 ? "…" : "");
    Log.info(`  ligatures: ${names.length} (${shown})`);
    if(!names.length) Log.warn("No icon names found for -l: every icon is cut away");
    // The letters stay, as a name is typed with them
    const letters = [...new Set(names.join(""))].map(ch => ch.codePointAt(0));
    cut = cutFont(subset, ttf, { unicodes: letters, glyphs });
  }
  else {
    const chars = [...new Set(text)].map(ch => ch.codePointAt(0));
    cut = cutFont(subset, ttf, { unicodes: chars, closure: true });
  }
  return Buffer.from(await fontverter.convert(cut, "woff2", "sfnt"));
}

// Icon names in `text`, with the glyphs that draw them.
// A name is any word in quotes or between tags that the font shapes into a single glyph:
// the font decides, whatever way a script or a stylesheet passes the word on.
// Each name is shaped at both ends and the default of every axis, since past some value
// a font may swap in a glyph of its own, as Material Symbols does at `FILL` 1.
function iconGlyphs(hb, ttf, text) {
  const face = new hb.Face(new hb.Blob(ttf));
  const font = new hb.Font(face);
  const shape = (word) => {
    const buffer = new hb.Buffer();
    buffer.addText(word);
    buffer.guessSegmentProperties();
    hb.shape(font, buffer);
    return buffer.getGlyphInfos().map(info => info.codepoint); // a glyph number once shaped
  };
  const words = new Set();
  for(const m of text.matchAll(/["'`]([a-z0-9_]+)["'`]|>\s*([a-z0-9_]+)\s*</g)) {
    words.add(m[1] ?? m[2]);
  }
  // A single character is one glyph without being a name
  const names = [...words].filter(word => word.length > 1 && shape(word).length === 1);
  let points = [[]];
  for(const axis of Object.values(face.getAxisInfos())) {
    points = points.flatMap(point => [axis.min, axis.default, axis.max]
      .map(value => [...point, new hb.Variation(axis.tag, value)]));
  }
  const glyphs = new Set();
  for(const point of points) {
    font.setVariations(point);
    for(const name of names) shape(name).forEach(glyph => glyphs.add(glyph));
  }
  return { names, glyphs };
}

const HB_MEMORY_MODE_WRITABLE = 2;
const HB_SUBSET_SETS_LAYOUT_FEATURE_TAG = 6;
const HB_SUBSET_FLAGS_NO_LAYOUT_CLOSURE = 0x200;

// A font cut to `unicodes` and `glyphs` with every layout feature, as TrueType bytes.
// `closure` also keeps what the substitutions reach from them, as a text font needs;
// an icon font goes without, since from its letters they reach nearly every icon.
function cutFont(subset, ttf, { unicodes = [], glyphs = [], closure = false }) {
  const data = subset.malloc(ttf.length);
  new Uint8Array(subset.memory.buffer).set(ttf, data);
  const blob = subset.hb_blob_create(data, ttf.length, HB_MEMORY_MODE_WRITABLE, 0, 0);
  const face = subset.hb_face_create(blob, 0);
  subset.hb_blob_destroy(blob);
  const input = subset.hb_subset_input_create_or_fail();
  const features = subset.hb_subset_input_set(input, HB_SUBSET_SETS_LAYOUT_FEATURE_TAG);
  subset.hb_set_clear(features);
  subset.hb_set_invert(features); // empty, then inverted: every feature
  if(!closure) {
    const flags = subset.hb_subset_input_get_flags(input) | HB_SUBSET_FLAGS_NO_LAYOUT_CLOSURE;
    subset.hb_subset_input_set_flags(input, flags);
  }
  const unicodeSet = subset.hb_subset_input_unicode_set(input);
  for(const unicode of unicodes) subset.hb_set_add(unicodeSet, unicode);
  const glyphSet = subset.hb_subset_input_glyph_set(input);
  for(const glyph of glyphs) subset.hb_set_add(glyphSet, glyph);
  const cut = subset.hb_subset_or_fail(face, input);
  subset.hb_subset_input_destroy(input);
  let out = null;
  if(cut) {
    // The cut still reads the source tables, so the source goes only after this copy
    const result = subset.hb_face_reference_blob(cut);
    const at = subset.hb_blob_get_data(result, 0);
    const length = subset.hb_blob_get_length(result);
    out = Buffer.from(new Uint8Array(subset.memory.buffer, at, length));
    subset.hb_blob_destroy(result);
    subset.hb_face_destroy(cut);
  }
  subset.hb_face_destroy(face);
  subset.free(data);
  if(!out) throw new Error("HarfBuzz refused the cut");
  return out;
}

//--------------------------------------------------------------------------------- SVG inline (-s)

async function inlineSvgs(code, baseDir, max) {
  const refs = new Set();
  for(const m of code.matchAll(/["']([^"']*\.svg)["']/g)) refs.add(m[1]);
  if(!refs.size) return code;
  let optimize = null;
  try {
    const svgo = await import("svgo");
    optimize = (s) => svgo.optimize(s, { multipass: true, plugins: ["preset-default"] }).data;
  }
  catch {
    Log.warn("svgo missing: SVGs not optimized");
    Log.run("npm i -D svgo");
  }
  for(const ref of refs) {
    const fp = path.join(baseDir, ref);
    if(!fs.existsSync(fp)) continue;
    let svg = fs.readFileSync(fp, "utf8");
    const b0 = bytes(svg);
    if(optimize) svg = optimize(svg);
    const len = bytes(svg);
    if(len > max) { tooBig(ref, len, max, "-s"); continue; }
    const uri = `data:image/svg+xml,${encodeURIComponent(svg)}`;
    code = code.split(`"${ref}"`).join(`"${uri}"`);
    code = code.split(`'${ref}'`).join(`'${uri}'`);
    Log.ok(`SVG inline: ${ref} (${b0} → ${bytes(svg)})`);
  }
  return code;
}

//---------------------------------------------------------------------------- Pre-compression (-c)

async function precompress(filePath) {
  const { gzip, brotliCompress, constants } = await import("node:zlib");
  const { promisify } = await import("node:util");
  const gz = promisify(gzip);
  const br = promisify(brotliCompress);
  const input = fs.readFileSync(filePath);
  const gzipped = await gz(input, { level: constants.Z_BEST_COMPRESSION });
  fs.writeFileSync(filePath + ".gz", gzipped);
  const brotlied = await br(input, { params: {
    [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
    [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
    [constants.BROTLI_PARAM_SIZE_HINT]: input.length,
  }});
  fs.writeFileSync(filePath + ".br", brotlied);
  const fmt = (b) => (b / 1024).toFixed(1) + "kB";
  Log.ok(`Compress: ${fmt(input.length)} → gz:${fmt(gzipped.length)} br:${fmt(brotlied.length)}`);
}

async function build() {
  Log.head(`Build ${c.grey}${PATH}${c.reset}`);
  const remoteMax = flagLimit("--inline-remote", "-i");
  const svgMax = flagLimit("--svg", "-s");
  const fontFlag = flagLimit("--fonts", "-f");
  const compress = hasFlag("--compress", "-c");
  const subsetText = getFlagValues("--subset-text", "-t");
  const subsetLigature = getFlagValues("--subset-ligature", "-l");
  // -t and -l pull fonts in without -f, and then nothing bounds them
  const fontMax = fontFlag ?? Infinity;
  const fonts = fontFlag !== null || subsetText.length > 0 || subsetLigature.length > 0;
  const vars = loadVars("build");
  if(Object.keys(vars).length)
    Log.ok(`Vars:${Object.keys(vars).length} (${Object.keys(vars).join(", ")})`);
  if(remoteMax !== null) Log.warn(`-i inline-remote enabled (${size(remoteMax)})`);
  if(fonts) Log.ok(`-f fonts enabled (${size(fontMax)})`);
  if(svgMax !== null) Log.ok(`-s svg enabled (${size(svgMax)})`);
  if(compress) Log.ok("-c compress enabled");
  if(subsetText.length) Log.ok(`-t subset-text: ${subsetText.join(", ")}`);
  if(subsetLigature.length) Log.ok(`-l subset-ligature: ${subsetLigature.join(", ")}`);
  const indexPath = path.join(PATH, "app.html");
  if(!fs.existsSync(indexPath)) throw new Error("app.html not found in PATH");
  let html = readFile(indexPath);
  if(html == null) throw new Error("app.html read failed");
  const r = removeBabelTags(html);
  html = r.html;
  if(r.removed.length) {
    Log.ok(`Babel script removed`);
    for(const s of r.removed) Log.info(`- ${s}`);
  }
  let remoteCss = "", remoteJs = "";
  if(remoteMax !== null) {
    const found = findRemoteHeadAssets(html);
    if(found.css.length || found.js.length) {
      const css = await fetchWithin(found.css, "CSS", remoteMax);
      const js = await fetchWithin(found.js, "JS", remoteMax);
      remoteCss = css.code;
      remoteJs = js.code;
      // A tag leaves the document only once its body sits in the bundle
      for(const tag of [...css.taken, ...js.taken]) html = html.split(tag).join("");
    } else {
      Log.warn("INLINE REMOTE: no remote CSS/JS found in <head>");
    }
  }
  const m = html.match(/\n([ \t]*)<head/);
  const space = m ? m[1] : "";  // `<head>` indent, empty at column 0
  const step = space || "  ";   // one level, two spaces when `<head>` shows none
  const space2 = space + step;  // children of `<head>` and `<body>`
  const cssDir = path.join(PATH, "styles");
  const cssList = fileList(cssDir, [".css"]);
  Log.ok(`CSS:${cssList.length}`);
  for(const f of cssList) Log.info(`+ styles/${f}`);
  let cssBundleLocal = cssList.length ? cssList.map(f => {
    const t = readFile(path.join(cssDir, ...String(f).split(/[\\/]+/)));
    if(t == null) throw new Error(`Missing: styles/${f}`);
    return t.trimEnd();
  }).join("\n") : "";
  let cssBundle = [remoteCss, cssBundleLocal].filter(Boolean).join("\n");
  if(cssBundle) {
    cssBundle = replaceVars(cssBundle, vars);
    const b0 = bytes(cssBundle);
    cssBundle = await minifyCssSmart(cssBundle);
    Log.ok(`CSS min: ${b0} → ${bytes(cssBundle)}`);
  }
  else Log.warn("CSS bundle empty");
  const jsDir = path.join(PATH, "scripts");
  const jsList = fileList(jsDir, [".js"]);
  const jsxList = fileList(jsDir, [".jsx"]);
  const body = bodyScripts(html);
  const add = body.scripts;
  html = body.html;
  for(const p of add) (p.toLowerCase().endsWith(".jsx") ? jsxList : jsList).push(`../${p}`);
  for(const p of add) Log.info(`+ ${p}`);
  Log.ok(`JS:${jsList.length} JSX:${jsxList.length} BODY:${add.length}`);
  for(const f of jsList) Log.info(`+ scripts/${f}`);
  for(const f of jsxList) Log.info(`+ scripts/${f}`);
  const joined = (files) => files.map(f => {
    const t = readFile(path.join(jsDir, ...String(f).split(/[\\/]+/)));
    if(t == null) throw new Error(`Missing: scripts/${f}`);
    return t.trimEnd();
  }).join("\n;\n");
  // Only the JSX goes through Babel, as one piece: a .js has nothing for it to turn into
  // calls, and a remote script arrives built. The bundle keeps the load order, .js first.
  // Past 500kB of input Babel drops to a compact generator and says so on the console,
  // and one inlined crypto library is enough to get there.
  const remote = replaceVars(String(remoteJs || "").trimEnd(), vars);
  const plain = replaceVars(joined(jsList), vars);
  const local = replaceVars(joined(jsxList), vars);
  let compiled = "";
  if(local) {
    const { babel, jsxPlugin } = await loadBabel();
    Log.ok("Babel: JSX → JS");
    const jsx = [jsxPlugin, JSX_OPTIONS];
    const out = babel.transformSync(local, {
      filename: "scripts.jsx",
      babelrc: false,
      configFile: false,
      sourceType: "unambiguous",
      comments: false,
      plugins: [jsx],
    });
    compiled = out?.code || "";
    if(!compiled) Log.warn("Babel returned empty output");
  }
  let jsBundle = [remote, plain, compiled].filter(Boolean).join("\n;\n");
  if(jsBundle) {
    const b0 = bytes(jsBundle);
    jsBundle = await minifyJs(jsBundle);
    Log.ok(`JS min: ${b0} → ${bytes(jsBundle)}`);
  }
  else Log.warn("JS bundle empty");
  if(svgMax !== null && jsBundle) jsBundle = await inlineSvgs(jsBundle, PATH, svgMax);
  if(fonts && cssBundle) {
    // A face is looked up among the project files whatever folder holds them, and one
    // the project does not carry is fetched from the address its @font-face states.
    // A cut reads the page's own scripts as they enter the bundle.
    cssBundle = await processFonts(cssBundle, PATH, `${plain}\n${local}`, subsetText,
      subsetLigature, fontMax);
  }
  html = removeExternalTags(html);

  if(cssBundle) {
    // `space` already sits before `</head>`, so only `step` is added
    const styleBlock = `${step}<style>\n${cssBundle}\n${space2}</style>\n${space}`;
    const next = injectBefore(html, `</head>`, styleBlock);
    if(!next) throw new Error("Missing </head> in HTML");
    html = next;
    Log.ok("Injected <style> CSS");
  }
  if(jsBundle) {
    const scriptBlock = `<script>\n${jsBundle}\n${space2}</script>\n${space}`;
    const next = injectBefore(html, "</body>", scriptBlock);
    if(!next) throw new Error("Missing </body> in HTML");
    html = next;
    Log.ok("Injected <script> JS");
  }
  html = replaceVars(html, vars);
  const outPath = path.join(PATH, "index.html");
  fs.writeFileSync(outPath, html, "utf8");
  const shown = `${c.grey}${PATH}${path.sep}${c.orange}index.html${c.reset}`;
  Log.ok(`Wrote ${shown} (${size(fs.statSync(outPath).size)})`);
  if(external.length) {
    Log.warn(`Left external:${external.length}`);
    for(const line of external) Log.info(`  ${line}`);
  }
  if(compress) await precompress(outPath);
}

build().catch((e)=>{
  Log.err(e?.message || String(e));
  process.exit(1);
});

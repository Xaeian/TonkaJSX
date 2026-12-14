// .tests/serve.test.mjs
//
// `tonka serve` on a folder holding both pages: by default the built `index.html`,
// left in place; with `-r` or `--remove` the built page deleted first and `app.html` served.
// A folder's `_headers` gives each path the headers of every rule matching it,
// and WebAssembly goes out as such.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TONKA = path.join(ROOT, "tonka.js");

let pass = 0, fail = 0;

function ok(name, cond) {
  if(cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}`);
}

const sleep = (ms) => new Promise(done => setTimeout(done, ms));

// a port nothing listens on, as the system hands one out
function freePort() {
  return new Promise(resolve => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// a process and every one it started
function stop(child) {
  if(process.platform !== "win32") { child.kill(); return; }
  spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
}

// `files`, a path to its text each, in a folder `tonka serve` serves with `flags`:
// the answers to `urls`, and whether the folder still holds a built page
async function serveWith(files, flags, urls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tonka-serve-"));
  for(const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  const port = await freePort();
  const serve = spawn(process.execPath, [TONKA, "serve", dir, "-p", String(port), ...flags],
    { stdio: "ignore" });
  const answers = [];
  for(const url of urls) {
    for(let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://localhost:${port}${url}`);
        answers.push({ headers: res.headers, text: await res.text() });
        break;
      }
      catch { await sleep(150); } // not listening yet
    }
  }
  stop(serve);
  const built = fs.existsSync(path.join(dir, "index.html"));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  return { answers, built };
}

// the page `tonka serve` hands out with `flags`, and whether the built one is still there
async function pageWith(flags) {
  const { answers, built } = await serveWith({
    "app.html": "<html><head><title>t</title></head><body>DEV</body></html>",
    "index.html": "<html><body>PROD</body></html>",
  }, flags, ["/"]);
  const page = answers[0]?.text ?? "";
  return { served: ["PROD", "DEV"].find(mark => page.includes(mark)) ?? "nothing", built };
}

const plain = await pageWith([]);
ok("by default the built page is served and kept", plain.served === "PROD" && plain.built);
const short = await pageWith(["-r"]);
ok("-r deletes the built page and serves app.html", short.served === "DEV" && !short.built);
const long = await pageWith(["--remove"]);
ok("--remove does the same", long.served === "DEV" && !long.built);

const { answers: [page, wasm] } = await serveWith({
  "app.html": "<html><head></head><body>DEV</body></html>",
  "_headers": "# every path\n/*\n  Cross-Origin-Opener-Policy: same-origin\n"
    + "/lib/*\n  X-Lib: yes\n",
  "lib/a.wasm": "\0asm",
}, [], ["/", "/lib/a.wasm"]);
const coop = (answer) => answer?.headers.get("cross-origin-opener-policy");
ok("_headers gives each path the headers of every rule matching it",
  coop(page) === "same-origin" && !page.headers.has("x-lib")
  && coop(wasm) === "same-origin" && wasm.headers.get("x-lib") === "yes");
ok("WebAssembly goes out as such", wasm?.headers.get("content-type") === "application/wasm");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

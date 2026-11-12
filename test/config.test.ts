import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { valentineDir, reviewLocalDir } from "../src/config.js";

test("valentineDir defaults to the repo checkout", () => {
  assert.equal(valentineDir({}), resolve(import.meta.dirname, ".."));
  assert.equal(valentineDir({ VALENTINE_DIR: "  " }), resolve(import.meta.dirname, ".."));
});

test("VALENTINE_DIR overrides valentineDir and reviewLocalDir", () => {
  const env = { VALENTINE_DIR: "/tmp/somewhere/valentine" };
  assert.equal(valentineDir(env), "/tmp/somewhere/valentine");
  assert.equal(reviewLocalDir(env), "/tmp/somewhere/valentine/review-local");
});

// loadConfig reads ~/.valentine at import time, so run it in a subprocess with a temp HOME.
function load(fileKey: string | undefined, env: Record<string, string>) {
  const home = mkdtempSync(join(tmpdir(), "valentine-cfg-"));
  if (fileKey) {
    mkdirSync(join(home, ".valentine"));
    writeFileSync(join(home, ".valentine", "config.json"), JSON.stringify({ attioKey: fileKey }));
  }
  const base: Record<string, string | undefined> = { ...process.env, HOME: home };
  delete base.ATTIO_API_KEY;
  delete base.VALENTINE_ATTIO_KEY;
  const r = spawnSync(
    "npx",
    ["tsx", "-e", 'import {loadConfig} from "./src/config.ts"; console.log(loadConfig().attioKey ?? "none")'],
    { env: { ...base, ...env }, encoding: "utf8" },
  );
  return { key: r.stdout.trim(), err: r.stderr };
}

test("ATTIO_API_KEY from env wins over config.json, no warning", () => {
  const r = load("file-key-aaaaaaaaaa", { ATTIO_API_KEY: "env-key-bbbbbbbbbb" });
  assert.equal(r.key, "env-key-bbbbbbbbbb");
  assert.doesNotMatch(r.err, /deprecated/);
});

test("config.json attioKey still works but warns once on stderr", () => {
  const r = load("file-key-aaaaaaaaaa", {});
  assert.equal(r.key, "file-key-aaaaaaaaaa");
  assert.equal(r.err.match(/deprecated/g)?.length, 1);
});

test("no key anywhere resolves to none", () => {
  assert.equal(load(undefined, {}).key, "none");
});

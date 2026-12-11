/**
 * Checks extension/manifest.json keeps the narrowed Stage 3 surface: no `*.pages.dev`, no website
 * bridge, content scripts only on the two bookmakers. Run with `npm test`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "..", "extension");
const manifest = JSON.parse(readFileSync(join(EXT, "manifest.json"), "utf8"));

test("content scripts only run on SportyBet and BetBoro", () => {
  const matches = manifest.content_scripts.flatMap((entry) => entry.matches);
  assert.deepEqual(matches.sort(), ["https://*.betboro.com.gh/*", "https://*.sportybet.com/*"]);
  const scripts = manifest.content_scripts.flatMap((entry) => entry.js);
  assert.ok(!scripts.includes("content/bridge.js"));
});

test("host permissions name the exact dashboard origin, never *.pages.dev", () => {
  assert.ok(manifest.host_permissions.includes("https://football-scout-api.pages.dev/*"));
  const all = JSON.stringify(manifest);
  assert.ok(!all.includes("*.pages.dev"), "manifest still mentions *.pages.dev");
  assert.ok(manifest.host_permissions.includes("https://*.sportybet.com/*"));
  assert.ok(manifest.host_permissions.includes("https://*.betboro.com.gh/*"));
});

test("websites and other extensions get no direct channel", () => {
  assert.equal(manifest.externally_connectable, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});

test("optional per-origin grants stay available for custom dashboards and images", () => {
  assert.deepEqual(manifest.optional_host_permissions, ["https://*/*"]);
});

test("bridge.js is gone and nothing in the extension references it", () => {
  assert.equal(existsSync(join(EXT, "content", "bridge.js")), false);
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  for (const file of walk(EXT).filter((path) => /\.(js|json|html)$/.test(path))) {
    const text = readFileSync(file, "utf8");
    assert.ok(!text.includes("bridge.js"), `${relative(EXT, file)} references bridge.js`);
    assert.ok(!text.includes("oddtor-dashboard"), `${relative(EXT, file)} still speaks the bridge protocol`);
  }
});

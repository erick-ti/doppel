import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./check-install-policy.mjs", import.meta.url));
const web = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
const NPMRC = web(".npmrc");
const sha512 = (fill) => `sha512-${Buffer.alloc(64, fill).toString("base64")}`;
const tarball = (name, version) => `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`;
const registry = (name, version, extra = {}) => ({ version, resolved: tarball(name, version), integrity: sha512(name.length), ...extra });

function project() {
  const dependencies = { plain: "^1.0.0", hooked: "^2.0.0", "@scope/bundler": "^3.0.0" };
  return {
    manifest: { name: "fixture", version: "1.0.0", dependencies: { ...dependencies }, allowScripts: { npm: false, hooked: false } },
    lock: {
      name: "fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "fixture", version: "1.0.0", dependencies: { ...dependencies } },
        "node_modules/plain": registry("plain", "1.2.3"),
        "node_modules/hooked": registry("hooked", "2.0.0", { hasInstallScript: true }),
        "node_modules/@scope/bundler": registry("@scope/bundler", "3.0.0", {
          dependencies: { inner: "^4.0.0" },
          bundleDependencies: ["inner"],
        }),
        "node_modules/@scope/bundler/node_modules/inner": { version: "4.0.0", inBundle: true },
      },
    },
    npmrc: NPMRC,
    extra: {},
  };
}

// Writes the project into a temporary copy of web/ and returns the copied checker.
function setup(t, p) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "doppel-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/check-install-policy.mjs"));
  const files = { "package.json": p.manifest, "package-lock.json": p.lock, ".npmrc": p.npmrc, ...p.extra };
  for (const [name, value] of Object.entries(files)) {
    if (value !== undefined) writeFileSync(join(root, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
  return join(root, "scripts/check-install-policy.mjs");
}

// Runs the copied checker from another directory, so it must find its inputs by its own location.
const check = (t, p, args = []) => spawnSync(process.execPath, [setup(t, p), ...args], {
  cwd: tmpdir(), encoding: "utf8", timeout: 10000,
});

function passes(result) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
}

// Every expected problem appears, and nothing else does.
function refuses(result, ...expected) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  const lines = result.stderr.split("\n").filter(Boolean);
  assert.equal(lines.length, expected.length, result.stderr);
  for (const pattern of expected) {
    assert.ok(lines.some((line) => pattern.test(line)), `${pattern} is missing from:\n${result.stderr}`);
  }
}

const packages = (p) => p.lock.packages;
const bundler = (p) => packages(p)["node_modules/@scope/bundler"];
const inner = (p) => packages(p)["node_modules/@scope/bundler/node_modules/inner"];
const declareBoth = (p, name, spec) => {
  p.manifest.dependencies[name] = spec;
  packages(p)[""].dependencies[name] = spec;
};
const addHook = (p, name, version) => {
  packages(p)[`node_modules/${name}`] = registry(name, version, { hasInstallScript: true });
  declareBoth(p, name, `^${version}`);
};
const notRegistry = /node_modules\/plain: must be a https:\/\/registry\.npmjs\.org\/ tarball/;
const noDecision = /node_modules\/hooked: install script for hooked@2\.0\.0 has no allowScripts decision/;
const npmrcMismatch = /\.npmrc: must match the reviewed settings/;
const hookSpec = (where) => new RegExp(`node_modules/hooked: has an install script and ${where} declares it with a spec npm does not match by name`);
const mixed = (where) => new RegExp(`${where}: is inside bundling package node_modules/@scope/bundler but not marked inBundle`);
const notListed = /inner: is not listed in the bundleDependencies of node_modules\/@scope\/bundler/;

test("a clean project and each approval form npm matches pass", async (t) => {
  for (const [name, allowScripts] of [
    ["name-only denial", { npm: false, hooked: false }],
    ["empty version", { npm: false, "hooked@": false }],
    ["pinned approval", { npm: false, "hooked@2.0.0": true }],
    ["any-version denial", { npm: false, "hooked@*": false }],
    ["exact version list", { npm: false, "hooked@1.0.0 || 2.0.0": true }],
  ]) {
    await t.test(name, (t) => {
      const p = project();
      p.manifest.allowScripts = allowScripts;
      passes(check(t, p));
    });
  }
});

test("each policy breach is reported by itself", async (t) => {
  const source = (resolved) => (p) => { packages(p)["node_modules/plain"].resolved = resolved; };
  const integrity = (value) => (p) => { packages(p)["node_modules/plain"].integrity = value; };
  const undecided = (allowScripts) => (p) => { p.manifest.allowScripts = allowScripts; };
  const npmrc = (text) => (p) => { p.npmrc = text; };
  for (const [name, change, ...expected] of [
    // Sources and locations
    ["directory link", (p) => { packages(p)["node_modules/plain"] = { resolved: "../plain", link: true }; },
      /node_modules\/plain: is a directory link/],
    ["dependency with its own shrinkwrap", (p) => { packages(p)["node_modules/plain"].hasShrinkwrap = true; },
      /node_modules\/plain: has its own shrinkwrap/],
    ["npm-internal shrinkwrap fallback", (p) => { packages(p)["node_modules/plain"]._hasShrinkwrap = true; },
      /node_modules\/plain: carries npm-internal fields _hasShrinkwrap/],
    ["npm-internal field on the lockfile root", (p) => { packages(p)[""]._reviewNote = "x"; },
      /package-lock\.json root: carries npm-internal fields _reviewNote/],
    ["parent-directory key", (p) => { packages(p)["node_modules/plain/../evil"] = registry("evil", "1.0.0"); },
      /node_modules\/plain\/\.\.\/evil: is not a canonical node_modules package entry/],
    ["key outside node_modules", (p) => { packages(p)["packages/local"] = registry("local", "1.0.0"); },
      /packages\/local: is not a canonical node_modules package entry/],
    ["git source", source("git+ssh://git@github.com/example/plain.git#0123456789abcdef"), notRegistry],
    ["remote tarball", source("https://example.com/plain-1.2.3.tgz"), notRegistry],
    ["local tarball", source("file:plain-1.2.3.tgz"), notRegistry],
    ["plain http registry", source("http://registry.npmjs.org/plain/-/plain-1.2.3.tgz"), notRegistry],
    ["lookalike registry host", source("https://registry.npmjs.org.example.com/plain/-/plain-1.2.3.tgz"), notRegistry],
    ["registry URL that is not a tarball", source("https://registry.npmjs.org/plain"), notRegistry],
    ["tarball named for another package", source("https://registry.npmjs.org/plain/-/other-1.2.3.tgz"), notRegistry],
    ["tarball version with build metadata", source("https://registry.npmjs.org/plain/-/plain-1.2.3+rev.4.tgz"), notRegistry],
    ["tarball version with a leading-zero prerelease", (p) => {
      packages(p)["node_modules/plain"] = registry("plain", "1.2.3-01");
    }, notRegistry],
    ["tarball version past the safe integer limit", (p) => {
      packages(p)["node_modules/plain"] = registry("plain", "9007199254740992.0.0");
    }, notRegistry],
    ["tarball version longer than 256 characters", (p) => {
      packages(p)["node_modules/plain"] = registry("plain", `1.0.0-${"a".repeat(252)}`);
    }, notRegistry],
    ["tarball swapped for another package", source(tarball("evil", "1.0.0")),
      /node_modules\/plain: resolves to evil@1\.0\.0, which does not match its location and recorded version/],
    ["tarball downgraded below the recorded version", source(tarball("plain", "0.0.1")),
      /node_modules\/plain: resolves to plain@0\.0\.1, which does not match its location and recorded version/],
    ["missing integrity", (p) => { delete packages(p)["node_modules/plain"].integrity; }, notRegistry],
    ["sha1 integrity", integrity(`sha1-${Buffer.alloc(20, 1).toString("base64")}`), notRegistry],
    ["truncated sha512", integrity(sha512(1).slice(0, 40)), notRegistry],
    // Bundles
    ["bundled child not listed", (p) => { bundler(p).bundleDependencies = ["other"]; }, notListed],
    ["bundledDependencies instead of bundleDependencies", (p) => {
      delete bundler(p).bundleDependencies;
      bundler(p).bundledDependencies = ["inner"];
    }, /node_modules\/@scope\/bundler: uses bundledDependencies/, notListed],
    ["bundleDependencies set to true", (p) => { bundler(p).bundleDependencies = true; },
      /node_modules\/@scope\/bundler: has a bundleDependencies value that is not a list of names/, notListed],
    ["bundleDependencies as an object", (p) => { bundler(p).bundleDependencies = { inner: true }; },
      /node_modules\/@scope\/bundler: has a bundleDependencies value that is not a list of names/, notListed],
    ["bundled entry without a parent", (p) => { packages(p)["node_modules/orphan"] = { version: "1.0.0", inBundle: true }; },
      /node_modules\/orphan: is bundled without an enclosing registry package/],
    ["bundle parent outside the registry", (p) => { bundler(p).resolved = "file:bundler-3.0.0.tgz"; },
      /node_modules\/@scope\/bundler: must be a https:\/\/registry\.npmjs\.org\/ tarball/,
      /inner: is bundled in node_modules\/@scope\/bundler, which is not a hashed registry package/],
    ["bundled child with its own source", (p) => { Object.assign(inner(p), registry("inner", "4.0.0")); },
      /inner: is bundled but names its own source/],
    ["bundled child with npm-internal source fallbacks", (p) => {
      Object.assign(inner(p), { _resolved: tarball("inner", "4.0.0"), _integrity: sha512(9) });
    }, /inner: carries npm-internal fields _resolved, _integrity/],
    ["bundled install script", (p) => { inner(p).hasInstallScript = true; },
      /inner: is bundled with an install script, which npm can never approve/],
    ["listed bundle child without the inBundle flag", (p) => {
      packages(p)["node_modules/@scope/bundler/node_modules/inner"] = registry("inner", "4.0.0", { hasInstallScript: true });
      p.manifest.allowScripts.inner = false;
    }, mixed("node_modules/@scope/bundler/node_modules/inner")],
    ["unflagged entry inside a bundled package", (p) => {
      packages(p)["node_modules/@scope/bundler/node_modules/inner/node_modules/deep"] = registry("deep", "5.0.0");
    }, mixed("inner/node_modules/deep")],
    ["ordinary row beside bundled ones (mixed tree)", (p) => {
      bundler(p).dependencies.helper = "^2.0.0";
      inner(p).dependencies = { helper: "^1.0.0" };
      packages(p)["node_modules/@scope/bundler/node_modules/helper"] = registry("helper", "2.0.0");
      packages(p)["node_modules/@scope/bundler/node_modules/inner/node_modules/helper"] = { version: "1.0.0", inBundle: true };
    }, mixed("node_modules/@scope/bundler/node_modules/helper")],
    ["project bundles a dependency", (p) => { p.manifest.bundleDependencies = ["plain"]; },
      /package\.json: must not bundle dependencies/],
    ["lockfile root bundles a dependency", (p) => { packages(p)[""].bundleDependencies = ["plain"]; },
      /package-lock\.json root: must not bundle dependencies/],
    // Install scripts and decisions
    ["missing decision", undecided({ npm: false }), noDecision],
    ["range decision", undecided({ npm: false, "hooked@^2.0.0": false }), noDecision],
    ["non-boolean decision", undecided({ npm: false, hooked: "no" }), noDecision],
    ["pinned to another version", undecided({ npm: false, "hooked@2.0.1": false }), noDecision],
    ["pinned with build metadata", undecided({ npm: false, "hooked@2.0.0+build.1": false }), noDecision],
    ["blank version npm drops", undecided({ npm: false, "hooked@ ": false }), noDecision],
    ["padded exact version", undecided({ npm: false, "hooked@ 2.0.0": false }), noDecision],
    ["right version, wrong name", undecided({ npm: false, "hook@2.0.0": false }), noDecision],
    ...["demo.tar", "demo.tar@*"].map((key) => [`file-like name decided as ${key}`, (p) => {
      addHook(p, "demo.tar", "1.0.0");
      p.manifest.allowScripts[key] = false;
    }, /node_modules\/demo\.tar: install script for demo\.tar@1\.0\.0 has no allowScripts decision/]),
    ["hook declared as a tarball URL", (p) => declareBoth(p, "hooked", tarball("hooked", "2.0.0")),
      hookSpec("package\\.json"), hookSpec("package-lock\\.json root")],
    ...[".", "..", ".local", "hooked-2.0.0.TGZ", "hooked.Tar.Gz"].map((spec) => [
      `hook declared as ${spec}`, (p) => declareBoth(p, "hooked", spec), hookSpec("package\\.json"), hookSpec("package-lock\\.json root"),
    ]),
    ["hook that nothing declares", (p) => {
      delete p.manifest.dependencies.hooked;
      delete packages(p)[""].dependencies.hooked;
    }, /node_modules\/hooked: has an install script but nothing declares it/],
    ["overrides", (p) => { p.manifest.overrides = { plain: "1.2.3" }; }, /package\.json: must not use overrides/],
    // Lockfile shape and files
    ["lockfileVersion 2", (p) => { p.lock.lockfileVersion = 2; }, /package-lock\.json: must use lockfileVersion 3/],
    ["empty package map", (p) => { p.lock.packages = { "": packages(p)[""] }; }, /package-lock\.json: lists no dependencies/],
    ["no package map", (p) => { delete p.lock.packages; }, /package-lock\.json: has no package map/],
    ["no root entry, with a link", (p) => {
      delete packages(p)[""];
      packages(p)["node_modules/plain"] = { resolved: "../plain", link: true };
    }, /package-lock\.json: has no root entry/, /node_modules\/plain: is a directory link/],
    ["unreadable lockfile", (p) => { p.lock = "{"; }, /package-lock\.json: is not valid JSON/],
    ["missing lockfile", (p) => { p.lock = undefined; }, /package-lock\.json: could not be read/],
    ["missing manifest", (p) => { p.manifest = undefined; }, /package\.json: could not be read/, noDecision],
    ["manifest that is not an object", (p) => { p.manifest = "[]"; }, /package\.json: is not a JSON object/, noDecision],
    ["root shrinkwrap", (p) => { p.extra["npm-shrinkwrap.json"] = p.lock; }, /npm-shrinkwrap\.json: must not exist/],
    // .npmrc must match byte for byte
    ["missing .npmrc", npmrc(undefined), /\.npmrc: could not be read/],
    [".npmrc without the user-config guard", npmrc(NPMRC.replace("dangerously-allow-all-scripts=false\n", "")), npmrcMismatch],
    [".npmrc with a loosened setting", npmrc(NPMRC.replace("allow-git=none", "allow-git=all")), npmrcMismatch],
    [".npmrc with an extra setting", npmrc(`${NPMRC}ignore-scripts=false\n`), npmrcMismatch],
    [".npmrc with a repeated setting", npmrc(`${NPMRC}allow-file=none\n`), npmrcMismatch],
    [".npmrc with a comment", npmrc(`# reviewed\n${NPMRC}`), npmrcMismatch],
    [".npmrc with CRLF line endings", npmrc(NPMRC.replaceAll("\n", "\r\n")), npmrcMismatch],
    [".npmrc hiding a setting after a lone carriage return", npmrc(`${NPMRC}# reviewed\rdangerously-allow-all-scripts=true\n`),
      npmrcMismatch],
  ]) {
    await t.test(name, (t) => {
      const p = project();
      change(p);
      refuses(check(t, p), ...expected);
    });
  }
});

test("an undecided hook does not hide a forbidden source, in either order", async (t) => {
  const link = { resolved: "../linked", link: true };
  for (const linkFirst of [true, false]) {
    await t.test(linkFirst ? "link listed first" : "hook listed first", (t) => {
      const p = project();
      p.manifest.allowScripts = { npm: false };
      const { "": root, ...rest } = packages(p);
      p.lock.packages = linkFirst
        ? { "": root, "node_modules/linked": link, ...rest }
        : { "": root, ...rest, "node_modules/linked": link };
      refuses(check(t, p),
        /node_modules\/linked: is a directory link/,
        /node_modules\/hooked: install script for hooked@2\.0\.0 has no allowScripts decision/);
    });
  }
});

test("diagnostics never echo a declared spec or raw control, line or direction characters", (t) => {
  const p = project();
  declareBoth(p, "hooked", "https://user:secret@example.com/hooked.tgz?token=abc");
  packages(p)["node_modules/bad\u001b[31m"] = registry("bad", "1.0.0");
  packages(p)["node_modules/plain"]["_x\u007f\u0085\u2028\u202e"] = 1;
  const result = check(t, p);
  refuses(result, hookSpec("package\\.json"), hookSpec("package-lock\\.json root"),
    /"node_modules\/bad\\u\{1b\}\[31m": is not a canonical node_modules package entry/,
    /node_modules\/plain: carries npm-internal fields "_x\\u\{7f\}\\u\{85\}\\u\{2028\}\\u\{202e\}"/);
  assert.doesNotMatch(result.stderr, /secret|token=|example\.com|[\u001b\u007f\u0085\u2028\u202e]/);
});

test("a long report reaches a slow reader intact", async (t) => {
  const p = project();
  for (let index = 0; index < 3000; index += 1) {
    packages(p)[`node_modules/link-${index}`] = { resolved: `../link-${index}`, link: true };
  }
  const child = spawn(process.execPath, [setup(t, p)], { cwd: tmpdir(), stdio: ["ignore", "ignore", "pipe"] });
  // Listen from the start: a checker that calls process.exit closes the pipe while it is paused.
  const closed = new Promise((resolve) => child.on("close", resolve));
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.pause();
  await new Promise((resolve) => setTimeout(resolve, 500));
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stderr.resume();
  const code = await closed;
  assert.equal(code, 1);
  assert.equal(stderr.split("\n").filter(Boolean).length, 3000);
});

test("arguments are refused before any check", (t) => {
  refuses(check(t, project(), ["--allow-undecided"]), /install policy: expected no arguments/);
});

test("the committed web project passes, and an injected link in a copy of it fails", (t) => {
  passes(spawnSync(process.execPath, [script], { cwd: tmpdir(), encoding: "utf8", timeout: 10000 }));
  const lock = JSON.parse(web("package-lock.json"));
  lock.packages["node_modules/injected"] = { resolved: "../injected", link: true };
  refuses(check(t, { manifest: web("package.json"), lock, npmrc: NPMRC, extra: {} }),
    /node_modules\/injected: is a directory link/);
});

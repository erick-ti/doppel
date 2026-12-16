import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "doppel-vercel-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["app/scripts", "bin", "home", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ["check-runtime.mjs", "check-install-policy.mjs", "vercel-npm.sh"]) {
    copyFileSync(new URL(`./${file}`, import.meta.url), join(root, "app/scripts", file));
  }
  symlinkSync(process.execPath, join(root, "bin/node"));
  for (const [name, source] of [["dirname", "/usr/bin/dirname"], ["mktemp", "/usr/bin/mktemp"], ["rm", "/bin/rm"]]) {
    symlinkSync(source, join(root, "bin", name));
  }
  const major = process.versions.node.split(".")[0];
  writeFileSync(join(root, "app/.node-version"), `${process.versions.node}\n`);
  writeFileSync(join(root, "app/package.json"), JSON.stringify({
    packageManager: "npm@11.19.0",
    engines: { node: `${major}.x` },
    devEngines: {
      runtime: { name: "node", version: `${major}.x`, onFail: "error" },
      packageManager: { name: "npm", version: "11.19.0", onFail: "error" },
    },
  }));
  copyFileSync(new URL("../.npmrc", import.meta.url), join(root, "app/.npmrc"));
  const lock = { lockfileVersion: 3, packages: { "": {}, "node_modules/dep": {
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/dep/-/dep-1.0.0.tgz",
    integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
  } } };
  const saveLock = () => writeFileSync(join(root, "app/package-lock.json"), JSON.stringify(lock));
  saveLock();
  writeFileSync(join(root, "selected-npm.mjs"), `#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = process.env.TEST_ROOT;
const args = process.argv.slice(2);
assert.equal(process.cwd(), join(root, "app"));
appendFileSync(join(root, "calls"), JSON.stringify({ kind: "selected", args }) + "\\n");
if (JSON.stringify(args) === '["--version"]') {
  console.log(process.env.SELECTED_VERSION || "11.19.0");
} else {
  assert.deepEqual(args.slice(0, 3), ["--ignore-scripts=false", "--strict-allow-scripts=true", "--dangerously-allow-all-scripts=false"]);
  assert.ok([JSON.stringify(["--workspaces=false", "ci"]), JSON.stringify(["run", "build"])].includes(JSON.stringify(args.slice(3))));
  if (process.env.FAIL_APP) process.exit(9);
  writeFileSync(join(root, args.at(-1) === "ci" ? "installed" : "built"), "yes");
}
`);
  // PATH contains only fixture executables. No real npm or network client can run.
  writeFileSync(join(root, "bin/npm"), `#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
const root = process.env.TEST_ROOT;
const args = process.argv.slice(2);
const prefix = args[0]?.slice("--prefix=".length);
assert.equal(dirname(prefix), join(root, "tmp"));
assert.match(basename(prefix), /^doppel-npm\\.[A-Za-z0-9]+$/);
assert.equal(process.cwd(), prefix);
assert.deepEqual(args, ["--prefix=" + prefix, "--userconfig=" + join(prefix, "user.npmrc"), "--globalconfig=" + join(prefix, "global.npmrc"), "install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", "--save=false", "--registry=https://registry.npmjs.org/", "npm@11.19.0"]);
for (const name of ["user.npmrc", "global.npmrc"]) assert.equal(readFileSync(join(prefix, name), "utf8"), "");
appendFileSync(join(root, "calls"), JSON.stringify({ kind: "bootstrap", prefix }) + "\\n");
if (process.env.FAIL_BOOTSTRAP) process.exit(7);
mkdirSync(join(prefix, "node_modules/.bin"), { recursive: true });
copyFileSync(join(root, "selected-npm.mjs"), join(prefix, "node_modules/.bin/npm"));
chmodSync(join(prefix, "node_modules/.bin/npm"), 0o755);
`, { mode: 0o755 });
  const run = (args, extraEnv = {}) => spawnSync("/bin/sh", [join(root, "app/scripts/vercel-npm.sh"), ...args], {
    cwd: join(root, "home"), encoding: "utf8", timeout: 10000,
    env: { PATH: join(root, "bin"), HOME: join(root, "home"), TMPDIR: join(root, "tmp"), TEST_ROOT: root, ...extraEnv },
  });
  const calls = () => existsSync(join(root, "calls"))
    ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(JSON.parse) : [];
  const cleaned = () => assert.deepEqual(readdirSync(join(root, "tmp")), []);
  const refused = (result, code) => {
    assert.equal(result.error, undefined);
    assert.equal(result.status, code, result.stderr);
    assert.equal(existsSync(join(root, "installed")), false);
    assert.equal(existsSync(join(root, "built")), false);
    cleaned();
  };
  return { root, lock, saveLock, run, calls, cleaned, refused };
}

test("ci and build each bootstrap isolated pinned npm, select it, and clean up", (t) => {
  const f = fixture(t);
  for (const operation of ["ci", "build"]) {
    const result = f.run([operation]);
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(f.root, operation === "ci" ? "installed" : "built"), "utf8"), "yes");
    f.cleaned();
  }
  const calls = f.calls();
  assert.deepEqual(calls.map((call) => call.kind), ["bootstrap", "selected", "selected", "bootstrap", "selected", "selected"]);
  assert.notEqual(calls[0].prefix, calls[3].prefix);
  assert.deepEqual(calls[1].args, ["--version"]);
  assert.deepEqual(calls[4].args, ["--version"]);
  assert.deepEqual(calls[2].args.slice(3), ["--workspaces=false", "ci"]);
  assert.deepEqual(calls[5].args.slice(3), ["run", "build"]);
});

test("ci stops on an install-policy problem before bootstrapping npm", (t) => {
  const f = fixture(t);
  f.lock.packages["node_modules/linked"] = { resolved: "../linked", link: true };
  f.saveLock();
  const result = f.run(["ci"]);
  f.refused(result, 1);
  assert.match(result.stderr, /install policy: node_modules\/linked: is a directory link/);
  assert.deepEqual(f.calls(), []);
});

test("bootstrap and selected-npm failures stop the app and clean up", async (t) => {
  for (const [name, env, code, kinds] of [
    ["bootstrap failure", { FAIL_BOOTSTRAP: "1" }, 7, ["bootstrap"]],
    ["wrong selected npm", { SELECTED_VERSION: "11.19.1" }, 1, ["bootstrap", "selected"]],
    ["app command failure", { FAIL_APP: "1" }, 9, ["bootstrap", "selected", "selected"]],
  ]) {
    await t.test(name, (t) => {
      const f = fixture(t);
      f.refused(f.run(["ci"], env), code);
      assert.deepEqual(f.calls().map((call) => call.kind), kinds);
    });
  }
});

test("invalid arguments and invalid runtime stop before bootstrap", (t) => {
  const f = fixture(t);
  for (const args of [[], ["install"], ["ci", "extra"]]) {
    const result = f.run(args);
    f.refused(result, 64);
    assert.match(result.stderr, /usage: vercel-npm.sh ci\|build/);
  }
  writeFileSync(join(f.root, "app/.node-version"), "invalid\n");
  f.refused(f.run(["build"]), 1);
  assert.deepEqual(f.calls(), []);
});

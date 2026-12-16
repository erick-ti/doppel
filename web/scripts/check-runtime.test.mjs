import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "doppel-runtime-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "bin", "home"]) mkdirSync(join(root, dir));
  for (const file of ["check-runtime.mjs", "check-install-policy.mjs"]) {
    copyFileSync(new URL(`./${file}`, import.meta.url), join(root, "scripts", file));
  }
  copyFileSync(new URL("../Makefile", import.meta.url), join(root, "Makefile"));
  symlinkSync(process.execPath, join(root, "bin/node"));
  const major = process.versions.node.split(".")[0];
  const manifest = {
    packageManager: "npm@11.19.0",
    engines: { node: `${major}.x` },
    devEngines: {
      runtime: { name: "node", version: `${major}.x`, onFail: "error" },
      packageManager: { name: "npm", version: "11.19.0", onFail: "error" },
    },
  };
  const save = () => writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  save();
  writeFileSync(join(root, ".node-version"), `${process.versions.node}\n`);
  copyFileSync(new URL("../.npmrc", import.meta.url), join(root, ".npmrc"));
  const lock = { lockfileVersion: 3, packages: { "": {}, "node_modules/dep": {
    version: "1.0.0",
    resolved: "https://registry.npmjs.org/dep/-/dep-1.0.0.tgz",
    integrity: `sha512-${Buffer.alloc(64, 1).toString("base64")}`,
  } } };
  const saveLock = () => writeFileSync(join(root, "package-lock.json"), JSON.stringify(lock));
  saveLock();
  const npm = (body) => writeFileSync(join(root, "bin/npm"), `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  npm(`import { writeFileSync } from "node:fs";
if (JSON.stringify(process.argv.slice(2)) === '["--version"]') console.log("11.19.0");
else if (JSON.stringify(process.argv.slice(2)) === '["--ignore-scripts=false","--strict-allow-scripts=true","--dangerously-allow-all-scripts=false","--workspaces=false","ci"]') writeFileSync("installed", "yes");
else process.exit(90);`);
  const run = (args = ["/usr/bin/make", "install"], cwd = root) => spawnSync(args[0], args.slice(1), {
    cwd, encoding: "utf8", timeout: 10000,
    env: { PATH: join(root, "bin"), HOME: join(root, "home"), TMPDIR: root },
  });
  const guard = (...args) => run([process.execPath, join(root, "scripts/check-runtime.mjs"), ...args]);
  const refused = (result, diagnostic) => {
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, diagnostic);
    assert.equal(existsSync(join(root, "installed")), false);
  };
  return { root, major, manifest, save, lock, saveLock, npm, run, guard, refused };
}

test("Make install accepts the exact pair; the guard resolves files from another directory", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(f.root, "installed"), "utf8"), "yes");
  const nested = f.run([process.execPath, join(f.root, "scripts/check-runtime.mjs")], join(f.root, "home"));
  assert.equal(nested.status, 0, nested.stderr);
});

test("Make install stops on an install-policy problem before npm ci", (t) => {
  const f = fixture(t);
  f.lock.packages["node_modules/linked"] = { resolved: "../linked", link: true };
  f.saveLock();
  f.refused(f.run(), /install policy: node_modules\/linked: is a directory link/);
});

test("mismatched versions refuse installation", async (t) => {
  await t.test("right Node, wrong npm", (t) => {
    const f = fixture(t);
    f.manifest.devEngines.packageManager.version = "11.19.1";
    f.manifest.packageManager = "npm@11.19.1";
    f.save();
    f.refused(f.run(), /npm 11\.19\.1 is required/);
    f.refused(f.guard("--vercel"), /npm 11\.19\.1 is required/);
  });
  await t.test("wrong Node, right npm", (t) => {
    const f = fixture(t);
    writeFileSync(join(f.root, ".node-version"), `${Number(f.major) + 1}.0.0\n`);
    f.manifest.engines.node = `${Number(f.major) + 1}.x`;
    f.manifest.devEngines.runtime.version = f.manifest.engines.node;
    f.save();
    f.refused(f.run(), /Node .* is required/);
    f.refused(f.guard("--vercel"), /Node .* is required/);
    f.refused(f.guard("--vercel-bootstrap"), /Node .* is required/);
  });
});

test("invalid declarations and failed npm probes refuse installation", async (t) => {
  for (const [name, change, diagnostic] of [
    ["major-only Node pin", (f) => writeFileSync(join(f.root, ".node-version"), f.major), /exact stable versions/],
    ["npm range", (f) => { f.manifest.devEngines.packageManager.version = "^11.19.0"; f.save(); }, /exact stable versions/],
    ["engine mismatch", (f) => { f.manifest.engines.node = "0.x"; f.save(); }, /must match/],
    ["runtime mismatch", (f) => { f.manifest.devEngines.runtime.version = "0.x"; f.save(); }, /must match/],
    ["wrong manager", (f) => { f.manifest.devEngines.packageManager.name = "yarn"; f.save(); }, /must match/],
    ["warning-only runtime", (f) => { f.manifest.devEngines.runtime.onFail = "warn"; f.save(); }, /must match/],
    ["warning-only manager", (f) => { f.manifest.devEngines.packageManager.onFail = "warn"; f.save(); }, /must match/],
    ["packageManager mismatch", (f) => { f.manifest.packageManager = "npm@11.19.1"; f.save(); }, /packageManager must be npm@11\.19\.0/],
    ["missing packageManager", (f) => { delete f.manifest.packageManager; f.save(); }, /packageManager must be npm@11\.19\.0/],
    ["invalid manifest", (f) => writeFileSync(join(f.root, "package.json"), "{"), /could not read/],
    ["missing Node pin", (f) => rmSync(join(f.root, ".node-version")), /could not read/],
    ["missing npm", (f) => rmSync(join(f.root, "bin/npm")), /could not read npm/],
    ["failed npm", (f) => f.npm('console.error("private diagnostic"); process.exit(7);'), /could not read npm/],
    ["malformed npm output", (f) => f.npm('console.log("11.19.0\\nextra");'), /could not read npm/],
    ["hanging npm", (f) => f.npm("setInterval(() => {}, 1000);"), /could not read npm/],
  ]) {
    await t.test(name, (t) => {
      const f = fixture(t);
      change(f);
      const result = f.run();
      f.refused(result, diagnostic);
      assert.doesNotMatch(result.stderr, /private diagnostic/);
    });
  }
});

test("a packageManager mismatch also stops both Vercel modes", (t) => {
  const f = fixture(t);
  f.manifest.packageManager = "npm@11.19.1";
  f.save();
  for (const mode of ["--vercel", "--vercel-bootstrap"]) {
    f.refused(f.guard(mode), /packageManager must be npm@11\.19\.0/);
  }
});

test("Vercel accepts a different Node patch; bootstrap prints the pin without probing npm", (t) => {
  const f = fixture(t);
  const otherPatch = `${f.major}.0.${process.versions.node === `${f.major}.0.0` ? 1 : 0}`;
  writeFileSync(join(f.root, ".node-version"), `${otherPatch}\n`);
  f.refused(f.guard(), /Node .* is required/);
  assert.equal(f.guard("--vercel").status, 0);
  f.npm('import { writeFileSync } from "node:fs"; writeFileSync("probed", "yes"); process.exit(90);');
  const result = f.guard("--vercel-bootstrap");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "11.19.0\n");
  assert.equal(existsSync(join(f.root, "probed")), false);
});

test("unknown or extra guard arguments fail before installation", (t) => {
  const f = fixture(t);
  for (const args of [["--unknown"], ["--vercel", "extra"], ["--vercel-bootstrap", "extra"]]) {
    f.refused(f.guard(...args), /expected no arguments/);
  }
});

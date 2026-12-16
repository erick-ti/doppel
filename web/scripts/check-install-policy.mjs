import { lstatSync, readFileSync } from "node:fs";

// Checks what npm ci would install, before it runs. npm 11 still links a directory
// dependency that is already in the lockfile (allow-directory only stops new ones),
// installs from npm-shrinkwrap.json in preference to package-lock.json, and reads a
// dependency's own published shrinkwrap. This validates lockfile metadata the way the
// pinned npm reads it; npm still verifies each tarball against its integrity.

const REGISTRY = "https://registry.npmjs.org/";
// Compared byte for byte: npm's .npmrc parser also breaks lines at a lone carriage
// return, so any other text could hide a setting from a line-based check.
const NPMRC = [
  "strict-allow-scripts=true",
  "allow-git=none",
  "allow-remote=none",
  "allow-directory=none",
  "allow-file=none",
  "dangerously-allow-all-scripts=false",
  "",
].join("\n");
const NAME = /^(?:@[A-Za-z0-9_~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;
// Semver without build metadata, within node-semver's limits. npm drops build metadata
// from a tarball's version, so those versions are refused rather than matched differently.
const ID = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const SEMVER = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-${ID}(?:\\.${ID})*)?$`);
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
// npm's spec parser reads these names and specs as local files, not registry packages.
const FILE_TYPE = /[.](?:tgz|tar\.gz|tar)$/i;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

const problems = [];
// Lockfile keys and field names are untrusted; anything beyond printable ASCII is escaped.
const shown = (text) => (/^[\x20-\x7e]*$/.test(text) ? text : `"${[...text].map((char) => (
  /[\x20-\x7e]/.test(char) && char !== '"' && char !== "\\" ? char : `\\u{${char.codePointAt(0).toString(16)}}`
)).join("")}"`);
const report = (where, problem) => problems.push(`install policy: ${shown(where)}: ${problem}`);
const file = (name) => new URL(`../${name}`, import.meta.url);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function semver(version) {
  const match = typeof version === "string" && version.length <= 256 ? SEMVER.exec(version) : null;
  return match !== null && match.slice(1, 4).every((part) => Number(part) <= Number.MAX_SAFE_INTEGER);
}

function readText(name) {
  try {
    return readFileSync(file(name), "utf8");
  } catch {
    report(name, "could not be read");
    return undefined;
  }
}

function readJson(name) {
  const text = readText(name);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    report(name, "is not valid JSON");
    return undefined;
  }
}

function present(name) {
  try {
    lstatSync(file(name));
    return true;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

// "node_modules/a/node_modules/@s/b" -> ["a", "@s/b"]; null for anything else.
function locationNames(key) {
  if (!key.startsWith("node_modules/")) return null;
  const names = key.slice("node_modules/".length).split("/node_modules/");
  return names.every((name) => NAME.test(name) && name !== "node_modules") ? names : null;
}

const locationOf = (names) => (names.length === 0 ? "" : `node_modules/${names.join("/node_modules/")}`);

// npm trusts the name and version in a registry tarball URL, not the tarball's manifest.
function registryIdentity(resolved) {
  if (typeof resolved !== "string" || !resolved.startsWith(REGISTRY)) return null;
  const match = /^([^/]+(?:\/[^/]+)?)\/-\/([A-Za-z0-9._~-]+)\.tgz$/.exec(resolved.slice(REGISTRY.length));
  if (!match || !NAME.test(match[1])) return null;
  const [, name, base] = match;
  const project = name.split("/").pop();
  const version = base.slice(project.length + 1);
  return base.startsWith(`${project}-`) && semver(version) ? { name, version } : null;
}

const fromRegistry = (entry) => registryIdentity(entry?.resolved) !== null
  && typeof entry.integrity === "string" && SHA512.test(entry.integrity);

// The key forms npm keeps and matches for a registry package: a bare name, name@ or
// name@*, an exact version, or exact versions joined by ||. npm drops ranges, tags and
// aliases, and parses an unscoped name with a slash or a tarball ending as a file.
function decided(policy, identity) {
  if (!isObject(policy)) return false;
  return Object.entries(policy).some(([key, value]) => {
    if (typeof value !== "boolean") return false;
    const at = key.indexOf("@", 1);
    const name = at > 0 ? key.slice(0, at) : key;
    const spec = at > 0 ? key.slice(at + 1) : "";
    if (name !== identity.name || (!name.startsWith("@") && (name.includes("/") || FILE_TYPE.test(name)))) return false;
    if (spec === "" || spec === "*") return true;
    if (spec !== spec.trim()) return false;
    const versions = spec.split("||").map((part) => part.trim());
    return versions.every(semver) && versions.includes(identity.version);
  });
}

// npm applies a name-based decision only when every dependency edge to the package uses
// a registry spec. npm reads a path, URL, git, alias, leading-dot or tarball-named spec as
// something else, so those are refused here.
const plainRegistrySpec = (spec) => typeof spec === "string" && /^[0-9A-Za-z.*^~<>=| +-]*$/.test(spec)
  && !spec.startsWith(".") && !FILE_TYPE.test(spec);

const bundles = (entry, name) => Array.isArray(entry?.bundleDependencies) && entry.bundleDependencies.includes(name);

// Bundling is supported in one shape: a hashed registry package lists its bundled
// children, and every row beneath it is marked inBundle. npm derives bundling from the
// tree, not from the flag, so a mixed tree (bundled and ordinary rows under one bundling
// package) or another declaration form is refused for review instead of re-derived here.
function checkBundleDeclaration(where, entry) {
  if ("bundledDependencies" in entry) report(where, "uses bundledDependencies; only a bundleDependencies list is supported");
  const declared = entry.bundleDependencies;
  if (declared !== undefined && !(Array.isArray(declared) && declared.every((name) => typeof name === "string"))) {
    report(where, "has a bundleDependencies value that is not a list of names");
  }
}

function checkBundled(packages, key, names, entry) {
  if ("resolved" in entry || "integrity" in entry) report(key, "is bundled but names its own source");
  if (entry.hasInstallScript) report(key, "is bundled with an install script, which npm can never approve");
  for (let depth = names.length - 1; depth > 0; depth -= 1) {
    const parentKey = locationOf(names.slice(0, depth));
    const parent = packages[parentKey];
    if (!isObject(parent)) break;
    if (parent.inBundle) continue;
    if (!fromRegistry(parent)) {
      report(key, `is bundled in ${parentKey}, which is not a hashed registry package`);
    } else if (!bundles(parent, names[depth])) {
      report(key, `is not listed in the bundleDependencies of ${parentKey}`);
    }
    return;
  }
  report(key, "is bundled without an enclosing registry package");
}

function checkLock(lock, manifest) {
  const packages = lock?.packages;
  if (lock?.lockfileVersion !== 3) report("package-lock.json", "must use lockfileVersion 3");
  if (!isObject(packages)) {
    report("package-lock.json", "has no package map");
    return;
  }
  const root = packages[""];
  if (!isObject(root)) {
    report("package-lock.json", "has no root entry");
  } else {
    const internal = Object.keys(root).filter((field) => field.startsWith("_"));
    if (internal.length > 0) {
      report("package-lock.json root", `carries npm-internal fields ${internal.map(shown).join(", ")}, which npm reads as fallbacks`);
    }
    if ("bundleDependencies" in root || "bundledDependencies" in root) {
      report("package-lock.json root", "must not bundle dependencies");
    }
  }
  const entries = Object.entries(packages).filter(([key]) => key !== "");
  if (entries.length === 0) report("package-lock.json", "lists no dependencies");

  const declarations = new Map();
  for (const [key, source] of [["package.json", manifest], ...Object.entries(packages)]) {
    for (const field of DEPENDENCY_FIELDS) {
      if (!isObject(source?.[field])) continue;
      for (const [name, spec] of Object.entries(source[field])) {
        if (!declarations.has(name)) declarations.set(name, []);
        declarations.get(name).push({ where: key || "package-lock.json root", spec });
      }
    }
  }

  for (const [key, entry] of entries) {
    const names = locationNames(key);
    if (names === null || !isObject(entry)) {
      report(key, "is not a canonical node_modules package entry");
      continue;
    }
    const internal = Object.keys(entry).filter((field) => field.startsWith("_"));
    if (internal.length > 0) {
      report(key, `carries npm-internal fields ${internal.map(shown).join(", ")}, which npm reads as fallbacks`);
    }
    checkBundleDeclaration(key, entry);
    if (entry.link) {
      report(key, "is a directory link; npm ci installs it even with allow-directory=none");
      continue;
    }
    if (entry.hasShrinkwrap) {
      report(key, "has its own shrinkwrap; npm would install its published tree, which this check cannot see");
    }
    if (entry.inBundle) {
      checkBundled(packages, key, names, entry);
      continue;
    }
    const bundling = names.slice(1).map((_, index) => locationOf(names.slice(0, index + 1)))
      .find((ancestor) => packages[ancestor]?.inBundle || packages[ancestor]?.bundleDependencies?.length > 0);
    if (bundling !== undefined) {
      report(key, `is inside bundling package ${bundling} but not marked inBundle; mixed bundle trees are not supported`);
      continue;
    }
    if (!fromRegistry(entry)) {
      report(key, `must be a ${REGISTRY} tarball with one complete sha512 integrity`);
      continue;
    }
    const identity = registryIdentity(entry.resolved);
    if (identity.name !== names.at(-1) || identity.version !== entry.version) {
      report(key, `resolves to ${identity.name}@${identity.version}, which does not match its location and recorded version`);
      continue;
    }
    if (!entry.hasInstallScript) continue;
    const declared = declarations.get(names.at(-1)) ?? [];
    if (declared.length === 0) report(key, "has an install script but nothing declares it");
    for (const { where, spec } of declared) {
      if (!plainRegistrySpec(spec)) {
        report(key, `has an install script and ${shown(where)} declares it with a spec npm does not match by name`);
      }
    }
    if (!decided(manifest?.allowScripts, identity)) {
      report(key, `install script for ${identity.name}@${identity.version} has no allowScripts decision`);
    }
  }
}

function main() {
  const npmrc = readText(".npmrc");
  if (npmrc !== undefined && npmrc !== NPMRC) {
    report(".npmrc", "must match the reviewed settings in scripts/check-install-policy.mjs exactly");
  }
  if (present("npm-shrinkwrap.json")) {
    report("npm-shrinkwrap.json", "must not exist; npm would install from it instead of package-lock.json");
  }
  const manifest = readJson("package.json");
  if (manifest !== undefined && !isObject(manifest)) report("package.json", "is not a JSON object");
  if (isObject(manifest) && "overrides" in manifest) {
    report("package.json", "must not use overrides; they can change a dependency's source");
  }
  if (isObject(manifest) && ("bundleDependencies" in manifest || "bundledDependencies" in manifest)) {
    report("package.json", "must not bundle dependencies");
  }
  const lock = readJson("package-lock.json");
  if (lock !== undefined) checkLock(lock, manifest);
}

// exitCode, not process.exit: stderr to a pipe is asynchronous, and exiting early would
// cut a long report short.
if (process.argv.length > 2) {
  console.error("install policy: expected no arguments");
  process.exitCode = 1;
} else {
  main();
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exitCode = 1;
  }
}

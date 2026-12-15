import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function fail(message) {
  console.error(`runtime: ${message}`);
  process.exit(1);
}

const mode = process.argv[2] ?? "";
if (process.argv.length > 3 || !["", "--vercel", "--vercel-bootstrap"].includes(mode)) {
  fail("expected no arguments, --vercel, or --vercel-bootstrap");
}
let nodeVersion;
let manifest;
try {
  nodeVersion = readFileSync(new URL("../.node-version", import.meta.url), "utf8").trim();
  manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
} catch {
  fail("could not read .node-version and package.json");
}
const runtime = manifest?.devEngines?.runtime;
const manager = manifest?.devEngines?.packageManager;
const exactVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
if (!exactVersion.test(nodeVersion) || !exactVersion.test(manager?.version ?? "")) {
  fail("Node and npm pins must be exact stable versions");
}
const hostedRange = `${nodeVersion.split(".")[0]}.x`;
if (runtime?.name !== "node" || runtime.version !== hostedRange || runtime.onFail !== "error"
    || manifest?.engines?.node !== hostedRange || manager?.name !== "npm" || manager.onFail !== "error") {
  fail("engine declarations must match the pinned Node major and reject mismatches");
}
// Dependabot's updater ignores devEngines and selects npm from packageManager.
if (manifest.packageManager !== `npm@${manager.version}`) {
  fail(`packageManager must be npm@${manager.version} to match devEngines.packageManager`);
}
// Vercel selects the Node major and controls its minor and patch updates.
const acceptedNode = mode
  ? process.versions.node.split(".")[0] === nodeVersion.split(".")[0]
  : process.versions.node === nodeVersion;
if (!acceptedNode) {
  fail(`Node ${mode ? hostedRange : nodeVersion} is required (running ${process.versions.node})`);
}
if (mode === "--vercel-bootstrap") {
  console.log(manager.version);
  process.exit(0);
}
// Older npm versions ignore devEngines. Check before installing dependencies.
const probe = spawnSync("npm", ["--version"], {
  cwd: fileURLToPath(new URL("../", import.meta.url)),
  encoding: "utf8", timeout: 3000, killSignal: "SIGKILL", maxBuffer: 4096,
});
if (probe.error || probe.status !== 0 || !exactVersion.test(probe.stdout.trim())) {
  fail("could not read npm --version within three seconds; installation was not started");
}
if (probe.stdout.trim() !== manager.version) {
  fail(`npm ${manager.version} is required (running ${probe.stdout.trim()}); use the project's accepted npm version`);
}

import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

export const runtimeFiles = [
  "desktop.ts", "tools.ts", "channel.ts", "store.ts", "repository.ts",
  "database.ts", "database-legacy.ts", "memory-types.ts", "memory-validation.ts", "memory-graph.ts", "memory-sources.ts", "memory-records.ts", "memory-jobs.ts", "memory-budget.ts", "memory-facts.ts",
  "schema/memory.sql", "schema/budget.sql",
  "workspaces.ts", "task-commits.ts", "memory-store.ts", "memory-tools.ts", "memory-config.ts", "memory-model.ts", "memory-model-ui.ts", "memory-worker.ts", "memory-ingest.ts", "integration-store.ts", "integration.ts", "types.ts",
  "instructions.ts", "user-notification.ts", "resume.ts", "desktop-ssh-session.cjs",
];

export function buildDesktop(destination = join(import.meta.dirname, "runtime")) {
  const source = resolve(import.meta.dirname, "..");
  const version = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).version;
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, "manifest.json"), "utf8"));
  if (manifest.version !== version) throw new Error("Desktop manifest version must match package.json");
  // This folder contains only generated runtime files. Do not touch plugin
  // sources, user installations or the CLI extension directory.
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const name of runtimeFiles) { mkdirSync(dirname(join(destination, name)), { recursive: true }); cpSync(join(source, name), join(destination, name)); }
  // Electron's plugin process loads plain CommonJS, while the agent has a TS loader.
  buildSync({ entryPoints: [join(source, "desktop-board.ts")], outfile: join(destination, "board.cjs"),
    bundle: true, platform: "node", format: "cjs", target: "node22", logLevel: "silent" });
  // typebox is supplied by PI-Desktop's documented extension loader alias.
  writeFileSync(join(destination, "package.json"), JSON.stringify({ private: true, type: "module" }, null, 2) + "\n");
  return { version, directory: dirname(destination), files: runtimeFiles };
}

function syncInstalledSshCli(source) {
  if (process.platform === "win32") return false;
  const installed = join(homedir(), ".local", "bin", "pi-cowork-ssh");
  const src = join(source, "desktop-ssh-call.cjs");
  if (!existsSync(installed) || !existsSync(src)) return false;
  const next = readFileSync(src);
  const config = `${installed}.runtime.json`;
  const metadata = JSON.stringify({ source }, null, 2) + "\n";
  const cliChanged = !readFileSync(installed).equals(next);
  const configChanged = !existsSync(config) || readFileSync(config, "utf8") !== metadata;
  if (cliChanged) { cpSync(src, installed); chmodSync(installed, 0o755); }
  if (configChanged) writeFileSync(config, metadata, { mode: 0o600 });
  return cliChanged || configChanged;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === "EPERM"; }
}

async function reloadSystemdPublishers() {
  if (process.platform !== "linux") return [];
  const listed = spawnSync(
    "systemctl",
    ["--user", "list-units", "--type=service", "--state=active", "--plain", "--no-legend", "pi-cowork-board*.service"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (listed.status !== 0) return [];
  const units = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((name) => name && /^pi-cowork-board(?:-[^.]+)?\.service$/.test(name));
  const reloaded = [];
  for (const unit of units) {
    const pidOut = spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const oldPid = Number(pidOut.stdout.trim());
    // Send SIGHUP first so the publisher closes its socket cleanly WITHOUT
    // releasing active Desktop SSH bindings, then start it immediately.
    spawnSync("systemctl", ["--user", "kill", "--kill-who=main", "-s", "HUP", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const deadline = Date.now() + 3_000;
    while (oldPid > 0 && isPidAlive(oldPid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const curPid = Number(spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).stdout.trim());
    if (curPid > 0 && curPid !== oldPid && isPidAlive(curPid)) {
      reloaded.push(unit);
      continue;
    }
    const restarted = spawnSync("systemctl", ["--user", "restart", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (restarted.status === 0) reloaded.push(unit);
  }
  return reloaded;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildDesktop();
  const skipReload = process.argv.includes("--no-reload");
  const source = resolve(import.meta.dirname, "..");
  const updatedSshCli = skipReload ? false : syncInstalledSshCli(source);
  const reloadedPublishers = skipReload ? [] : await reloadSystemdPublishers();
  console.log(JSON.stringify({ ...result, updatedSshCli, reloadedPublishers }, null, 2));
}

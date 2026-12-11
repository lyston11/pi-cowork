import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const agyDir = import.meta.dirname;
const repoRoot = dirname(agyDir);
const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

function argValue(argv, flag) {
  const index = argv.indexOf(flag);
  if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
  const prefixed = argv.find((item) => item.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : undefined;
}

const argv = process.argv.slice(2);
const targetPlatform = argValue(argv, "--platform") || process.platform;
const useWslBridge = targetPlatform === "win32";
const wslDistro = argValue(argv, "--distro") || process.env.PI_COWORK_WSL_DISTRO || "Ubuntu";
const wslRepoRoot = argValue(argv, "--wsl-root") || process.env.PI_COWORK_WSL_ROOT || (useWslBridge ? "/home/edy/projects/pi-cowork" : repoRoot);
const pluginsBase = argValue(argv, "--plugins-dir") || join(homedir(), ".gemini", "config", "plugins");
const targetDir = resolve(argValue(argv, "--target") || join(pluginsBase, "pi-cowork"));
const runNodePath = `${wslRepoRoot}/agy/run-node.sh`;

function quoteShellArg(value) {
  return /[^A-Za-z0-9_./:-]/.test(value) ? `'${value.replace(/'/g, `'\\''`)}'` : value;
}

const hookCommand = useWslBridge
  ? "node ./hook-bridge.mjs"
  : `${quoteShellArg(runNodePath)} ./hook-bridge.mjs`;

const pluginManifest = {
  name: "pi-cowork",
  displayName: "Pi CoWork",
  version: pkg.version,
  description: "Multi-agent collaboration bridge connecting Antigravity with Pi CoWork sides over shared SQLite channels, reviewed Git integration, and reactive event resume.",
  logo: "assets/logo.svg",
  repository: "https://github.com/lyston11/pi-cowork",
  suggestedPrompts: [
    "查看当前项目的 CoWork 在线侧与未关闭任务",
    "在 CoWork 中创建交接任务并指派给目标 Pi 侧实施",
    "执行本侧 CoWork 工作区对账并检查待集成交付",
  ],
};

const mcpConfig = {
  mcpServers: {
    "pi-cowork": useWslBridge
      ? {
          command: "wsl.exe",
          args: [
            "-d",
            wslDistro,
            "--exec",
            runNodePath,
            `${wslRepoRoot}/agy/mcp-server.ts`,
          ],
        }
      : {
          command: runNodePath,
          args: [`${wslRepoRoot}/agy/mcp-server.ts`],
        },
  },
};

const hooksConfig = {
  "pi-cowork": {
    SessionStart: [
      {
        type: "command",
        command: hookCommand,
        timeout: 20,
      },
    ],
    PreInvocation: [
      {
        type: "command",
        command: hookCommand,
        timeout: 15,
      },
    ],
    PreToolUse: [
      {
        matcher: ".*(mcp|cowork).*",
        hooks: [
          {
            type: "command",
            command: hookCommand,
            timeout: 10,
          },
        ],
      },
    ],
    Stop: [
      {
        type: "command",
        command: hookCommand,
        timeout: 30,
      },
    ],
  },
};

const logoSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
  <rect x="14" y="14" width="100" height="100" rx="24" fill="#0F172A" stroke="#38BDF8" stroke-width="6"/>
  <circle cx="44" cy="46" r="11" fill="#38BDF8"/>
  <circle cx="84" cy="46" r="11" fill="#A78BFA"/>
  <circle cx="64" cy="84" r="11" fill="#34D399"/>
  <path d="M54 46H74M49 55L59 75M79 55L69 75" stroke="#E2E8F0" stroke-width="5" stroke-linecap="round"/>
</svg>
`;

const skillMarkdown = `---
name: pi-cowork
description: Collaborate with Pi sessions via Pi CoWork (cowork_* MCP tools, cross-side task delegation, commit review, serial origin/main integration, workspace reconciliation, and reactive background event resume). Activate when working in a repository with pi-cowork enabled or when coordinating tasks with Pi agents.
---

# Pi CoWork (Antigravity Side)

Connects this Antigravity conversation as a first-class **Side** sharing the repository's WSL SQLite channel (\`~/.pi/agent/state/pi-handoff/\`) and Git delivery refs (\`refs/pi-cowork/*\`).

## Opt-In & Identity
- Only active in repos with \`git config --local pi-cowork.enabled true\`.
- New conversations start as ordinary unbound sessions and do **not** auto-register as a CoWork side. Do not call \`cowork_list\` or other \`cowork_*\` workflow tools unless the session is already bound or the user explicitly asks to bind/register it.
- When the user explicitly asks to bind/register this conversation as a side, call \`cowork_identity({ bind: true, name })\` (or check \`cowork_sides\` and call \`cowork_takeover\` to inherit a stopped side).
- \`PreToolUse\` hook auto-injects \`__agySession\`; omit it on all \`cowork_*\` calls.
- Name this side with \`cowork_identity({ name })\`. Check peers and \`supportsAutoResume\` via \`cowork_sides\`.

## Core Loop
1. Start & end each turn with \`cowork_list({ activeOnly: true })\`; read targets with \`cowork_read\` or \`cowork_action({ operation: "read" })\`.
2. Code tasks (\`requiresIntegration: true\`): isolate in a task worktree via \`cowork_workspace({ action: "select" })\`, submit commit via \`cowork_complete\`, integrate via \`cowork_integrate\`, then \`cowork_close\`.
3. Non-code / review / research tasks (\`requiresIntegration: false\`): may complete with \`commit\` or with \`artifactRef\` only, then \`cowork_close\`.
4. Visual board: open **+** → **Pi CoWork** in the side pane (native UI Sidecar auto-bound to this conversation), or call \`cowork_board\` inline.

## Auto-Resume
- When waiting on peers, \`cowork_wait_result\`, or \`cowork_integrate\`, **end your turn cleanly**. Never block the session with \`wait-resume.ts\` or polling.
- The bundled Sidecar (\`pi-cowork/cowork_resume\`) automatically pushes enriched events via \`agentapi send-message\` when idle; transient model errors recover automatically after cooldown, while manual pause / cancel is restored via \`cowork_auto({ enabled: true })\`.
`;

const sidecarManifest = {
  display_name: "Pi CoWork",
  description: "Pi CoWork live side-pane board (auto-bound to each conversation) and background auto-resume daemon over shared SQLite channels.",
  command: useWslBridge ? "node" : runNodePath,
  args: ["resume-sidecar.mjs"],
  restart_policy: "always",
  has_web_ui: true,
  agent_permissions: {
    allows_user_interactions: false,
  },
  ui_config: {
    display_name: "Pi CoWork",
    views: [
      {
        entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
        path: "/",
        title: "Pi CoWork",
      },
    ],
  },
};

const pluginReadme = `# Pi CoWork Plugin for Antigravity

Bridges Google Antigravity conversations into \`pi-cowork\` multi-agent channels running in WSL (${wslDistro}).

- **MCP Server**: \`${wslRepoRoot}/agy/mcp-server.ts\`
- **Lifecycle Hooks**: \`SessionStart\`, \`PreInvocation\`, \`PreToolUse\`, \`Stop\` via \`hook-bridge.mjs\` -> \`${wslRepoRoot}/agy/hook-worker.ts\`
- **Auto-Resume Sidecar**: \`sidecars/cowork_resume/\` (enable **Pi CoWork Auto-Resume** in Automations for zero-occupation idle wakeup via \`agentapi send-message\`)

Re-run \`npm run install:agy\` in \`${wslRepoRoot}\` after updating \`pi-cowork\`.
`;

const bridgeTemplate = readFileSync(join(agyDir, "hook-bridge.mjs"), "utf8")
  .replace('process.env.PI_COWORK_WSL_DISTRO || "Ubuntu"', `process.env.PI_COWORK_WSL_DISTRO || ${JSON.stringify(wslDistro)}`)
  .replace('process.env.PI_COWORK_WSL_ROOT || "/home/edy/projects/pi-cowork"', `process.env.PI_COWORK_WSL_ROOT || ${JSON.stringify(wslRepoRoot)}`);

const sidecarScriptTemplate = readFileSync(join(agyDir, "resume-sidecar.mjs"), "utf8")
  .replace('process.env.PI_COWORK_WSL_DISTRO || "Ubuntu"', `process.env.PI_COWORK_WSL_DISTRO || ${JSON.stringify(wslDistro)}`)
  .replace('process.env.PI_COWORK_WSL_ROOT || "/home/edy/projects/pi-cowork"', `process.env.PI_COWORK_WSL_ROOT || ${JSON.stringify(wslRepoRoot)}`);

mkdirSync(dirname(targetDir), { recursive: true });
// Stage in os.tmpdir() so Antigravity's plugins/ watcher never scans or locks a staging dir.
const stagingDir = join(tmpdir(), `pi-cowork-plugin-staging-${Date.now()}`);
rmSync(stagingDir, { recursive: true, force: true });

try {
  mkdirSync(join(stagingDir, "assets"), { recursive: true });
  mkdirSync(join(stagingDir, "skills", "pi-cowork"), { recursive: true });
  mkdirSync(join(stagingDir, "sidecars", "cowork_resume"), { recursive: true });

  writeFileSync(join(stagingDir, "plugin.json"), `${JSON.stringify(pluginManifest, null, 2)}\n`, "utf8");
  writeFileSync(join(stagingDir, "mcp_config.json"), `${JSON.stringify(mcpConfig, null, 2)}\n`, "utf8");
  writeFileSync(join(stagingDir, "hooks.json"), `${JSON.stringify(hooksConfig, null, 2)}\n`, "utf8");
  writeFileSync(join(stagingDir, "hook-bridge.mjs"), bridgeTemplate, "utf8");
  writeFileSync(join(stagingDir, "sidecars", "cowork_resume", "sidecar.json"), `${JSON.stringify(sidecarManifest, null, 2)}\n`, "utf8");
  writeFileSync(join(stagingDir, "sidecars", "cowork_resume", "resume-sidecar.mjs"), sidecarScriptTemplate, "utf8");
  const boardSidecarSrc = join(agyDir, "board-sidecar.html");
  if (existsSync(boardSidecarSrc)) {
    cpSync(boardSidecarSrc, join(stagingDir, "sidecars", "cowork_resume", "board-sidecar.html"));
  }
  writeFileSync(join(stagingDir, "assets", "logo.svg"), logoSvg, "utf8");
  writeFileSync(join(stagingDir, "skills", "pi-cowork", "SKILL.md"), skillMarkdown, "utf8");
  writeFileSync(join(stagingDir, "README.md"), pluginReadme, "utf8");

  // Copy in-place rather than removing targetDir: on Windows, a running MCP
  // server holds targetDir as its working directory and blocks directory unlink.
  mkdirSync(targetDir, { recursive: true });
  cpSync(stagingDir, targetDir, { recursive: true, force: true });
} finally {
  try { rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
}

console.log(JSON.stringify({
  ok: true,
  plugin: "pi-cowork",
  version: pkg.version,
  targetDir,
  wslDistro,
  wslRepoRoot,
}, null, 2));

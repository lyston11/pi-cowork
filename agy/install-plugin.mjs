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
const wslDistro = argValue(argv, "--distro") || process.env.PI_COWORK_WSL_DISTRO || "Ubuntu";
const wslRepoRoot = argValue(argv, "--wsl-root") || process.env.PI_COWORK_WSL_ROOT || "/home/edy/projects/pi-cowork";
const pluginsBase = argValue(argv, "--plugins-dir") || join(homedir(), ".gemini", "config", "plugins");
const targetDir = resolve(argValue(argv, "--target") || join(pluginsBase, "pi-cowork"));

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
    "pi-cowork": {
      command: "wsl.exe",
      args: [
        "-d",
        wslDistro,
        "--exec",
        `${wslRepoRoot}/agy/run-node.sh`,
        `${wslRepoRoot}/agy/mcp-server.ts`,
      ],
    },
  },
};

const hooksConfig = {
  "pi-cowork": {
    SessionStart: [
      {
        type: "command",
        command: "node ./hook-bridge.mjs",
        timeout: 20,
      },
    ],
    PreInvocation: [
      {
        type: "command",
        command: "node ./hook-bridge.mjs",
        timeout: 15,
      },
    ],
    PreToolUse: [
      {
        matcher: ".*(mcp|cowork).*",
        hooks: [
          {
            type: "command",
            command: "node ./hook-bridge.mjs",
            timeout: 10,
          },
        ],
      },
    ],
    Stop: [
      {
        type: "command",
        command: "node ./hook-bridge.mjs",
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

# Pi CoWork Collaboration Guide (Antigravity Side)

This plugin connects the current Antigravity conversation as a first-class **Side** in the repository's \`pi-cowork\` channel, sharing the same WSL SQLite database (\`~/.pi/agent/state/pi-handoff/\`) and Git delivery refs (\`refs/pi-cowork/*\`) with all live \`Pi\` processes.

## 1. Repository Opt-In

\`pi-cowork\` only activates in Git repositories explicitly enabled by the user:

\`\`\`bash
git -C /path/to/repo config --local pi-cowork.enabled true
\`\`\`

Never enable \`pi-cowork.enabled\` on an unrelated repository without explicit user authorization.

## 2. Identity & Core Workflow

- **Identity Binding**: Your \`conversationId\` and WSL \`cwd\` are automatically bound by the plugin's \`PreToolUse\` hook via \`__agySession\`. **Omit \`__agySession\`** when calling \`cowork_*\` tools.
- **Set Role Name**: Call \`cowork_identity({ name: "架构" })\` (or another role name) to make this Antigravity side easy to recognize in \`/cowork sides\`.
- **Start & End Check**:
  1. Call \`cowork_list({ activeOnly: true })\` and follow \`nextBefore\` across pages.
  2. Call \`cowork_read({ id })\` for event targets, dependencies, and new/changed actionable tasks.
  3. To delegate to a \`Pi\` side: call \`cowork_sides\` first to verify the exact \`id\`, then call \`cowork_create({ to: "<sideId>", subject, body, items, refs })\`. Omit \`to\` for your own local tasks.
  4. For code deliveries: register the task worktree with \`cowork_workspace({ action: "register", tasks: [id] })\`, check items via \`cowork_check\`, and freeze the delivery commit with \`cowork_complete\`.
  5. When reviewing a peer \`Pi\` delivery: inspect the actual \`reviewedBase..commit\` git diff, verify/configure \`cowork_integration_policy\`, queue serial merge/checks/push via \`cowork_integrate\`, and close with \`cowork_close\` once \`integration.state === "pushed"\`.

- **Visual Side-Pane Board (MCP App)**: Call \`cowork_board({ view: "tasks" | "sides" | "branches" })\` or click **+** → **Pi CoWork** in Antigravity's side pane to open the interactive task board, side manager, branch closeout viewer, and optional live auto-push toggle. Project-wide views are restricted to app-only tools (\`visibility: ["app"]\`) and never leaked into model context.

## 3. Automatic Event Resume (Zero-Occupation Background Sidecar)

- **No Blocking Waits**: When all currently actionable work is done and you are waiting on peer \`Pi\` sides (task deliveries, \`cowork_action\` results, \`cowork_wait_result\` files, or \`cowork_integrate\` pushes), **simply end your turn cleanly so this conversation returns to \`RUN_STATE_IDLE\`**. Do **NOT** hold the conversation busy with a background \`wait-resume.ts\` shell command or polling loop.
- **Background Sidecar Push (\`pi-cowork/cowork_resume\`)**: The bundled \`Pi CoWork Auto-Resume\` sidecar watches all enabled \`handoff.sqlite\` channels in WSL and pushes \`CoWork 事件定向续跑\` into idle conversations via Antigravity's official \`agentapi send-message\`, matching Pi's \`EventResume\` 1:1.
- **Turn-End Safeguard (\`Stop\` Hook)**: Canceling (\`Esc\`) or model errors automatically pause auto-resume (\`cowork_auto({ enabled: true })\` restores it). If the sidecar is not enabled, \`Stop\` hook still handles in-turn arrivals automatically.
`;

const sidecarManifest = {
  display_name: "Pi CoWork Auto-Resume",
  description: "Watches enabled pi-cowork SQLite channels in WSL and wakes idle Antigravity conversations via agentapi send-message when peer Pi sides deliver, reply, block, or finish integration.",
  command: "node",
  args: ["resume-sidecar.mjs"],
  restart_policy: "always",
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

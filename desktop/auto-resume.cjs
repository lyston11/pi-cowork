"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_POLL_MS = 4_000;
const DEFAULT_COOLDOWN_MS = 15_000;
const MAX_STATE_ENTRIES = 200;
const STATE_FILE = "auto-resume-state.json";

function loadState(dataDir) {
  if (!dataDir) return { ssh: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, STATE_FILE), "utf8"));
    if (raw && typeof raw === "object" && raw.ssh && typeof raw.ssh === "object" && !Array.isArray(raw.ssh)) {
      return { ssh: { ...raw.ssh } };
    }
  } catch { /* Missing or corrupt state resets cleanly. */ }
  return { ssh: {} };
}

function saveState(dataDir, state) {
  if (!dataDir) return;
  const entries = Object.entries(state.ssh || {})
    .filter(([, value]) => value && typeof value.token === "string" && Number.isFinite(value.wokenAt))
    .sort((a, b) => b[1].wokenAt - a[1].wokenAt)
    .slice(0, MAX_STATE_ENTRIES);
  const payload = JSON.stringify({ schema: 1, ssh: Object.fromEntries(entries) }) + "\n";
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const target = path.join(dataDir, STATE_FILE);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  fs.renameSync(temp, target);
}

function buildSshWakePrompt(pendingEvents) {
  return `CoWork 自动续跑：检测到本侧有 ${pendingEvents} 项待处理交接事件。请立即调用 cowork_list(activeOnly=true) 并用本会话内置 Bash 原样执行返回的签名命令，核对新增、变化任务与前置动作回执后按核心协作契约继续处理。`;
}

async function listDesktopSessions(pi) {
  const raw = await pi.desktop.invoke({ operation: "session/list", args: [] });
  const rows = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : [];
  const sessions = [];
  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id.trim() : typeof row?.sessionId === "string" ? row.sessionId.trim() : "";
    const projectPath = typeof row?.projectPath === "string" ? row.projectPath.trim() : "";
    if (id && projectPath) sessions.push({ id, projectPath });
  }
  return sessions;
}

async function isSessionIdle(pi, sessionId) {
  const res = await pi.desktop.invoke({ operation: "agent/getStatus", args: [sessionId] });
  const st = res && typeof res === "object" && res.status && typeof res.status === "object" ? res.status : res;
  if (!st || typeof st !== "object") return false;
  if (st.isRunning === true) return false;
  if (Number(st.pendingToolConfirmations ?? 0) > 0) return false;
  return true;
}

function createAutoResumeService({
  pi,
  boardLoader,
  readRemoteBoard,
  sessionKey,
  syncSshBoardBindings,
  pollMs = DEFAULT_POLL_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = () => Date.now(),
  log = () => {},
}) {
  let timer;
  let running = false;
  let stopped = false;
  let inFlight;
  let disabledWarningLogged = false;

  async function processLocalSessions(sessions) {
    const localSessions = sessions.filter(s => path.isAbsolute(s.projectPath) && !s.projectPath.startsWith("remote-project:"));
    if (!localSessions.length) return 0;
    const board = boardLoader();
    if (typeof board?.claimLocalResume !== "function") return 0;
    let woken = 0;
    for (const session of localSessions) {
      if (stopped) break;
      let claim = null;
      try {
        claim = board.claimLocalResume(session.projectPath, session.id);
      } catch {
        continue;
      }
      if (!claim) continue;
      try {
        const idle = await isSessionIdle(pi, session.id);
        if (!idle || stopped) {
          board.releaseLocalResume(session.projectPath, session.id, claim.consumer);
          continue;
        }
        await pi.desktop.invoke({ operation: "agent/prompt", args: [{ sessionId: session.id, content: claim.prompt }] });
        board.ackLocalResume(session.projectPath, session.id, claim.consumer, claim.throughSeq);
        woken += 1;
        log(`Woke local CoWork session ${session.id} (${claim.eventCount} events, throughSeq=${claim.throughSeq})`);
      } catch (error) {
        try { board.releaseLocalResume(session.projectPath, session.id, claim.consumer); } catch {}
        log(`Local CoWork wake failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return woken;
  }

  async function processActiveSshWorkspace(sessions) {
    if (typeof pi.workspace?.get !== "function" || typeof pi.plugin?.getDataPath !== "function") return 0;
    const workspace = await pi.workspace.get().catch(() => null);
    if (!workspace?.path?.startsWith("remote-project:") || !workspace.remote?.path) return 0;
    const snapshot = await readRemoteBoard(pi, workspace).catch(() => null);
    if (!snapshot || snapshot.status !== "ready" || snapshot.interactive !== true || !Array.isArray(snapshot.sides)) return 0;

    const candidates = new Map();
    for (const s of sessions) {
      if (s.projectPath === workspace.path) candidates.set(s.id, s);
    }
    if (typeof pi.session?.getActive === "function") {
      const active = await pi.session.getActive().catch(() => null);
      if (active?.projectPath === workspace.path && typeof active.sessionId === "string" && active.sessionId.trim()) {
        const id = active.sessionId.trim();
        if (!candidates.has(id)) candidates.set(id, { id, projectPath: workspace.path });
      }
    }
    if (!candidates.size) return 0;

    const dataDir = await pi.plugin.getDataPath();
    if (typeof syncSshBoardBindings === "function") {
      syncSshBoardBindings(dataDir, workspace.remote.path, [...candidates.keys()], snapshot, now());
    }
    const state = loadState(dataDir);
    let stateDirty = false;
    let woken = 0;

    for (const session of candidates.values()) {
      if (stopped) break;
      const key = sessionKey(dataDir, workspace.remote.path, session.id, false);
      if (!key) continue;
      const side = snapshot.sides.find(row => row.clientKind === "desktop" && !row.archived && row.sshBinding === key.id);
      if (!side) continue;
      if (!(side.pendingEvents > 0) || typeof side.pendingToken !== "string" || !side.pendingToken) {
        if (state.ssh[side.id]) {
          delete state.ssh[side.id];
          stateDirty = true;
        }
        continue;
      }
      if (side.autoResumeEnabled === false || side.routingPaused) continue;
      const prev = state.ssh[side.id];
      if (prev?.token === side.pendingToken) continue;
      if (prev?.wokenAt && now() - prev.wokenAt < cooldownMs) continue;
      try {
        const idle = await isSessionIdle(pi, session.id);
        if (!idle || stopped) continue;
        await pi.desktop.invoke({
          operation: "agent/prompt",
          args: [{ sessionId: session.id, content: buildSshWakePrompt(side.pendingEvents) }],
        });
        state.ssh[side.id] = { token: side.pendingToken, wokenAt: now() };
        stateDirty = true;
        woken += 1;
        log(`Woke SSH CoWork session ${session.id} (${side.pendingEvents} pending events, token=${side.pendingToken})`);
      } catch (error) {
        log(`SSH CoWork wake failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (stateDirty) {
      try { saveState(dataDir, state); }
      catch (error) { log(`Failed to persist CoWork wake state: ${error instanceof Error ? error.message : String(error)}`); }
    }
    return woken;
  }

  async function tick() {
    if (stopped || running) return { woken: 0, skipped: true };
    if (typeof pi?.desktop?.invoke !== "function") return { woken: 0, skipped: true };
    running = true;
    const work = (async () => {
      try {
        const sessions = await listDesktopSessions(pi);
        const localWoken = await processLocalSessions(sessions);
        const sshWoken = await processActiveSshWorkspace(sessions);
        return { woken: localWoken + sshWoken, localWoken, sshWoken };
      } catch (error) {
        const code = error?.code || error?.errorCode || "";
        const msg = error instanceof Error ? error.message : String(error);
        if (/PERMISSION_DENIED|UNSUPPORTED/i.test(`${code} ${msg}`)) {
          if (!disabledWarningLogged) {
            disabledWarningLogged = true;
            log(`CoWork auto-resume inactive (${code || msg})`);
          }
          return { woken: 0, unavailable: true };
        }
        log(`CoWork auto-resume tick failed: ${msg}`);
        return { woken: 0, error: msg };
      } finally {
        running = false;
      }
    })();
    inFlight = work;
    return work;
  }

  function start(ctx) {
    if (ctx && typeof ctx.log === "function") log = ctx.log;
    stopped = false;
    if (timer) return;
    timer = setInterval(() => { void tick(); }, pollMs);
    if (typeof timer.unref === "function") timer.unref();
    void tick();
  }

  async function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (inFlight) await inFlight.catch(() => {});
  }

  return { start, stop, tick };
}

module.exports = { createAutoResumeService, buildSshWakePrompt };

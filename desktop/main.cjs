"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { readRemoteBoard } = require("./remote-board.cjs");
const { createAutoResumeService } = require("./auto-resume.cjs");
const {
  sessionKey,
  requestTicket,
  remoteCommand,
  setSshSessionBound,
  syncSshBoardBindings,
  pingRemoteRpc,
  callRemoteRpc,
} = require("./runtime/desktop-ssh-session.cjs");

const rpcProbeCache = new Map(); // rpc.id -> { reachable: boolean, checkedAt: number }
const RPC_PROBE_TTL_MS = 30_000;

async function isRpcReachable(rpc) {
  if (!rpc || !Number.isSafeInteger(rpc.port) || typeof rpc.id !== "string") return false;
  const now = Date.now();
  const cached = rpcProbeCache.get(rpc.id);
  if (cached && now - cached.checkedAt < RPC_PROBE_TTL_MS) return cached.reachable;
  const reachable = await pingRemoteRpc(rpc);
  rpcProbeCache.set(rpc.id, { reachable, checkedAt: now });
  if (rpcProbeCache.size > 32) rpcProbeCache.delete(rpcProbeCache.keys().next().value);
  return reachable;
}

function currentUiVersion() {
  try {
    const hash = createHash("sha256");
    for (const name of ["index.html", "board.js", "board.css"]) {
      const st = fs.statSync(path.join(__dirname, "renderer", name));
      hash.update(`${name}:${st.size}:${st.mtimeMs}\n`);
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return undefined;
  }
}

function boardContext(workspace, session) {
  if (!workspace?.path || !session?.projectPath || !session.sessionId) return;
  return createHash("sha256").update(JSON.stringify([workspace.path, workspace.remote?.path,
    session.projectPath, session.sessionId])).digest("hex");
}

async function onPanelInvoke(channel, payload) {
  const bind = channel === "cowork.board.bind";
  const branch = channel === "cowork.board.branchAction";
  const memoryCfg = channel === "cowork.board.memoryConfig";
  const manage = branch || channel === "cowork.board.sideAction";
  const deadline = Date.now() + 28_000; // The Desktop panel bridge times out at 30 seconds.
  const bindPayloadValid = bind && (payload == null || (typeof payload === "object" && !Array.isArray(payload) &&
    Object.keys(payload).every(k => k === "name") && (payload.name === undefined || typeof payload.name === "string")));
  if ((manage || memoryCfg) ? (!payload || Object.keys(payload).length !== 2 || typeof payload.context !== "string" || !Object.hasOwn(payload, "operation")) :
    bind ? !bindPayloadValid :
    (channel !== "cowork.board.snapshot" || (payload != null && Object.keys(payload).length))) {
    throw new Error("Unsupported CoWork board request");
  }
  const bindName = bind && typeof payload?.name === "string" && payload.name.trim() ? payload.name.trim() : undefined;
  const selection = () => Promise.all([pi.workspace.get(), pi.session.getActive()]);
  const [workspace, session] = await selection();
  const context = boardContext(workspace, session);
  if (!context || ((manage || memoryCfg) && payload.context !== context)) return { status: "no-workspace" };
  const stillSelected = async () => boardContext(...await selection()) === context;
  const remote = workspace.remote || workspace.path.startsWith("remote-project:") || session.projectPath.startsWith("remote-project:");
  let snapshot;
  if (remote) {
    if (!workspace.path.startsWith("remote-project:") || session.projectPath !== workspace.path) return { status: "no-workspace" };
    snapshot = await readRemoteBoard(pi, workspace);
    // A missing publisher must not prevent the explicit action that starts it.
    // The host exposes remote reads, not arbitrary SSH exec: use the selected
    // chat's native Bash through an explicit user-initiated bind request.
    const needsConnection = ["remote-missing", "remote-stale", "disabled", "waiting"].includes(snapshot.status);
    if (needsConnection && typeof pi.desktop?.invoke === "function") {
      snapshot.canBind = true;
      if (bind) {
        if (!(await stillSelected())) return { status: "no-workspace" };
        const input = { bind: true, ...(bindName ? { name: bindName } : {}) };
        await pi.desktop.invoke({ operation: "agent/prompt", args: [{ sessionId: session.sessionId,
          content: `请调用 cowork_identity，参数 ${JSON.stringify(input)}，并用本会话内置 Bash 原样执行返回的签名命令。SSH 客户端会按需启动 CoWork 服务，无需远程打开或激活。若当前目录不是 Git 仓库根目录，报告具体目录并停止，不要 git init 或猜测其他项目。执行后显示真实结果。` }] });
        return { ok: true, queued: true };
      }
    }
    if ((bind || manage || memoryCfg) && snapshot.remoteMode === "legacy") throw new Error("请更新并重启 SSH 项目的 CoWork 看板发布器，再刷新看板");
    if (bind || manage || memoryCfg || (snapshot.interactive && snapshot.status === "ready")) {
      if ((bind || manage || memoryCfg) && (!snapshot.interactive || snapshot.status !== "ready")) throw new Error("SSH 项目尚未启用双向交接");
      const dataDir = await pi.plugin.getDataPath();
      const rpc = snapshot.rpc;
      delete snapshot.rpc;
      if (!bind && !manage && !memoryCfg && snapshot.interactive && snapshot.status === "ready" && workspace.remote?.path) {
        syncSshBoardBindings(dataDir, workspace.remote.path, [session.sessionId], snapshot);
        if (rpc) snapshot.directSsh = await isRpcReachable(rpc);
      }
      const key = sessionKey(dataDir, workspace.remote?.path, session.sessionId, bind);
      const self = key && snapshot.sides.find(side => side.clientKind === "desktop" && !side.archived && side.sshBinding === key.id);
      if (self) snapshot.selfId = self.id;
      const preview = self && snapshot.branchPreviews?.find(entry => entry.binding === key.id && entry.sideId === self.id);
      if (preview) snapshot.branchPreview = preview.closeout;
      delete snapshot.branchPreviews;
      if (bind || manage || memoryCfg) {
        if (!(await stillSelected())) return { status: "no-workspace" };
        if (!key || ((manage || memoryCfg) && !snapshot.selfId)) throw new Error("请先绑定当前 Desktop SSH 会话");
        let tool, toolInput;
        if (bind) {
          tool = "cowork_identity";
          toolInput = { bind: true, ...(bindName ? { name: bindName } : {}) };
        } else if (memoryCfg) {
          const board = require("./runtime/board.cjs");
          tool = "cowork_desktop_memory_config";
          toolInput = board.parseMemoryModelAction(payload.operation);
        } else {
          if (branch && !snapshot.manageBranches) throw new Error("请升级并重启远端 CoWork 看板发布器");
          const board = require("./runtime/board.cjs");
          tool = branch ? "cowork_desktop_branch_action" : "cowork_desktop_board_action";
          toolInput = branch ? board.parseDesktopBranchAction(payload.operation) : board.parseDesktopSideAction(payload.operation);
        }
        if (rpc && await isRpcReachable(rpc)) {
          const directTicket = requestTicket(key, workspace.remote.path, tool, toolInput, { serviceId: rpc.id });
          const reply = await callRemoteRpc(rpc, directTicket, Math.max(5_000, deadline - Date.now()));
          if (reply.ok) {
            if (bind) {
              setSshSessionBound(dataDir, key.id, true);
              return { ok: true, self: reply.result?.self };
            }
            if (!branch && !memoryCfg && toolInput.action === "archive_side" && toolInput.target?.id === snapshot.selfId) {
              setSshSessionBound(dataDir, key.id, false);
            }
            return reply.result;
          }
          if (!reply.transportError) {
            throw new Error(reply.error);
          }
          rpcProbeCache.delete(rpc.id);
        }
        return { command: remoteCommand(requestTicket(key, workspace.remote.path, tool, toolInput)) };
      }
    }
  } else {
    if (!path.isAbsolute(workspace.path) || !path.isAbsolute(session.projectPath) || path.relative(workspace.path, session.projectPath) !== "") {
      return { status: "no-workspace" };
    }
    const board = require("./runtime/board.cjs");
    if (bind) {
      if (!(await stillSelected())) return { status: "no-workspace" };
      return board.bindLocalSession(session.projectPath, session.sessionId, bindName);
    }
    if (branch) {
      if (!(await stillSelected())) return { status: "no-workspace" };
      const result = await board.manageBranch(session.projectPath, session.sessionId, payload.operation, async () => {
        if (Date.now() >= deadline) throw new Error("分支操作耗时过长，请刷新看板并核对结果");
        const selected = await stillSelected();
        if (Date.now() >= deadline) throw new Error("分支操作耗时过长，请刷新看板并核对结果");
        return selected;
      });
      return await stillSelected() ? result : { status: "no-workspace" };
    }
    if (memoryCfg) {
      if (!(await stillSelected())) return { status: "no-workspace" };
      return board.runMemoryModelAction(payload.operation);
    }
    if (manage) {
      if (!(await stillSelected())) return { status: "no-workspace" };
      return board.manageSide(session.projectPath, session.sessionId, payload.operation);
    }
    snapshot = board.readBoard(session.projectPath, session.sessionId);
    if (snapshot.selfId) {
      snapshot.manageSides = true;
      snapshot.manageBranches = true;
    }
  }
  delete snapshot.branchPreviews;
  delete snapshot.rpc;
  if (!(await stillSelected())) return { status: "no-workspace" };
  const uiVersion = currentUiVersion();
  return { ...snapshot, context, project: workspace.name || path.basename(workspace.path), ...(uiVersion && { uiVersion }) };
}

module.exports = {
  onPanelInvoke,
  async onLoad() {
    await pi.commands.register({ id: "pi.cowork.openBoard", title: "打开 CoWork 看板", keywords: ["cowork", "board", "看板"],
      run: () => pi.ui.revealView({ viewId: "board" }) });
    if (typeof pi.services?.register === "function") {
      const autoResume = createAutoResumeService({
        pi,
        boardLoader: () => require("./runtime/board.cjs"),
        readRemoteBoard,
        sessionKey,
        syncSshBoardBindings,
      });
      pi.services.register({
        id: "cowork-resume",
        start: ctx => autoResume.start(ctx),
        stop: () => autoResume.stop(),
      });
    }
  },
};

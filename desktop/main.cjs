"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { readRemoteBoard } = require("./remote-board.cjs");
const { sessionKey, requestTicket, remoteCommand } = require("./runtime/desktop-ssh-session.cjs");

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
  const manage = branch || channel === "cowork.board.sideAction";
  const deadline = Date.now() + 28_000; // The Desktop panel bridge times out at 30 seconds.
  if (manage ? (!payload || Object.keys(payload).length !== 2 || typeof payload.context !== "string" || !Object.hasOwn(payload, "operation")) :
    ((!bind && channel !== "cowork.board.snapshot") || (payload != null && Object.keys(payload).length))) {
    throw new Error("Unsupported CoWork board request");
  }
  const selection = () => Promise.all([pi.workspace.get(), pi.session.getActive()]);
  const [workspace, session] = await selection();
  const context = boardContext(workspace, session);
  if (!context || (manage && payload.context !== context)) return { status: "no-workspace" };
  const stillSelected = async () => boardContext(...await selection()) === context;
  const remote = workspace.remote || workspace.path.startsWith("remote-project:") || session.projectPath.startsWith("remote-project:");
  let snapshot;
  if (remote) {
    if (!workspace.path.startsWith("remote-project:") || session.projectPath !== workspace.path) return { status: "no-workspace" };
    snapshot = await readRemoteBoard(pi, workspace);
    if ((bind || manage) && snapshot.remoteMode === "legacy") throw new Error("请更新并重启 SSH 项目的 CoWork 看板发布器，再刷新看板");
    if (bind || manage || (snapshot.interactive && snapshot.sides.some(side => side.clientKind === "desktop"))) {
      if ((bind || manage) && (!snapshot.interactive || snapshot.status !== "ready")) throw new Error("SSH 项目尚未启用双向交接");
      const key = sessionKey(await pi.plugin.getDataPath(), workspace.remote?.path, session.sessionId, bind);
      const self = key && snapshot.sides.find(side => side.clientKind === "desktop" && !side.archived && side.sshBinding === key.id);
      if (self) snapshot.selfId = self.id;
      const preview = self && snapshot.branchPreviews?.find(entry => entry.binding === key.id && entry.sideId === self.id);
      if (preview) snapshot.branchPreview = preview.closeout;
      delete snapshot.branchPreviews;
      if (bind || manage) {
        if (!(await stillSelected())) return { status: "no-workspace" };
        if (!key || (manage && !snapshot.selfId)) throw new Error("请先绑定当前 Desktop SSH 会话");
        if (bind) return { command: remoteCommand(requestTicket(key, workspace.remote.path, "cowork_identity", {})) };
        if (branch && !snapshot.manageBranches) throw new Error("请升级并重启远端 CoWork 看板发布器");
        const board = require("./runtime/board.cjs");
        const operation = branch ? board.parseDesktopBranchAction(payload.operation) : board.parseDesktopSideAction(payload.operation);
        return { command: remoteCommand(requestTicket(key, workspace.remote.path,
          branch ? "cowork_desktop_branch_action" : "cowork_desktop_board_action", operation)) };
      }
    }
  } else {
    if (bind) throw new Error("此操作仅适用于 SSH 项目");
    if (!path.isAbsolute(workspace.path) || !path.isAbsolute(session.projectPath) || path.relative(workspace.path, session.projectPath) !== "") {
      return { status: "no-workspace" };
    }
    const board = require("./runtime/board.cjs");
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
  if (!(await stillSelected())) return { status: "no-workspace" };
  const uiVersion = currentUiVersion();
  return { ...snapshot, context, project: workspace.name || path.basename(workspace.path), ...(uiVersion && { uiVersion }) };
}

module.exports = {
  onPanelInvoke,
  async onLoad() {
    await pi.commands.register({ id: "pi.cowork.openBoard", title: "打开 CoWork 看板", keywords: ["cowork", "board", "看板"],
      run: () => pi.ui.revealView({ viewId: "board" }) });
  },
};

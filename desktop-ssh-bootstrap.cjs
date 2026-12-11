'use strict';

const { execFileSync, spawn } = require('node:child_process');
const { existsSync, lstatSync, readFileSync, realpathSync } = require('node:fs');
const { connect } = require('node:net');
const { isAbsolute, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { verifyTicket } = require('./desktop-ssh-session.cjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5_000 }).trimEnd();
}

function socketReady(socketPath) {
  return new Promise(done => {
    const socket = connect(socketPath);
    const finish = value => { socket.destroy(); done(value); };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

// Runs only on the paired SSH host, after the native Bash command was admitted.
// A signed explicit bind authorizes project opt-in, never git init or identity creation here.
async function ensurePublisher(line, cwd = process.cwd()) {
  const checked = verifyTicket(line);
  if (!checked.ok) throw new Error(checked.error);
  const { body } = checked;
  if (!isAbsolute(body.cwd || '')) throw new Error('Expected an absolute SSH project path');
  let root, common;
  try {
    root = realpathSync(body.cwd);
    if (root !== realpathSync(git(root, ['rev-parse', '--show-toplevel']))) {
      throw new Error('not the worktree root');
    }
    common = realpathSync(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (common !== realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))) {
      throw new Error('different repository');
    }
  } catch {
    throw new Error('当前 SSH 工作区不是签名请求对应的 Git 仓库根目录。请在 Desktop 选择具体 Git 项目后重试；无需远程打开或激活，也不会自动 git init。');
  }
  if (body.cwd !== root) throw new Error(`SSH 项目路径必须是规范的 Git 根目录：${root}。请在 Desktop 使用此路径重新绑定。`);
  const entry = join(__dirname, 'desktop-remote-board.mjs');
  if (!existsSync(entry) || !existsSync(join(__dirname, 'desktop/runtime/board.cjs'))) {
    throw new Error('CoWork 远端运行时不完整，请更新已安装的 CoWork 插件。');
  }
  const { assertPublishTarget } = await import(pathToFileURL(entry).href);
  assertPublishTarget(root);
  let enabled = false;
  try { enabled = git(root, ['config', '--local', '--bool', '--get', 'pi-cowork.enabled']) === 'true'; } catch {}
  const wantsBind = body.tool === 'cowork_identity' && body.input &&
    (body.input.bind === true || typeof body.input.name === 'string');
  if (!enabled) {
    if (!wantsBind) throw new Error('当前项目尚未加入 CoWork。请在当前 Desktop 聊天绑定协作侧；无需另开远端程序。');
    git(root, ['config', '--local', 'pi-cowork.enabled', 'true']);
  }
  const socketPath = join(git(root, ['rev-parse', '--absolute-git-dir']), 'pi-cowork-desktop.sock');
  const existing = lstatSync(socketPath, { throwIfNoEntry: false });
  if (existing && !existing.isSocket()) throw new Error('CoWork socket 路径被其他文件占用，已保留原文件。');
  const startedAt = Date.now();
  const alreadyRunning = await socketReady(socketPath);
  const child = alreadyRunning ? undefined : spawn(process.execPath, [entry, '--interact', '--watch', root], {
    cwd: root, detached: true, stdio: 'ignore',
    env: { ...process.env, PI_COWORK_PRESERVE_BINDINGS: '1', PI_COWORK_RELOAD_ON_CHANGE: '0', INVOCATION_ID: '' },
  });
  let startError;
  child?.once('error', error => { startError = error; });
  child?.unref();
  const deadline = Date.now() + 12_000;
  try {
    do {
      if (startError) throw startError;
      const file = join(root, '.pi-cowork-board.json');
      if (existsSync(file)) {
        assertPublishTarget(root);
        const snapshot = JSON.parse(readFileSync(file, 'utf8'));
        const generated = Date.parse(snapshot.generatedAt);
        const age = Date.now() - generated;
        if (snapshot.schema === 1 && snapshot.board?.interactive === true && age >= -120_000 && age <= 120_000 &&
            (alreadyRunning || generated >= startedAt) && await socketReady(socketPath)) {
          return { socketPath, ...(child && { pid: child.pid }) };
        }
      }
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error('CoWork 远端服务或看板自动启动失败，请检查运行时与仓库权限后重试。');
  } catch (error) {
    // Stop only the process we started, never an existing service or a peer.
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    throw error;
  }
}

module.exports = { ensurePublisher };

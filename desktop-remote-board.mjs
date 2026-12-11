import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const filename = '.pi-cowork-board.json';
const byteLimit = 400 * 1024;
const refreshMs = (() => {
  const custom = Number(process.env.PI_COWORK_BOARD_REFRESH_MS);
  return Number.isFinite(custom) && custom >= 100 ? custom : 10_000;
})();
const watchedRuntimeFiles = [
  'desktop-remote-board.mjs',
  'desktop/runtime/board.cjs',
  'desktop-ssh-service.ts',
  'desktop-ssh-session.cjs',
  'tools.ts',
  'store.ts',
  'database.ts', 'database-legacy.ts', 'memory-types.ts', 'memory-validation.ts', 'memory-graph.ts',
  'memory-sources.ts', 'memory-records.ts', 'memory-jobs.ts', 'memory-budget.ts', 'memory-facts.ts', 'memory-tools.ts',
  'schema/memory.sql', 'schema/budget.sql',
  'memory-store.ts',
  'memory-ingest.ts',
  'memory-worker.ts',
  'memory-model.ts',
  'memory-config.ts',
  'board-side-actions.ts',
  'board-branch-actions.ts',
  'agy/board-state.ts',
].map(rel => join(import.meta.dirname, rel));

let loadedBoardStamp = '';
function loadBoardReader() {
  const resolved = require.resolve('./desktop/runtime/board.cjs');
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  const stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : '';
  if (loadedBoardStamp && stamp && stamp !== loadedBoardStamp) {
    delete require.cache[resolved];
  }
  loadedBoardStamp = stamp;
  return require(resolved);
}

function runtimeCodeStamp() {
  return watchedRuntimeFiles.map(file => {
    const st = lstatSync(file, { throwIfNoEntry: false });
    return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : 'missing';
  }).join('|');
}

// Select the human-facing fields explicitly, including fields on nested rows.
export function serializeBoard(source) {
  const board = { status: source.status, tasks: [], sides: [], branches: [], truncated: !!source.truncated };
  if (source.interactive === true) board.interactive = true;
  if (source.interactive === true && source.manageSides === true) board.manageSides = true;
  const envelope = { schema: 1, generatedAt: new Date().toISOString(), board };
  function text(value, limit = 256) {
    if (typeof value !== 'string') return '';
    if (value.length <= limit) return value;
    board.truncated = true;
    return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
  }
  function page(rows, limit = 100) {
    if (!Array.isArray(rows)) return [];
    if (rows.length > limit) board.truncated = true;
    return rows.slice(0, limit);
  }
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  if (board.status === 'ready') {
    // Budget the collections together. Large histories or tasks must not crowd
    // the other tabs out of the first page. Keep schema 1 additive for old readers.
    const collections = [];
    const collect = (sourceRows, output, select) => collections.push({ rows: page(sourceRows), output, select });
    const actor = side => ({ id: text(side?.id), name: text(side?.name) });
    const side = s => ({ ...actor(s), branch: text(s.branch, 512), status: text(s.status, 32),
      ...(s.clientKind && { clientKind: text(s.clientKind, 32), clientLabel: text(s.clientLabel, 48), current: !!s.current, alive: !!s.alive,
        archived: !!s.archived, routingPaused: !!s.routingPaused, autoResumeEnabled: !!s.autoResumeEnabled,
        openTasks: count(s.openTasks), totalTasks: count(s.totalTasks), workspaces: count(s.workspaces),
        pendingEvents: count(s.pendingEvents), ...(s.reason && { reason: text(s.reason, 512) }),
        ...(typeof s.pendingToken === "string" && /^[a-f0-9]{16}$/.test(s.pendingToken) && {pendingToken:s.pendingToken}),
        ...(s.conversationTitle && { conversationTitle: text(s.conversationTitle, 256) }),
        ...(board.manageSides && /^pi_[a-f0-9]{24}$/.test(s.sshBinding) && { sshBinding: s.sshBinding }),
        ...(board.manageSides && typeof s.version === 'string' && /^[a-f0-9]{64}$/.test(s.version) && { version: s.version }) }) });
    collect(source.tasks, board.tasks, t => ({
      id: Number.isSafeInteger(t.id) ? t.id : text(t.id), subject: text(t.subject, 512), body: text(t.body, 4096),
      state: text(t.state, 32), priority: text(t.priority, 32), kind: text(t.kind, 32),
      creator: actor(t.creator), assignee: { ...actor(t.assignee),
        ...(t.assignee?.availability && { availability: text(t.assignee.availability, 32) }) },
      items: page(t.items, 50).map(i => ({ text: text(i.text, 512), checked: i.checked === true })),
      ...(t.commit && { commit: text(t.commit, 64) }),
      ...(t.integration && { integration: { state: text(t.integration.state, 32) } }),
      ...(t.block && { block: { reason: text(t.block.reason, 1024),
        ...(t.block.waitingFor && { waitingFor: text(t.block.waitingFor) }),
        ...(t.block.needsReview && { needsReview: true }), ...(t.block.userRequest && { userRequest: text(t.block.userRequest, 512) }),
        ...(t.block.userRequestNeedsReview && { userRequestNeedsReview: true }) } }),
    }));
    collect(source.sides, board.sides, side);
    collect(source.branches, board.branches, b => ({ name: text(b.name, 512), current: b.current === true }));
    if (Array.isArray(source.historySides)) {
      board.historySides = [];
      collect(source.historySides, board.historySides, side);
    }
    if (source.sideCounts) {
      board.sideCounts = Object.fromEntries(['currentTotal', 'historyTotal', 'historyUnarchivedCount', 'historyArchivedCount']
        .map(key => [key, count(source.sideCounts[key])]));
    }
    function collectCloseout(closeout, reviewed = false) {
      const { main } = closeout;
      const grouped = { main: { state: text(main.state, 48), tip: text(main.tip, 64),
        remoteTip: text(main.remoteTip, 64), reason: text(main.reason, 512) }, totals: {} };
      for (const key of ['active', 'archive', 'remote']) {
        grouped.totals[key] = count(closeout.totals[key]);
        grouped[key] = [];
        collect(closeout[key], grouped[key], b => ({ name: text(b.name, reviewed ? 1024 : 512), tip: text(b.tip, 64),
          current: b.current === true, state: text(b.state, 64), reason: text(b.reason, 512),
          ...(reviewed && key === 'active' && b.target && b.target.branch === `refs/heads/${b.name}` &&
            b.target.branch.length <= 1024 && b.target.expectedTip === b.tip && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(b.tip) &&
            { target: { branch: b.target.branch, expectedTip: b.tip } }) }));
      }
      return grouped;
    }
    if (source.closeout) board.closeout = collectCloseout(source.closeout);
    if (board.interactive && source.manageBranches === true) {
      board.manageBranches = true;
      board.branchPreviews = page(source.branchPreviews, 4).map(({ binding, sideId, closeout }) => ({
        binding: text(binding, 27), sideId: text(sideId),
        closeout: { ...collectCloseout(closeout, true), observedAt: count(closeout.observedAt), errorCount: count(closeout.errorCount) },
      }));
    }
    let bytes = Buffer.byteLength(JSON.stringify(envelope)) + 1;
    const rows = Math.max(...collections.map(c => c.rows.length));
    for (let i = 0; i < rows; i++) {
      for (const c of collections) {
        if (c.full || i >= c.rows.length) continue;
        const value = c.select(c.rows[i]);
        const cost = Buffer.byteLength(JSON.stringify(value)) + (c.output.length ? 1 : 0);
        if (bytes + cost >= byteLimit) { c.full = true; board.truncated = true; continue; }
        bytes += cost;
        c.output.push(value);
      }
    }
  } else if (board.status !== 'waiting' && board.status !== 'disabled') {
    throw new Error('Unsupported board status');
  }
  return JSON.stringify(envelope) + '\n';
}

function git(cwd, args, allowMissing = false) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) throw r.error;
  if (allowMissing && r.status === 1) return undefined;
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim()}`);
  return r.stdout.replace(/\n$/, '');
}

function checkedRoot(path) {
  if (!isAbsolute(path)) throw new Error('Provide an absolute Git worktree root');
  const root = realpathSync(path);
  if (root !== realpathSync(git(root, ['rev-parse', '--show-toplevel']))) {
    throw new Error('Provide the Git worktree root itself');
  }
  return root;
}

function enabled(root) {
  try { return git(root, ['config', '--local', '--bool', '--get', 'pi-cowork.enabled'], true) === 'true'; }
  catch { return false; }
}
const ignored = (root, name) => git(root, ['check-ignore', '-q', '--', name], true) !== undefined;
const stat = path => lstatSync(path, { throwIfNoEntry: false });
function untracked(root) {
  if (git(root, ['ls-files', '-z', '--', filename])) throw new Error(`Refusing tracked ${filename}`);
}

function ensureIgnored(root) {
  if (ignored(root, filename)) return;
  // --git-path resolves the final symlink, bypassing O_NOFOLLOW on exclude.
  const info = join(git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']), 'info');
  const exclude = join(info, 'exclude');
  if (!stat(info)) mkdirSync(info, { mode: 0o700 });
  if (!lstatSync(info).isDirectory()) throw new Error('Unsafe Git info directory');
  const existing = stat(exclude);
  if (existing && !existing.isFile()) throw new Error('Unsafe Git exclude file');
  const fd = openSync(exclude, constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_APPEND | constants.O_RDWR | constants.O_CREAT, 0o600);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error('Unsafe Git exclude file');
    const rules = readFileSync(fd, 'utf8');
    const rule = '/' + filename;
    if (!rules.split(/\r?\n/).includes(rule)) {
      writeFileSync(fd, (rules && !rules.endsWith('\n') ? '\n' : '') + rule + '\n');
    }
  } finally { closeSync(fd); }
  if (!ignored(root, filename)) throw new Error(`Git does not ignore ${filename}`);
}

// Each committed snapshot has an empty receipt outside the worktree. Inode
// identity protects replacements, and the digest protects in-place user edits.
function receipt(gitDir, st, contents) {
  const digest = createHash('sha256').update(contents).digest('hex');
  return join(gitDir, `pi-cowork-board-${st.dev}-${st.ino}-${digest}.owner`);
}

function previousReceipt(target, gitDir) {
  const st = stat(target);
  if (!st) return undefined;
  if (st.isFile() && st.size < byteLimit) {
    const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (opened.isFile() && opened.size < byteLimit) {
        const marker = receipt(gitDir, opened, readFileSync(fd));
        const proof = stat(marker);
        if (proof?.isFile() && proof.size === 0) return marker;
      }
    } finally { closeSync(fd); }
  }
  throw new Error(`Refusing unexpected existing ${filename}`);
}

function publish(root, service) {
  const target = join(root, filename);
  const gitDir = git(root, ['rev-parse', '--absolute-git-dir']);
  const old = previousReceipt(target, gitDir);
  untracked(root);
  function removePrevious() {
    if (old && previousReceipt(target, gitDir) === old) {
      unlinkSync(target);
      rmSync(old, { force: true });
    }
  }
  if (!enabled(root)) { removePrevious(); return; }
  try { ensureIgnored(root); }
  catch (error) { removePrevious(); throw error; }

  const { readBoard } = loadBoardReader();
  const board = readBoard(root, '');
  if (board.status === 'disabled') { removePrevious(); return; }
  const data = serializeBoard({ ...board, interactive: !!service, manageSides: !!service, manageBranches: !!service,
    branchPreviews: service?.branchPreviews() });
  // Usually stage inside Git metadata. A linked worktree on another volume
  // needs same-volume staging for rename; ignore its entire private temp dir.
  const crossDevice = statSync(root).dev !== statSync(gitDir).dev;
  const temp = mkdtempSync(join(crossDevice ? root : gitDir, '.pi-cowork-board-'));
  const stage = join(temp, 'snapshot');
  let marker;
  let installed = false;
  try {
    if (crossDevice) {
      writeFileSync(join(temp, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
      if (!ignored(root, stage)) throw new Error('Git does not ignore snapshot staging');
    }
    writeFileSync(stage, data, { flag: 'wx', mode: 0o600 });
    const newMarker = receipt(gitDir, statSync(stage, { bigint: true }), data);
    writeFileSync(newMarker, '', { flag: 'wx', mode: 0o600 });
    marker = newMarker;
    untracked(root);
    if (!enabled(root)) { removePrevious(); return; }
    if (!ignored(root, filename)) { removePrevious(); throw new Error(`Git does not ignore ${filename}`); }
    if (previousReceipt(target, gitDir) !== old) throw new Error('Board destination changed');
    if (old) renameSync(stage, target);
    else linkSync(stage, target); // atomic first publication; fails if a destination appeared
    installed = true;
    if (old) rmSync(old, { force: true });
  } finally {
    rmSync(temp, { recursive: true, force: true });
    if (marker && !installed) rmSync(marker, { force: true });
  }
}

async function main(args) {
  const interact = args[0] === '--interact';
  if (interact) args = args.slice(1);
  const watch = args[0] === '--watch';
  if ((interact && !watch) || args.length !== (watch ? 2 : 1)) throw new Error('Usage: node desktop-remote-board.mjs [--watch | --interact --watch] /absolute/repo');
  // In particular, an invocation from a hook must not use the hook's index or
  // another project's GIT_DIR. The bundled reader spawns its own Git commands.
  const path = args.at(-1);
  if (!isAbsolute(path)) throw new Error('Provide an absolute Git worktree root');
  for (const key of git(path, ['rev-parse', '--local-env-vars']).split('\n')) delete process.env[key];
  const root = checkedRoot(path);
  if (!watch) return publish(root);
  const original = statSync(root, { bigint: true });
  const initialStamp = runtimeCodeStamp();
  const autoReloadOnChange = Boolean(process.env.INVOCATION_ID) || process.env.PI_COWORK_RELOAD_ON_CHANGE === '1';
  const service = interact ? await (await import('./desktop-ssh-service.ts')).startDesktopSshService(root) : undefined;
  let stopping = false;
  let timer;
  const shutdown = (preserveBindings, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    if (timer) clearInterval(timer);
    if (exitCode) process.exitCode = exitCode;
    service?.close({ preserveBindings }).catch(error => { console.error(error.message); process.exitCode = 1; });
  };
  const tick = () => {
    if (stopping) return;
    if (autoReloadOnChange) {
      const currentStamp = runtimeCodeStamp();
      if (currentStamp !== initialStamp && lstatSync(join(import.meta.dirname, 'desktop/runtime/board.cjs'), { throwIfNoEntry: false })) {
        console.error('CoWork board publisher code updated on disk; restarting while preserving SSH bindings');
        shutdown(true, 75);
        return;
      }
    }
    try {
      const current = lstatSync(root, { bigint: true });
      if (current.dev !== original.dev || current.ino !== original.ino || checkedRoot(root) !== root) {
        throw new Error('The named Git worktree was replaced');
      }
      publish(root, service);
      service?.memoryTick();
    } catch (error) { console.error(`Board refresh failed: ${error.message}`); }
  };
  timer = setInterval(tick, refreshMs);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => shutdown(false, 0));
  process.once('SIGHUP', () => shutdown(true, 75));
  tick();
}

if (import.meta.main || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

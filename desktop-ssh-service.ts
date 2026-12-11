import { createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, type BigIntStats } from 'node:fs';
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { openVersionedDatabase } from './database.ts';
import { ingestDesktopBatch } from './memory-ingest.ts';
import { runMemoryModelAction } from './memory-model-ui.ts';
import { backgroundMemoryTick } from './memory-worker.ts';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Value } from 'typebox/value';
import { resolveChannel } from './channel.ts';
import { gitSync } from './repository.ts';
import { IntegrationWorker, integrationRepository } from './integration.ts';
import { HandoffStore } from './store.ts';
import { buildSideDraft, createCoworkTools, isCoworkEnabled, resolveSideIdentity, UNBOUND_SIDE_ERROR } from './tools.ts';
import type { Side } from './types.ts';
import { parseDesktopSideAction, runDesktopSideAction } from './board-side-actions.ts';
import { listActiveAgySides } from './agy/board-state.ts';
import { branchPreviewLifetime, parseDesktopBranchAction, runDesktopBranchAction, type BoardBranchPreview } from './board-branch-actions.ts';
import ssh from './desktop-ssh-session.cjs';

const limit = 1024 * 1024;
const lifetime = 120_000;
const ed25519 = Buffer.from('302a300506032b6570032100', 'hex');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const allowed = new Set(['cowork_identity', 'cowork_sides', 'cowork_list', 'cowork_read', 'cowork_create', 'cowork_reply',
  'cowork_check', 'cowork_complete', 'cowork_close', 'cowork_reopen', 'cowork_cancel', 'cowork_priority',
  'cowork_block', 'cowork_unblock', 'cowork_action', 'cowork_workspace', 'cowork_reconcile', 'cowork_auto',
  'cowork_integration_policy', 'cowork_integrate', 'cowork_takeover', 'cowork_memory']);
const tools = new Map(createCoworkTools().filter(spec => allowed.has(spec.name)).map(spec => [spec.name, spec]));
const inspect = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const same = (a: BigIntStats | undefined, b: BigIntStats | undefined) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);

function decode(value: unknown, size?: number): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Expected unpadded base64url');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (size !== undefined && bytes.length !== size)) throw new Error('Invalid base64url encoding or length');
  return bytes;
}

function authenticate(line: Buffer) {
  const ticket = JSON.parse(utf8.decode(line));
  if (!object(ticket) || ticket.v !== 1 || typeof ticket.key !== 'string') throw new Error('Invalid ticket envelope');
  const rawKey = decode(ticket.key, 32);
  const key = createPublicKey({ key: Buffer.concat([ed25519, rawKey]), type: 'spki', format: 'der' });
  const message = decode(ticket.message);
  if (!verify(null, message, key, decode(ticket.signature, 64))) throw new Error('Invalid ticket signature');
  const body = JSON.parse(utf8.decode(message));
  if (!object(body) || typeof body.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(body.nonce)) throw new Error('Invalid ticket nonce');
  const now = Date.now();
  if (typeof body.exp !== 'number' || !Number.isSafeInteger(body.exp) || body.exp <= now || body.exp > now + lifetime) {
    throw new Error('Ticket expired or outside the 120-second window');
  }
  return { sessionId: `desktop:ssh:${ticket.key}`, nonce: body.nonce, exp: body.exp, body };
}

// The public name and its ownership receipt are hard links to a socket initially
// bound in a private directory. Node can only auto-unlink its private bind name.
function receipt(path: string, st: BigIntStats) { return `${path}.${st.dev}-${st.ino}.owner`; }
function unlinkOwned(path: string, st: BigIntStats) {
  if (same(inspect(path), st)) unlinkSync(path);
}
async function staleSocket(path: string) {
  const st = inspect(path);
  if (!st) return;
  if (!st.isSocket() || st.uid !== BigInt(process.getuid!()) || !same(st, inspect(receipt(path, st)))) {
    throw new Error(`Refusing unexpected existing ${path}`);
  }
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(path);
    const timer = setTimeout(() => probe.destroy(new Error('Socket probe timed out')), 2000);
    probe.once('close', () => clearTimeout(timer));
    probe.once('connect', () => probe.destroy(new Error('Desktop SSH service is already listening')));
    probe.once('error', err => (err as NodeJS.ErrnoException).code === 'ECONNREFUSED' ? resolve() : reject(err));
  });
  return st;
}

function transaction(db: DatabaseSync, apply: () => void) {
  db.exec('BEGIN IMMEDIATE');
  try { apply(); db.exec('COMMIT'); }
  catch (err) { db.exec('ROLLBACK'); throw err; }
}

function readRequest(
  socket: Socket,
  dispatch: (line: Buffer, validateConnected: () => void) => Promise<unknown>,
  pending: Set<Promise<void>>,
) {
  const chunks: Buffer[] = [];
  let bytes = 0, started = false, finished = false;
  let timer = setTimeout(() => fail('Request timed out'), 10_000);
  function send(value: object) {
    if (finished || socket.destroyed) return;
    finished = true;
    clearTimeout(timer);
    socket.pause();
    timer = setTimeout(() => socket.destroy(), 2000);
    const json = JSON.stringify(value) + '\n';
    socket.end(Buffer.byteLength(json) <= limit ? json : '{"ok":false,"error":"Result exceeds 1 MiB"}\n', () => socket.destroy());
  }
  function fail(error: string) { send({ ok: false, error }); }
  socket.once('error', () => socket.destroy());
  socket.once('close', () => clearTimeout(timer));
  socket.once('end', () => { if (!started) fail('Expected one newline-terminated JSON ticket'); });
  socket.on('data', (chunk: Buffer) => {
    if (finished || started) return;
    bytes += chunk.length;
    if (bytes > limit) return fail('Request exceeds 1 MiB');
    const newline = chunk.indexOf(10);
    if (newline === -1) { chunks.push(chunk); return; }
    if (newline !== chunk.length - 1) return fail('Expected a single JSON line');
    chunks.push(chunk.subarray(0, newline));
    started = true;
    socket.pause();
    clearTimeout(timer);
    timer = setTimeout(() => fail('Action timed out; check task state before retrying'), 60_000);
    const validateConnected = () => {
      if (finished || socket.destroyed) throw new Error('CoWork client disconnected or timed out');
    };
    const run = dispatch(Buffer.concat(chunks), validateConnected).then(result => {
      if (result && typeof result === 'object' && '__rawResponse' in result) {
        send((result as { __rawResponse: object }).__rawResponse);
      } else {
        send({ ok: true, result });
      }
    }, err => fail(errorText(err)));
    pending.add(run);
    void run.finally(() => pending.delete(run));
  });
}

export interface DesktopSshServiceOptions {
  onMutated?: () => void;
  enableTcpLoopback?: boolean;
}

/** One local mailbox per signed public key, kept registered across SSH connections. */
export async function startDesktopSshService(root: string, options: DesktopSshServiceOptions = {}) {
  if (!process.getuid || !isAbsolute(root) || root !== realpathSync(root)) throw new Error('Provide the canonical absolute Unix Git worktree root');
  const original = inspect(root);
  const gitDir = realpathSync(gitSync(root, ['rev-parse', '--absolute-git-dir']));
  const metadata = inspect(gitDir);
  function validateRoot() {
    if (!same(inspect(root), original) || realpathSync(gitSync(root, ['rev-parse', '--show-toplevel'])) !== root ||
        realpathSync(gitSync(root, ['rev-parse', '--absolute-git-dir'])) !== gitDir || !same(inspect(gitDir), metadata)) {
      throw new Error('Git worktree or metadata directory changed');
    }
    if (!isCoworkEnabled(root)) throw new Error('CoWork is disabled in this repository');
  }
  validateRoot();
  const socketPath = join(gitDir, 'pi-cowork-desktop.sock');
  // libuv silently truncates overlong sockaddr_un paths on some platforms.
  if (Buffer.byteLength(socketPath) > (process.platform === 'linux' ? 107 : 103)) throw new Error('Git directory path exceeds the Unix socket path limit');
  const stale = await staleSocket(socketPath);
  validateRoot();
  const channel = resolveChannel(root);
  const board = new HandoffStore(channel.rootDir);
  let db: DatabaseSync;
  try { db = openVersionedDatabase(board.dbPath, { family: 'cowork-handoff', version: 1, create: false, busyTimeoutMs: 5000 }); }
  catch (error) { board.close(); throw error; }
  const sides = new Map<string, Side>();
  const previews = new Map<string, { binding: string; sideId: string; closeout: BoardBranchPreview }>();
  const connections = new Set<Socket>();
  const pending = new Set<Promise<void>>();
  const serviceId = randomBytes(16).toString('hex');
  const serviceIdBuf = Buffer.from(serviceId, 'utf8');
  const enableTcpLoopback = options.enableTcpLoopback ?? (process.env.PI_COWORK_SSH_TCP !== '0');
  let tcpServer: Server | undefined;
  let tcpPort: number | undefined;
  let worker: IntegrationWorker | undefined;
  let stopped = false;
  let published: BigIntStats | undefined;

  const notifyMutated = () => {
    if (stopped) return;
    try { options.onMutated?.(); } catch { /* Best-effort immediate snapshot refresh. */ }
  };

  const startIntegration = () => {
    if (stopped) return;
    if (worker) {
      void worker.tick().catch(error => console.error('CoWork integration worker:', error));
      return;
    }
    const { repo } = integrationRepository(root);
    worker = new IntegrationWorker(board, repo);
    worker.start();
  };

  async function dispatch(line: Buffer, validateConnected: () => void, isTcp = false) {
    if (line.byteLength <= 128) {
      let maybePing: unknown;
      try { maybePing = JSON.parse(utf8.decode(line)); } catch {}
      if (object(maybePing) && typeof maybePing.ping === 'string' && Object.keys(maybePing).length === 1) {
        const candidate = Buffer.from(maybePing.ping, 'utf8');
        const matched = candidate.length === serviceIdBuf.length && timingSafeEqual(candidate, serviceIdBuf);
        return { __rawResponse: matched ? { ok: true, pong: serviceId } : { ok: false, error: 'Service ID mismatch' } };
      }
    }
    const { sessionId, nonce, exp, body } = authenticate(line);
    if (isTcp) {
      if (typeof body.serviceId !== 'string' || body.serviceId !== serviceId) {
        throw new Error('Ticket serviceId does not match this Desktop SSH service');
      }
    } else if (body.serviceId !== undefined && body.serviceId !== serviceId) {
      throw new Error('Ticket serviceId does not match this Desktop SSH service');
    }
    // Commit consumption before dispatch, including validation and tool errors.
    const now = Date.now();
    db.prepare('DELETE FROM desktop_ssh_receipts WHERE rowid IN (SELECT rowid FROM desktop_ssh_receipts WHERE expires<=? LIMIT 64)').run(now);
    if (exp <= now) throw new Error('Ticket expired');
    if (!db.prepare('INSERT OR IGNORE INTO desktop_ssh_receipts(session,nonce,expires) VALUES(?,?,?)').run(sessionId, nonce, now + lifetime).changes) {
      throw new Error('Ticket nonce already used');
    }
    if (body.v !== 1 || body.cwd !== root) throw new Error('Ticket version or worktree does not match this service');
    function validateService() {
      const endpoint = inspect(socketPath);
      if (stopped || !published || !endpoint || !same(endpoint, published) || endpoint.uid !== published.uid || (endpoint.mode & 0o777n) !== 0o600n) {
        throw new Error('Desktop SSH service binding changed');
      }
      validateRoot();
    }
    validateService();
    if (body.tool === 'cowork_desktop_memory_ingest') {
      const actor = board.sessionSide(sessionId);
      if (!actor || actor.removedAt || actor.pid !== process.pid || actor.worktree !== root || board.isSideArchived(actor.id)) {
        throw new Error('Bind the current Desktop SSH session before memory ingestion');
      }
      validateConnected(); validateService();
      return ingestDesktopBatch(board, actor, body.input);
    }
    if (body.tool === 'cowork_desktop_memory_config') {
      const actor = board.sessionSide(sessionId);
      if (!actor || actor.removedAt || actor.pid !== process.pid || actor.worktree !== root || board.isSideArchived(actor.id)) {
        throw new Error('请先绑定当前 Desktop SSH 会话，再读取或修改记忆模型配置');
      }
      validateConnected(); validateService();
      return runMemoryModelAction(body.input);
    }
    // Human board requests use the same signed, same-owner SSH socket.
    if (body.tool === 'cowork_desktop_board_action' || body.tool === 'cowork_desktop_branch_action') {
      const actor = board.sessionSide(sessionId);
      if (!actor || actor.removedAt || actor.pid !== process.pid || actor.worktree !== root) {
        throw new Error('Bind the current Desktop SSH session before managing project sides');
      }
      if (body.tool === 'cowork_desktop_branch_action') {
        const operation = parseDesktopBranchAction(body.input);
        const binding = ssh.sshBoardBinding(sessionId);
        previews.delete(binding);
        const result = await runDesktopBranchAction(board, root, actor, operation, () => {
          validateConnected();
          validateService();
        });
        if (result?.preview) {
          previews.set(binding, { binding, sideId: actor.id, closeout: result.preview });
          if (previews.size > 4) previews.delete(previews.keys().next().value!);
        }
        notifyMutated();
        return result;
      }
      const operation = parseDesktopSideAction(body.input);
      const sideResult = runDesktopSideAction(board, operation, actor, () => listActiveAgySides()
        .filter(side => side.channelId === channel.id).map(side => side.sideId));
      notifyMutated();
      return sideResult;
    }
    const spec = typeof body.tool === 'string' && tools.get(body.tool);
    if (!spec) throw new Error('Tool is not allowed over Desktop SSH');
    const input = body.input;
    if (!object(input) || Object.keys(input).some(k => !Object.hasOwn(spec.parameters.properties, k)) || !Value.Check(spec.parameters, input)) {
      throw new Error(`Invalid parameters for ${spec.name}; expected ${Object.keys(spec.parameters.properties).join(', ') || 'an empty object'}`);
    }
    const bound = board.sessionSide(sessionId);
    const prior = sides.get(sessionId);
    if (prior && (bound?.id !== prior.id || bound?.sessionId !== sessionId || bound.pid !== process.pid || bound.worktree !== root)) {
      throw new Error('Desktop side binding changed');
    }
    if (bound && !bound.removedAt && (bound.pid !== process.pid || bound.worktree !== root)) {
      let alive = true;
      try { process.kill(bound.pid, 0); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; alive = false; }
      if (alive) throw new Error('Desktop side is bound to another live service');
    }
    const wantsBind = spec.name === 'cowork_identity' && (input.bind === true || input.name !== undefined);
    const isUnboundAllowed = (spec.name === 'cowork_identity' && !wantsBind) || spec.name === 'cowork_sides' || spec.name === 'cowork_takeover';
    if (!bound && !wantsBind && !isUnboundAllowed) {
      throw new Error(UNBOUND_SIDE_ERROR);
    }
    let self: Side | undefined = bound;
    if (wantsBind) {
      if (input.name !== undefined) {
        const trimmed = String(input.name).trim();
        if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
          throw new Error('Side name cannot be empty or contain control characters');
        }
      }
      const historical = board.historicalSessionSide(sessionId);
      if (historical?.removedAt || bound?.removedAt) {
        throw new Error('CoWork 侧已归档，仅可查看原记录');
      }
      self = resolveSideIdentity({ board, cwd: root, sessionId, pid: process.pid, defaultName: 'PI-Desktop (SSH)', clientKind: 'desktop' });
      if (!self.removedAt) sides.set(sessionId, self);
    } else if (bound && !bound.removedAt) {
      self = resolveSideIdentity({ board, cwd: root, sessionId, pid: process.pid, defaultName: 'PI-Desktop (SSH)', clientKind: 'desktop' });
      if (!self.removedAt) sides.set(sessionId, self);
    }
    if (spec.name === 'cowork_workspace' && input.path !== undefined) {
      if (typeof input.path !== 'string' || !isAbsolute(input.path)) {
        throw new Error('Provide an absolute worktree path');
      }
      const rootTarget = integrationRepository(root);
      const workspaceTarget = integrationRepository(input.path);
      if (workspaceTarget.repo !== rootTarget.repo || workspaceTarget.targetKey !== rootTarget.targetKey) {
        throw new Error('Workspace belongs to another repository or target');
      }
    }
    // Completion can preserve a Git ref before the store records the event.
    // Check the assignee before allowing those delivery side effects.
    if (spec.name === 'cowork_complete' && board.read(input.id as number, self!.id).assignee.id !== self!.id) {
      throw new Error('Only the assignee can complete this task');
    }
    const observedSeq = self && !self.removedAt && spec.name === 'cowork_list' && input.activeOnly === true && input.before === undefined
      ? board.prepareObservedResume(self.id)
      : 0;
    const result = await spec.execute(input, {
      cwd: root,
      channel,
      board: () => board,
      peekBoard: () => board,
      identity: () => {
        if (!self) throw new Error(UNBOUND_SIDE_ERROR);
        return self;
      },
      peekIdentity: () => self,
      bindIdentity: () => {
        if (!self) {
          self = resolveSideIdentity({ board, cwd: root, sessionId, pid: process.pid, defaultName: 'PI-Desktop (SSH)', clientKind: 'desktop' });
          if (!self.removedAt) sides.set(sessionId, self);
        }
        return self;
      },
      draftIdentity: () => buildSideDraft({ board, cwd: root, sessionId, pid: process.pid, defaultName: 'PI-Desktop (SSH)', clientKind: 'desktop' }),
      mode: 'desktop',
      sessionId,
      // A takeover inherits a different side id under this same signed key.
      onResumeStart: side => {
        self = side;
        if (!side.removedAt) sides.set(sessionId, side);
      },
      onIntegrationStart: startIntegration,
    });
    if (observedSeq > 0 && self) board.acknowledgeObservedResume(self.id, observedSeq);
    const mutatingTool = wantsBind
      || (spec.name === 'cowork_auto' && input.enabled !== undefined)
      || (spec.name !== 'cowork_identity' && spec.name !== 'cowork_sides' && spec.name !== 'cowork_read' && spec.name !== 'cowork_reconcile' && spec.name !== 'cowork_memory');
    if (mutatingTool || observedSeq > 0) notifyMutated();
    return JSON.parse(result.content[0].text);
  }

  function isOtherLiveBoardService(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try { process.kill(pid, 0); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
      // On Linux, EPERM means a root/system process owns this PID (e.g. PID reuse after reboot),
      // never another user-owned Desktop SSH board publisher.
      if (process.platform === 'linux' && (err as NodeJS.ErrnoException).code === 'EPERM') return false;
      return true;
    }
    if (process.platform === 'linux') {
      try {
        const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
        // Only treat the PID as another live SSH publisher if it is actually running
        // desktop-remote-board (guards against OS/WSL reboot PID reuse).
        return cmdline.includes('desktop-remote-board');
      } catch {
        return false;
      }
    }
    return true;
  }

  function adoptOrphanedDesktopBindings() {
    let after: string | undefined;
    for (;;) {
      const page = board.sidePage({ scope: 'current', after, limit: 100 });
      for (const side of page.sides) {
        if (side.removedAt || !side.sessionId.startsWith('desktop:ssh:') || side.worktree !== root || side.pid === process.pid) continue;
        if (isOtherLiveBoardService(side.pid)) continue;
        const adopted = resolveSideIdentity({ board, cwd: root, sessionId: side.sessionId,
          pid: process.pid, defaultName: 'PI-Desktop (SSH)', clientKind: 'desktop' });
        sides.set(side.sessionId, adopted);
      }
      if (!page.nextAfter) break;
      after = page.nextAfter;
    }
  }

  const attachSocket = (isTcp: boolean) => (socket: Socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
    readRequest(socket, (line, validateConnected) => dispatch(line, validateConnected, isTcp), pending);
  };
  const server = createServer({ allowHalfOpen: true }, attachSocket(false));
  server.maxConnections = 64;
  try {
    const stage = mkdtempSync(join(gitDir, '.pcs-'));
    const bind = join(stage, 's');
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(bind, resolve); });
      const st = lstatSync(bind, { bigint: true });
      chmodSync(bind, 0o600);
      if (enableTcpLoopback) {
        const loopback = createServer({ allowHalfOpen: true }, attachSocket(true));
        loopback.maxConnections = 64;
        try {
          await new Promise<void>((resolve, reject) => {
            loopback.once('error', reject);
            loopback.listen(0, '127.0.0.1', resolve);
          });
          const addr = loopback.address() as AddressInfo | null;
          if (addr && typeof addr.port === 'number' && addr.port > 0) {
            tcpServer = loopback;
            tcpPort = addr.port;
          } else {
            loopback.close();
          }
        } catch {
          if (loopback.listening) loopback.close();
        }
      }
      adoptOrphanedDesktopBindings();
      transaction(db, () => {
        validateRoot();
        if (stale && same(stale, inspect(socketPath)) && same(stale, inspect(receipt(socketPath, stale)))) {
          unlinkOwned(socketPath, stale);
          unlinkOwned(receipt(socketPath, stale), stale);
        }
        linkSync(bind, receipt(socketPath, st));
        try { linkSync(bind, socketPath); }
        catch (err) { unlinkOwned(receipt(socketPath, st), st); throw err; }
        published = st;
      });
      unlinkOwned(bind, st);
      try { startIntegration(); } catch { /* No origin: task collaboration still works. */ }
    } finally {
      // On failed publication close() unlinks the private bind name synchronously.
      if (!published && server.listening) server.close();
      rmdirSync(stage);
    }
  } catch (err) {
    if (tcpServer?.listening) tcpServer.close();
    if (server.listening) server.close();
    if (published) { unlinkOwned(socketPath, published); unlinkOwned(receipt(socketPath, published), published); }
    await worker?.stop().catch(() => {});
    worker = undefined;
    db.close(); board.close();
    throw err;
  }

  let closing: Promise<void> | undefined;
  async function shutdown(options?: { preserveBindings?: boolean }) {
    stopped = true;
    const preserveBindings = options?.preserveBindings === true;
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    const tcpClosed = tcpServer
      ? new Promise<void>(resolve => tcpServer!.close(() => resolve()))
      : Promise.resolve();
    for (const socket of connections) socket.destroy();
    try {
      await Promise.all([closed, tcpClosed, ...pending]);
      try { await worker?.stop(); }
      finally { worker = undefined; }
      transaction(db, () => {
        if (!preserveBindings) {
          // Compare and release under the same writer lock. Another worktree or
          // process can bind the same session between a lookup and board.release().
          const release = db.prepare(`UPDATE handoff_side_bindings SET session_id=NULL WHERE side_id=? AND session_id=?
            AND EXISTS (SELECT 1 FROM handoff_sides WHERE id=? AND session_id=? AND pid=? AND worktree=?)`);
          for (const side of sides.values()) {
            if (release.run(side.id, side.sessionId, side.id, side.sessionId, process.pid, root).changes) {
              db.prepare('UPDATE handoff_side_sessions SET released_at=? WHERE side_id=? AND session_id=?').run(new Date().toISOString(), side.id, side.sessionId);
            }
          }
        }
        unlinkOwned(socketPath, published!);
        unlinkOwned(receipt(socketPath, published!), published!);
      });
    } finally { db.close(); board.close(); }
  }
  let lastMemoryTick = 0;
  const memoryTick = () => {
    if (stopped || Date.now() - lastMemoryTick < 60_000 || !isCoworkEnabled(root)) return;
    lastMemoryTick = Date.now();
    for (const actor of sides.values()) void backgroundMemoryTick(board, actor, 'desktop-ssh');
  };
  return {
    socketPath,
    rpc: tcpPort ? { port: tcpPort, id: serviceId } : undefined,
    memoryTick,
    close: (options?: { preserveBindings?: boolean }) => closing ??= shutdown(options),
    branchPreviews: () =>
      [...previews.values()].filter(entry => Date.now() - entry.closeout.observedAt < branchPreviewLifetime).reverse(),
  };
}

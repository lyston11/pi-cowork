"use strict";

const { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, verify } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { connect } = require('node:net');
const { join, posix } = require('node:path');

const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const ticketLifetime = 120_000;
const boundStateFile = 'ssh-bound-sessions.json';
const maxBoundEntries = 500;
const maxRpcBytes = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function sshBoardBinding(sessionId) {
  return 'pi_' + createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
}

function decodeBase64url(value, size) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Expected unpadded base64url');
  }
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (size !== undefined && bytes.length !== size)) {
    throw new Error('Invalid base64url encoding or length');
  }
  return bytes;
}

// The plugin owns this directory. Never place private material in the shared snapshot or worktree.
function sessionKey(directory, cwd, sessionId, create) {
  if (!directory || !posix.isAbsolute(cwd || '') || typeof sessionId !== 'string' || !sessionId) return;
  const file = join(directory, 'ssh-session-seed-v1');
  if (!existsSync(file)) {
    if (!create) return;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try { writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const seed = readFileSync(file);
  if (seed.length !== 32) throw new Error('Invalid CoWork private session seed');
  const context = JSON.stringify(['cowork-ssh-v1', cwd, sessionId]);
  const secret = createHmac('sha256', seed).update(context).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secret]), format: 'der', type: 'pkcs8' });
  const key = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const id = sshBoardBinding('desktop:ssh:' + key);
  return { privateKey, key, id };
}

function requestTicket(binding, cwd, tool, input, extra) {
  const payload = { v: 1, cwd, exp: Date.now() + 90000, nonce: randomBytes(16).toString('hex'), tool, input };
  if (extra && typeof extra.serviceId === 'string' && extra.serviceId) {
    payload.serviceId = extra.serviceId;
  }
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length > 100000) throw new Error('CoWork request too large');
  return { v: 1, key: binding.key, message: bytes.toString('base64url'), signature: sign(null, bytes, binding.privateKey).toString('base64url') };
}

function verifyTicket(rawLine, now = Date.now()) {
  let ticket;
  try { ticket = JSON.parse(rawLine); }
  catch { return { ok: false, code: 'invalid_json', error: 'Invalid JSON ticket' }; }
  if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket) || ticket.v !== 1 || typeof ticket.key !== 'string') {
    return { ok: false, code: 'invalid_envelope', error: 'Invalid ticket envelope', ticket };
  }
  try {
    const rawKey = decodeBase64url(ticket.key, 32);
    const key = createPublicKey({ key: Buffer.concat([ed25519SpkiPrefix, rawKey]), type: 'spki', format: 'der' });
    const message = decodeBase64url(ticket.message);
    if (!verify(null, message, key, decodeBase64url(ticket.signature, 64))) {
      return { ok: false, code: 'invalid_signature', error: 'Invalid ticket signature', ticket };
    }
    const body = JSON.parse(utf8.decode(message));
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(body.nonce)) {
      return { ok: false, code: 'invalid_nonce', error: 'Invalid ticket nonce', ticket };
    }
    if (typeof body.exp !== 'number' || !Number.isSafeInteger(body.exp) || body.exp <= now || body.exp > now + ticketLifetime) {
      return { ok: false, code: 'expired', error: 'Ticket expired or outside the 120-second window', ticket, body };
    }
    return { ok: true, ticket, body };
  } catch (error) {
    return { ok: false, code: 'invalid_encoding', error: error instanceof Error ? error.message : String(error), ticket };
  }
}

function loadBoundState(directory) {
  if (!directory) return {};
  try {
    const raw = JSON.parse(readFileSync(join(directory, boundStateFile), 'utf8'));
    if (raw && typeof raw === 'object' && raw.bindings && typeof raw.bindings === 'object' && !Array.isArray(raw.bindings)) {
      return { ...raw.bindings };
    }
  } catch { /* Missing or corrupt state resets cleanly. */ }
  return {};
}

function saveBoundState(directory, bindings) {
  if (!directory) return;
  const entries = Object.entries(bindings)
    .filter(([, value]) => value && value.bound === true && Number.isFinite(value.markedAt))
    .sort((a, b) => (b[1].confirmedAt || b[1].markedAt) - (a[1].confirmedAt || a[1].markedAt))
    .slice(0, maxBoundEntries);
  const payload = JSON.stringify({ schema: 1, bindings: Object.fromEntries(entries) }) + '\n';
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, boundStateFile);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, payload, { mode: 0o600 });
  renameSync(temp, target);
}

function isSshSessionBound(directory, cwd, sessionId) {
  const key = sessionKey(directory, cwd, sessionId, false);
  if (!key) return false;
  const bindings = loadBoundState(directory);
  return bindings[key.id]?.bound === true;
}

function setSshSessionBound(directory, keyId, bound, now = Date.now()) {
  if (!directory || typeof keyId !== 'string' || !keyId) return;
  const bindings = loadBoundState(directory);
  if (bound) {
    const prev = bindings[keyId];
    bindings[keyId] = {
      bound: true,
      markedAt: Number.isFinite(prev?.markedAt) ? prev.markedAt : now,
      ...(Number.isFinite(prev?.confirmedAt) ? { confirmedAt: prev.confirmedAt } : {}),
    };
  } else {
    if (!(keyId in bindings)) return;
    delete bindings[keyId];
  }
  try { saveBoundState(directory, bindings); } catch { /* Best-effort local hint. */ }
}

function syncSshBoardBindings(directory, remoteCwd, sessionIds, snapshot, now = Date.now()) {
  if (!directory || !remoteCwd || !Array.isArray(sessionIds) || !sessionIds.length) return;
  if (!snapshot || snapshot.status !== 'ready' || snapshot.interactive !== true || !Array.isArray(snapshot.sides)) return;
  const bindings = loadBoundState(directory);
  const generatedMs = typeof snapshot.generatedAt === 'string' ? Date.parse(snapshot.generatedAt) : NaN;
  let dirty = false;
  for (const sessionId of sessionIds) {
    const key = sessionKey(directory, remoteCwd, sessionId, false);
    if (!key) continue;
    const found = snapshot.sides.find(side => side && side.clientKind === 'desktop' && !side.archived && side.sshBinding === key.id);
    const prev = bindings[key.id];
    if (found) {
      if (!prev || prev.bound !== true || !Number.isFinite(prev.confirmedAt) || now - prev.confirmedAt > 60_000) {
        bindings[key.id] = {
          bound: true,
          markedAt: Number.isFinite(prev?.markedAt) ? prev.markedAt : now,
          confirmedAt: now,
        };
        dirty = true;
      }
    } else if (prev?.bound === true && !snapshot.truncated) {
      const staleEnough = now - prev.markedAt > 60_000;
      const snapshotNewerThanMark = !Number.isFinite(generatedMs) || generatedMs > prev.markedAt + 15_000;
      if (staleEnough && snapshotNewerThanMark) {
        delete bindings[key.id];
        dirty = true;
      }
    }
  }
  if (dirty) {
    try { saveBoundState(directory, bindings); } catch { /* Best-effort local hint. */ }
  }
}

function sendLoopbackLine(port, line, timeoutMs) {
  return new Promise((resolveCall, rejectCall) => {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      rejectCall(Object.assign(new Error('Invalid loopback RPC port'), { transportError: true }));
      return;
    }
    const socket = connect({ host: '127.0.0.1', port });
    let data = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) rejectCall(err);
      else resolveCall(value);
    };
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('CoWork loopback RPC timed out'), { transportError: true }));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('connect', () => {
      socket.write(line + '\n');
    });
    socket.once('error', err => {
      finish(Object.assign(err, { transportError: true }));
    });
    socket.once('close', () => {
      if (!settled) finish(Object.assign(new Error('CoWork loopback RPC closed without response'), { transportError: true }));
    });
    socket.setEncoding('utf8').on('data', chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > maxRpcBytes) {
        finish(Object.assign(new Error('CoWork loopback RPC response exceeds 1 MiB'), { transportError: true }));
        return;
      }
      const newline = data.indexOf('\n');
      if (newline < 0) return;
      try {
        finish(null, JSON.parse(data.slice(0, newline)));
      } catch (err) {
        finish(Object.assign(err instanceof Error ? err : new Error(String(err)), { transportError: true }));
      }
    });
  });
}

async function pingRemoteRpc(rpc, timeoutMs = 400) {
  if (!rpc || !Number.isSafeInteger(rpc.port) || typeof rpc.id !== 'string' || !/^[a-f0-9]{32}$/.test(rpc.id)) {
    return false;
  }
  try {
    const reply = await sendLoopbackLine(rpc.port, JSON.stringify({ ping: rpc.id }), timeoutMs);
    return Boolean(reply && reply.ok === true && reply.pong === rpc.id);
  } catch {
    return false;
  }
}

async function callRemoteRpc(rpc, ticket, timeoutMs = 25_000) {
  if (!rpc || !Number.isSafeInteger(rpc.port) || typeof rpc.id !== 'string' || !/^[a-f0-9]{32}$/.test(rpc.id)) {
    return { ok: false, error: 'Missing loopback RPC endpoint', transportError: true };
  }
  try {
    const reply = await sendLoopbackLine(rpc.port, JSON.stringify(ticket), timeoutMs);
    if (reply && reply.ok === true) return { ok: true, result: reply.result };
    if (reply && reply.ok === false && typeof reply.error === 'string') {
      const transportError = reply.error === 'Ticket serviceId does not match this Desktop SSH service';
      return { ok: false, error: reply.error, transportError };
    }
    return { ok: false, error: 'Invalid CoWork RPC reply', transportError: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      transportError: true,
    };
  }
}

function remoteCommand(ticket) {
  // All variable values are base64url fields produced by requestTicket.
  return `"$HOME/.local/bin/pi-cowork-ssh" '${JSON.stringify(ticket)}'`;
}

module.exports = {
  sessionKey,
  requestTicket,
  remoteCommand,
  sshBoardBinding,
  verifyTicket,
  isSshSessionBound,
  setSshSessionBound,
  syncSshBoardBindings,
  pingRemoteRpc,
  callRemoteRpc,
};

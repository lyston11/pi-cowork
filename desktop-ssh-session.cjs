"use strict";

const { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, posix } = require('node:path');

function sshBoardBinding(sessionId) {
  return 'pi_' + createHash('sha256').update(sessionId).digest('hex').slice(0, 24);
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

function requestTicket(binding, cwd, tool, input) {
  const bytes = Buffer.from(JSON.stringify({ v: 1, cwd, exp: Date.now() + 90000, nonce: randomBytes(16).toString('hex'), tool, input }));
  if (bytes.length > 100000) throw new Error('CoWork request too large');
  return { v: 1, key: binding.key, message: bytes.toString('base64url'), signature: sign(null, bytes, binding.privateKey).toString('base64url') };
}

function remoteCommand(ticket) {
  // All variable values are base64url fields produced by requestTicket.
  return `"$HOME/.local/bin/pi-cowork-ssh" '${JSON.stringify(ticket)}'`;
}

module.exports = { sessionKey, requestTicket, remoteCommand, sshBoardBinding };

#!/usr/bin/env node
'use strict';
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const { connect } = require('node:net');
const { isAbsolute, join, resolve } = require('node:path');

const maxBytes = 1024 * 1024;

function resolveSocketPath(line) {
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  const localSocket = join(gitDir, 'pi-cowork-desktop.sock');
  // A ticket for this worktree needs its own service, not the common-dir
  // service (which would consume the nonce before rejecting the other cwd).
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
  let requestedRoot;
  try { requestedRoot = JSON.parse(Buffer.from(JSON.parse(line).message, 'base64url').toString('utf8')).cwd; } catch {}
  if (requestedRoot === root) return localSocket;
  const commonDir = resolve(process.cwd(), execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trimEnd());
  const commonSocket = join(commonDir, 'pi-cowork-desktop.sock');
  if (commonDir !== gitDir && existsSync(commonSocket)) return commonSocket;
  return localSocket;
}

function readStdin() {
  return new Promise((resolveStdin, reject) => {
    const chunks = [];
    let bytes = 0;
    process.stdin.on('error', reject);
    process.stdin.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes + 2) {
        process.stdin.destroy();
        reject(new Error('Expected a signed CoWork SSH request within 1 MiB'));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')));
  });
}

async function readTicketArg(argv) {
  const first = argv[2];
  if (first === '--file') {
    const file = argv[3];
    if (!file) throw new Error('Expected a ticket file path after --file');
    return readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  }
  if (first === '-' || (first === undefined && !process.stdin.isTTY)) {
    return readStdin();
  }
  return first;
}

function submitToSocket(line, socketPath) {
  return new Promise((resolveSubmit, reject) => {
    const socket = connect(socketPath);
    let data = '';
    let sent = false;
    const timer = setTimeout(() => socket.destroy(new Error('CoWork timed out. Refresh the board and verify the result before retrying.')), 65000);
    socket.once('connect', () => { sent = true; socket.write(line + '\n'); });
    socket.once('error', error => { error.beforeSend = !sent; reject(error); });
    socket.once('close', () => { clearTimeout(timer); reject(new Error('Incomplete CoWork response')); });
    socket.setEncoding('utf8').on('data', chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > maxBytes) return socket.destroy(new Error('CoWork response too large'));
      const index = data.indexOf('\n');
      if (index < 0) return;
      try { resolveSubmit(JSON.parse(data.slice(0, index))); } catch (error) { reject(error); }
      socket.destroy();
    });
  });
}

async function submit(line) {
  if (!line || line.includes('\n') || Buffer.byteLength(line) > maxBytes) throw new Error('Expected a signed CoWork SSH request');
  let socketPath, enabled = false;
  try {
    socketPath = resolveSocketPath(line);
    enabled = execFileSync('git', ['config', '--local', '--bool', '--get', 'pi-cowork.enabled'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() === 'true';
  } catch { /* Bootstrap reports the precise project error or handles an explicit bind. */ }
  if (socketPath && enabled) {
    try { return await submitToSocket(line, socketPath); }
    catch (error) {
      // Never replay a request that reached the service or failed for another reason.
      if (!error.beforeSend || !['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    }
  }
  let source = __dirname;
  if (!existsSync(join(source, 'desktop-ssh-bootstrap.cjs'))) {
    try { source = JSON.parse(readFileSync(`${__filename}.runtime.json`, 'utf8')).source; }
    catch { throw new Error('CoWork 自动连接运行时尚未安装，请更新 CoWork 插件；无需远程打开项目。'); }
    if (typeof source !== 'string' || !isAbsolute(source)) throw new Error('Invalid CoWork runtime installation');
  }
  const { ensurePublisher } = require(join(source, 'desktop-ssh-bootstrap.cjs'));
  const started = await ensurePublisher(line);
  return submitToSocket(line, started.socketPath);
}

Promise.resolve().then(() => readTicketArg(process.argv)).then(submit).then(reply => {
  console.log(JSON.stringify(reply));
  if (reply.ok !== true) process.exitCode = 1;
}).catch(error => { console.error(error.message); process.exitCode = 1; });

#!/usr/bin/env node
'use strict';
const { execFileSync } = require('node:child_process');
const { connect } = require('node:net');
const { join } = require('node:path');

function submit(line) {
  if (!line || line.includes('\n') || Buffer.byteLength(line) > 1024 * 1024) throw new Error('Expected a signed CoWork SSH request');
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trimEnd();
  return new Promise((resolve, reject) => {
    const socket = connect(join(gitDir, 'pi-cowork-desktop.sock'));
    let data = '';
    const timer = setTimeout(() => socket.destroy(new Error('CoWork timed out. Refresh the board and verify the result before retrying.')), 65000);
    socket.once('connect', () => socket.write(line + '\n'));
    socket.once('error', reject);
    socket.once('close', () => { clearTimeout(timer); reject(new Error('Incomplete CoWork response')); });
    socket.setEncoding('utf8').on('data', chunk => {
      data += chunk;
      if (Buffer.byteLength(data) > 1024 * 1024) return socket.destroy(new Error('CoWork response too large'));
      const index = data.indexOf('\n');
      if (index < 0) return;
      try { resolve(JSON.parse(data.slice(0, index))); } catch (error) { reject(error); }
      socket.destroy();
    });
  });
}

Promise.resolve().then(() => submit(process.argv[2])).then(reply => {
  console.log(JSON.stringify(reply));
  if (reply.ok !== true) process.exitCode = 1;
}).catch(error => { console.error(error.message); process.exitCode = 1; });

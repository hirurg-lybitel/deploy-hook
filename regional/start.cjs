'use strict';
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

async function removeStaleSocket(socket) {
  if (!fs.existsSync(socket)) return;
  if (!fs.lstatSync(socket).isSocket()) throw Error('Private endpoint is not a socket');
  const connected = await new Promise((resolve, reject) => {
    const probe = net.connect(socket);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error', e => e.code === 'ECONNREFUSED' ? resolve(false) : reject(e));
  });
  if (connected) throw Error('Private endpoint already in use');
  fs.unlinkSync(socket);
}

async function start(profilePath) {
  if (!path.isAbsolute(profilePath)) throw Error('Expected an absolute deploy-hook profile path');
  const profile = require(profilePath);
  let version;
  let handlers;
  let releaseCurrent = () => {};
  function current() {
    const directory = fs.realpathSync(profile.current);
    if (version !== directory) {
      const releaseNext = profile.hold?.(directory) ?? (() => {});
      try {
        const {receiverPath, config} = profile.load(directory);
        handlers = require(receiverPath).createHandlers(config);
      } catch (error) {
        releaseNext();
        throw error;
      }
      releaseCurrent();
      releaseCurrent = releaseNext;
      version = directory;
    }
    return handlers;
  }
  current();
  function listener(field) {
    return http.createServer((req, res) => {
      try {
        const handler = current()[field];
        const done = profile.hold?.(version);
        if (done) res.once('close', done);
        handler(req, res);
      }
      catch { res.writeHead(503); res.end(); }
    });
  }
  if (profile.socket) {
    await removeStaleSocket(profile.socket);
    const srv = listener('privateApp');
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(profile.socket, () => {
        fs.chmodSync(profile.socket, profile.socketMode ?? 0o600);
        resolve();
      });
    });
  }
  const srv = listener('publicApp');
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(profile.port, profile.bind, resolve);
  });
  console.info('Deploy-hook ready', srv.address().port);
}
module.exports = {start};

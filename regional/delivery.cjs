'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');

// The receiver is supervised as one process per host. Hot-loaded packages share its worker.
const key = Symbol.for('naytron.regionalDeliveryWorkers');
const workers = globalThis[key] ??= new Map();

function deliveryWorker(directory, release, isCurrentMaster) {
  const running = workers.get(directory);
  if (running) {
    running.configure(release, isCurrentMaster);
    return running;
  }
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = path.join(directory, 'release.json');
  let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  let working = false;
  function save(next) {
    const tmp = file + '.' + randomUUID();
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(next));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      if (process.platform !== 'win32') {
        const parent = fs.openSync(directory, 'r');
        try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      }
      state = next;
    } finally { fs.rmSync(tmp, {force: true}); }
  }
  async function drain() {
    if (working) return;
    working = true;
    try {
      while (state.active || state.pending) {
        if (!state.active) save({...state, active: state.pending, pending: null});
        const job = state.active;
        try {
          await release(job.sha, Buffer.from(job.raw, 'base64'), job.headers);
        } catch (error) {
          console.error('Regional push failed', job.sha, error.message);
          save({...state, active: null, failed: job.sha});
          continue;
        }
        save({...state, active: null, completed: job.sha, failed: null});
        console.info('Regional push forwarded', job.sha);
      }
    } catch (error) {
      console.error('Cannot record regional delivery outcome', error.message);
    } finally { working = false; }
  }
  let admission = Promise.resolve();
  const worker = {
    configure(next, check) { release = next; isCurrentMaster = check; },
    accept(sha, raw, headers) {
      const accepted = admission.then(() => admit(sha, raw, headers));
      admission = accepted.catch(() => {});
      return accepted;
    },
  };
  async function admit(sha, raw, headers) {
      if (state.pending && state.pending.sha !== sha) {
        if (!await isCurrentMaster(sha)) return {received: true, superseded: true};
      }
      if (![state.active?.sha, state.pending?.sha, state.completed].includes(sha)) {
        save({...state, pending: {sha, raw: raw.toString('base64'), headers}});
      }
      setImmediate(drain);
      return {received: true};
  }
  workers.set(directory, worker);
  setImmediate(drain);
  return worker;
}
module.exports = {deliveryWorker};

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');

// The receiver is supervised as one process per host. Hot-loaded packages share its worker.
const key = Symbol.for('naytron.regionalDeliveryWorkers');
const workers = globalThis[key] ??= new Map();

function deliveryWorker(directory, release, isCurrentMaster, recordDelivery, policy = {}) {
  const running = workers.get(directory);
  if (running) {
    running.configure(release, isCurrentMaster, recordDelivery, policy);
    return running;
  }
  fs.mkdirSync(directory, {recursive: true, mode: 0o700});
  const file = path.join(directory, 'release.json');
  let state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  let working = false;
  const now = () => (policy.now ?? Date.now)();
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
  async function record({sha, receivedAt}, outcome, startedAt, stage = 'delivery') {
    try { await recordDelivery?.({sha, receivedAt, outcome, startedAt, stage}); }
    catch { console.error('Cannot record regional delivery timing', sha); }
  }
  // Wait outside admission and the host lock. A replacement keeps the first deadline.
  async function waitForTurn() {
    const sleep = policy.sleep ?? delay;
    const remaining = (state.pending.notBefore ?? 0) - now();
    if (remaining > 0) await sleep(remaining);
    while (state.completed && policy.rolloutActive && state.priorityUntil > now()) {
      try {
        if (!await policy.rolloutActive(state.completed, state.priorityUntil - now())) return;
      } catch {
        console.warn('Regional client status unavailable, proceeding with build', state.completed);
        return;
      }
      const left = state.priorityUntil - now();
      if (left > 0) await sleep(Math.min(3000, left));
    }
  }
  async function drain() {
    if (working) return;
    working = true;
    try {
      while (state.active || state.pending) {
        if (!state.active) {
          if (state.pending.notBefore || state.priorityUntil) await waitForTurn();
          save({...state, active: state.pending, pending: null, priorityUntil: undefined});
        }
        const job = state.active;
        const startedAt = now();
        let outcome = 'completed';
        try {
          await release(job.sha, Buffer.from(job.raw, 'base64'), job.headers, job.receivedAt, startedAt);
        } catch (error) {
          outcome = error.code === 'superseded' ? 'superseded' : 'failed';
          if (outcome === 'failed') console.error('Regional push failed', job.sha, error.message);
        }
        const next = {...state, active: null, [outcome]: job.sha};
        if (outcome === 'completed' && policy.clientPriorityMs > 0) {
          next.priorityUntil = now() + policy.clientPriorityMs;
        }
        if (outcome === 'completed' && state.failed === job.sha) next.failed = null;
        save(next);
        if (outcome !== 'failed') console.info('Regional push', outcome, job.sha);
        await record(job, outcome, startedAt);
      }
    } catch (error) {
      console.error('Cannot record regional delivery outcome', error.message);
    } finally { working = false; }
  }
  let admission = Promise.resolve();
  const worker = {
    configure(next, check, report, options = {}) {
      release = next; isCurrentMaster = check; recordDelivery = report; policy = options;
    },
    accept(sha, raw, headers) {
      const receivedAt = now();
      const accepted = admission.then(() => admit(sha, raw, headers, receivedAt));
      admission = accepted.catch(() => {});
      return accepted;
    },
  };
  async function admit(sha, raw, headers, receivedAt) {
    if (state.pending && state.pending.sha !== sha && !await isCurrentMaster(sha)) {
      save({...state, superseded: sha});
      await record({sha, receivedAt}, 'superseded', now(), 'queue');
      return {received: true, superseded: true};
    }
    if (![state.active?.sha, state.pending?.sha, state.completed].includes(sha)) {
      const displaced = state.pending;
      const notBefore = displaced?.notBefore ?? (policy.coalesceMs > 0
        ? (displaced?.receivedAt ?? receivedAt) + policy.coalesceMs : undefined);
      save({...state, ...(displaced && {superseded: displaced.sha}),
        pending: {sha, raw: raw.toString('base64'), headers, receivedAt, notBefore}});
      if (displaced) await record(displaced, 'superseded', now(), 'queue');
    }
    setImmediate(drain);
    return {received: true};
  }
  workers.set(directory, worker);
  setImmediate(drain);
  return worker;
}
module.exports = {deliveryWorker};

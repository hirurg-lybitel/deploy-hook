'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate: tick} = require('node:timers/promises');
const {deliveryWorker} = require('./delivery.cjs');

test('a burst shares the first deadline and replacements during client priority stay pending', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-priority-'));
  try {
    let now = 1000;
    const calls = [], probes = [], waits = [];
    const [a,b,c,d,e,f,g] = 'abcdef1'.split('').map(v => v.repeat(40));
    const worker = deliveryWorker(dir, async (sha, _raw, _headers, receivedAt, startedAt) => {
      calls.push([sha, receivedAt, startedAt]);
      if (sha === e) {
        await send(f);
        now += 60_000;
      }
    }, async () => true, undefined, {
      coalesceMs: 30_000, clientPriorityMs: 180_000, now: () => now,
      sleep: async ms => {
        waits.push(ms);
        if (waits.length === 1) {
          now += 20_000;
          for (const sha of [b,c,d,e]) await send(sha);
          now += ms - 20_000;
        } else now += ms;
      },
      rolloutActive: async (sha, remaining) => {
        probes.push([sha, remaining]);
        if (probes.length === 1) { await send(g); return true; }
        return false;
      },
    });
    const send = sha => worker.accept(sha, Buffer.from(sha), {});
    await send(a);
    await tick();
    assert.deepEqual(waits, [30_000, 3000]);
    assert.deepEqual(probes, [[e, 180_000], [e, 177_000]]);
    assert.deepEqual(calls, [[e, 21_000, 31_000], [g, 91_000, 94_000]]);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'release.json')));
    assert.equal(state.completed, g);
    assert.equal(state.priorityUntil, 274_000);
    assert.equal(state.superseded, f);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('restart honors the remaining windows, caps a stuck rollout and tolerates an unavailable central', async () => {
  for (const available of [true, false]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-window-'));
    try {
      const completed = 'a'.repeat(40), sha = 'b'.repeat(40);
      fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({
        completed, priorityUntil: 37_000, pending: {sha, raw: '', headers: {}, receivedAt: 2000, notBefore: 32_000},
      }));
      let now = 28_000;
      const calls = [], waits = [];
      deliveryWorker(dir, async rev => calls.push([rev, now]), async () => true, undefined, {
        now: () => now, sleep: async ms => { waits.push(ms); now += ms; },
        rolloutActive: async () => {
          if (!available) throw Error('offline');
          return true;
        },
      });
      await tick();
      assert.deepEqual(waits, available ? [4000, 3000, 2000] : [4000]);
      assert.deepEqual(calls, [[sha, available ? 37_000 : 32_000]]);
    } finally { fs.rmSync(dir, {recursive: true, force: true}); }
  }
});

test('a failed or replaced build does not delay a pending SHA that already waited', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-overlap-'));
  try {
    const active = {sha: 'a'.repeat(40), raw: '', headers: {}, receivedAt: 1000, notBefore: 31_000};
    const pending = {...active, sha: 'b'.repeat(40)};
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({active, pending}));
    let now = 5000;
    const events = [];
    deliveryWorker(dir, async sha => {
      events.push([sha, now]);
      if (sha === active.sha) {
        now += 60_000;
        throw Object.assign(Error('replaced'), {code: 'superseded'});
      }
    }, async () => true, undefined, {
      now: () => now, sleep: async ms => events.push(['sleep', ms]),
      coalesceMs: 30_000, clientPriorityMs: 180_000, rolloutActive: async () => { events.push('probe'); return false; },
    });
    await tick();
    assert.deepEqual(events, [[active.sha, 5000], [pending.sha, 65_000]]);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('a burst builds first and last, preserving the previous result on supersession', {timeout: 5000}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-burst-'));
  try {
    const file = path.join(dir, 'release.json');
    const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    const [a,b,c,d,e,old,failed] = 'abcdef0'.split('').map(v => v.repeat(40));
    fs.writeFileSync(file, JSON.stringify({completed: old, failed}));
    let releaseFirst;
    const pause = new Promise(resolve => { releaseFirst = resolve; });
    const calls = [];
    const events = [];
    const worker = deliveryWorker(dir, async (sha, body, headers, receivedAt) => {
      calls.push(sha);
      assert.equal(body.toString(), sha);
      assert.equal(headers.id, sha);
      assert.ok(Number.isSafeInteger(receivedAt) && receivedAt <= Date.now());
      if (sha === a) {
        await pause;
        throw Object.assign(Error('replaced'), {code: 'superseded'});
      }
      assert.equal(read().completed, old);
      assert.equal(read().failed, failed);
      assert.equal(read().superseded, a);
    }, async () => true, event => events.push([event.sha, event.outcome, event.stage]));
    const send = sha => worker.accept(sha, Buffer.from(sha), {id: sha});
    await send(a);
    await tick();
    await Promise.all([b,c,d,e].map(send));
    assert.equal(read().pending.sha, e);
    assert.equal(read().superseded, d);
    releaseFirst();
    await tick();
    assert.deepEqual(calls, [a,e]);
    assert.deepEqual(events, [
      [b, 'superseded', 'queue'], [c, 'superseded', 'queue'], [d, 'superseded', 'queue'],
      [a, 'superseded', 'delivery'], [e, 'completed', 'delivery'],
    ]);
    assert.equal(read().completed, e);
    assert.equal(read().failed, failed);
    assert.equal(read().active, null);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('restores active and pending after restart and records a real failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-resume-'));
  try {
    const file = path.join(dir, 'release.json');
    const job = c => ({sha: c.repeat(40), raw: '', headers: {}});
    const active = job('a'), pending = {...job('b'), receivedAt: 12345};
    fs.writeFileSync(file, JSON.stringify({active, pending}));
    const calls = [];
    deliveryWorker(dir, async (sha, raw, headers, at) => {
      calls.push([sha, at]);
      if (sha === active.sha) throw Object.assign(Error('transport'), {code: 3});
    }, async () => true);
    await tick();
    const state = JSON.parse(fs.readFileSync(file));
    assert.deepEqual(calls, [[active.sha, undefined], [pending.sha, 12345]]);
    assert.equal(state.failed, active.sha);
    assert.equal(state.completed, pending.sha);
    assert.equal(state.superseded, undefined);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('restores admitted bytes and coalesces duplicate or superseded releases', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-recovery-'));
  try {
    const a = 'a'.repeat(40), b = 'b'.repeat(40);
    const bytes = Buffer.from('{"original": true}\n');
    const headers = {'X-GitHub-Delivery': 'fixture'};
    const file = path.join(dir, 'release.json');
    fs.writeFileSync(file, JSON.stringify({active: {sha:a, raw:bytes.toString('base64'), headers}}));
    let resume;
    const pause = new Promise(resolve => { resume = resolve; });
    const calls = [];
    const worker = deliveryWorker(dir, async (sha, body, originalHeaders) => {
      assert.deepEqual(body, bytes);
      assert.deepEqual(originalHeaders, headers);
      calls.push(sha);
      if (sha === a) await pause;
    }, async sha => sha === b);
    await tick();
    await worker.accept(a, bytes, headers);
    await worker.accept(b, bytes, headers);
    assert.deepEqual(await worker.accept('c'.repeat(40), bytes, headers), {received:true, superseded:true});
    assert.equal(JSON.parse(fs.readFileSync(file)).pending.sha, b);
    resume();
    await tick();
    await worker.accept(b, bytes, headers);
    await tick();
    assert.deepEqual(calls, [a,b]);
    assert.equal(JSON.parse(fs.readFileSync(file)).completed, b);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
});

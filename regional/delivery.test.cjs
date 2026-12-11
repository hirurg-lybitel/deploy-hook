'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {setImmediate: tick} = require('node:timers/promises');
const {deliveryWorker} = require('./delivery.cjs');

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

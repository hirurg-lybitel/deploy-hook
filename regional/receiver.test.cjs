'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHmac} = require('node:crypto');
const {once} = require('node:events');
const http = require('node:http');
const {createHandlers} = require('./receiver.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function serve(servers, handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return 'http://127.0.0.1:' + server.address().port;
}

function post(base, route, body, key, headers = {}) {
  return fetch(base + route, {method: 'POST', headers: {
    'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', key).update(body).digest('hex'),
    ...headers,
  }, body});
}

test('a queued build checks only the last promoted SHA with a signed read-only request', {timeout: 8000}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-priority-'));
  const servers = [];
  try {
    const calls = [];
    const centralOrigin = await serve(servers, async (req, res) => {
      if (req.url === '/api/health') return res.end('ok');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push({body: Buffer.concat(chunks).toString(), headers: req.headers});
      res.end('{"active":false}');
    });
    const keys = {push: 'test-push', client: 'test-client'};
    const sha = 'a'.repeat(40), after = 'b'.repeat(40);
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({completed: sha, priorityUntil: Date.now() + 180_000}));
    let done;
    const recorded = new Promise(resolve => { done = resolve; });
    const {publicApp} = createHandlers({
      deliveryDirectory: dir, centralOrigin, keys, workspace: {branches: ['master']},
      deployCentral: async rev => { calls.push(rev); }, recordDelivery: done, clientPriorityMs: 180_000,
    });
    const url = await serve(servers, publicApp);
    const body = JSON.stringify({ref: 'refs/heads/master', after});
    const response = await post(url, '/webhook?type=naytron', body, keys.push, {'X-GitHub-Event': 'push'});
    assert.equal(response.status, 202);
    assert.equal((await recorded).outcome, 'completed');
    assert.equal(calls.length, 3);
    assert.deepEqual(JSON.parse(calls[0].body), {rolloutStatus: sha, ref: 'refs/heads/master'});
    assert.equal(calls[0].headers['x-github-event'], 'naytron-rollout-status');
    assert.equal(calls[0].headers['x-hub-signature-256'],
      'sha256=' + createHmac('sha256', keys.push).update(calls[0].body).digest('hex'));
    assert.equal(calls[1], after);
    assert.equal(calls[2].body, body);
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('signed regional timing survives callback retries without modifying the push', {timeout: 10000}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-time-'));
  const servers = [];
  try {
    const callbacks = [];
    const centralOrigin = await serve(servers, async (req, res) => {
      if (req.url === '/api/health') return res.end('ok');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      callbacks.push({headers: req.headers, body: Buffer.concat(chunks).toString()});
      res.writeHead(callbacks.length === 1 ? 503 : 200).end('{}');
    });
    const keys = {push: 'test-push', client: 'test-client'};
    const sha = 'a'.repeat(40);
    const body = JSON.stringify({ref: 'refs/heads/master', after: sha}, null, 2);
    let done;
    const recorded = new Promise(resolve => { done = resolve; });
    const {publicApp} = createHandlers({
      deliveryDirectory: dir, centralOrigin, keys, workspace: {branches: ['master']},
      deployCentral: async () => ({prepareMs: 0, buildMs: 10, exportMs: -1, imageBytes: 123,
        readyMs: 15, promotionMs: 5, debug: 'private', queueMs: 9999}),
      recordDelivery: done,
    });
    const url = await serve(servers, publicApp);
    const response = await post(url, '/webhook?type=naytron', body, keys.push, {
      'X-GitHub-Event': 'push', 'X-Naytron-Deployment-Timing': 'spoofed',
      'X-Naytron-Deployment-Timing-Signature': 'spoofed',
    });
    assert.equal(response.status, 202);
    const event = await recorded;
    assert.equal(event.outcome, 'completed');
    assert.equal(callbacks.length, 2);
    const sign = data => 'sha256=' + createHmac('sha256', keys.push).update(data).digest('hex');
    for (const callback of callbacks) {
      assert.equal(callback.body, body);
      assert.equal(callback.headers['x-hub-signature-256'], sign(body));
      const encoded = callback.headers['x-naytron-deployment-timing'];
      assert.equal(callback.headers['x-naytron-deployment-timing-signature'],
        sign('naytron-deployment-timing-v1\n' + sha + '\n' + encoded));
      assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url')), {
        webhookReceivedAt: event.receivedAt, queueMs: event.startedAt - event.receivedAt,
        prepareMs: 0, buildMs: 10, promotionMs: 5, readyMs: 15, imageBytes: 123,
      });
    }
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('superseded deployment makes no health or workspace callback', {timeout: 5000}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receiver-skip-'));
  const servers = [];
  try {
    const calls = [];
    const centralOrigin = await serve(servers, (req, res) => { calls.push(req.url); res.end('{}'); });
    const keys = {push: 'test-push', client: 'test-client'};
    const sha = '1'.repeat(40);
    let done;
    const recorded = new Promise(resolve => { done = resolve; });
    const {publicApp} = createHandlers({
      deliveryDirectory: dir, centralOrigin, keys, workspace: {branches: ['master']},
      deployCentral: async () => { throw Object.assign(Error('new head'), {code: 'superseded'}); },
      recordDelivery: done,
    });
    const url = await serve(servers, publicApp);
    const response = await post(url, '/webhook?type=naytron', JSON.stringify({ref: 'refs/heads/master', after: sha}),
      keys.push, {'X-GitHub-Event': 'push'});
    assert.equal(response.status, 202);
    const event = await recorded;
    assert.equal(event.outcome, 'superseded');
    assert.equal(event.sha, sha);
    assert.ok(event.receivedAt <= event.startedAt);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, []);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'release.json'))).superseded, sha);
  } finally {
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

for (const privateSocket of [true, false]) {
  test(privateSocket ? 'Private socket and release' : 'Single listener with legacy dispatch', {timeout: 10000}, async () => {
    const servers = [];
    try {
      const calls = [];
      let forwarded;
      const callback = new Promise(resolve => { forwarded = resolve; });
      const centralOrigin = await serve(servers, async (req, res) => {
        if (req.url === '/api/health') return res.end('ok');
        assert.equal(req.url, '/api/deploy/webhook');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        forwarded([Buffer.concat(chunks).toString(), req.headers]);
        res.end('{}');
      });
      const keys = {client: 'test-client', cleanup: 'test-cleanup', push: 'test-push', routes: 'test-routes'};
      let openRequests = 0;
      let heldRequests = 0;
      const {publicApp, privateApp} = createHandlers({
        holdRequest() {
          heldRequests++;
          openRequests++;
          return () => { openRequests--; };
        },
        privateSocket, keys, centralOrigin, deployCentral: async sha => calls.push(sha),
        legacyTypes: ['crm'], legacyApp: privateSocket ? undefined : (req, res) => res.status(200).json({legacy: true}),
        workspace: {
          status: privateSocket ? async () => ({outcome: 'absent'}) : undefined,
          branches: privateSocket ? ['master'] : ['main', 'master'],
          deploy: async (bytes, data) => { if (data.env.domain === 'failed') throw Error(); calls.push(bytes.toString()); },
          cleanup: (req, res) => res.json({releaseAddress: true}),
          routes: privateSocket ? async msg => [200, msg] : undefined,
        },
      });
      const publicURL = await serve(servers, publicApp);
      const privateURL = await serve(servers, privateApp);
      const workspaceURL = privateSocket ? privateURL : publicURL;
      const client = '/webhook?type=client';
      const body = JSON.stringify({gitBranch: 'master', env: {domain: 'example'}});
      assert.equal((await post(privateSocket ? publicURL : privateURL, client, body, keys.client)).status, 404);
      assert.equal((await post(workspaceURL, '/webhook?type=client-status', body, keys.push)).status, 401);
      assert.equal(heldRequests, 2);
      assert.equal(openRequests, 0);
      const check = await post(workspaceURL, '/webhook?type=client-status', body, keys.client);
      assert.equal(check.status, privateSocket ? 200 : 503);
      if (privateSocket) assert.deepEqual(await check.json(), {outcome: 'absent'});
      assert.equal((await post(workspaceURL, client, body, keys.push)).status, 401);
      assert.equal((await post(workspaceURL, client, body, keys.client)).status, 202);
      assert.deepEqual(calls.splice(0), [body]);
      const alternate = body.replace('master', 'main');
      assert.equal((await post(workspaceURL, client, alternate, keys.client)).status, privateSocket ? 200 : 202);
      assert.deepEqual(calls.splice(0), privateSocket ? [] : [alternate]);
      assert.equal((await post(workspaceURL, client, body.replace('example', 'failed'), keys.client)).status, 503);
      assert.equal((await post(workspaceURL, '/webhook/client-cleanup', '{}', keys.client)).status, 401);
      assert.deepEqual(await (await post(workspaceURL, '/webhook/client-cleanup', '{}', keys.cleanup)).json(), {releaseAddress: true});
      assert.equal((await fetch(publicURL + '/api/hosts', {headers: {Authorization: 'Bearer ' + keys.routes}})).status, 404);
      if (privateSocket) {
        assert.equal((await fetch(privateURL + '/api/hosts')).status, 401);
        assert.deepEqual(await (await fetch(privateURL + '/api/hosts', {headers: {Authorization: 'Bearer ' + keys.routes}})).json(), {action: 'list'});
      } else {
        assert.deepEqual(await (await post(publicURL, '/webhook?type=crm', '{}', 'legacy')).json(), {legacy: true});
      }
      const sha = 'a'.repeat(40);
      const raw = JSON.stringify({ref: 'refs/heads/master', after: sha, message: 'изменение'}, null, 2) + '\n';
      const headers = {'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'test-delivery'};
      assert.equal((await post(publicURL, '/webhook?type=naytron', raw, keys.client, headers)).status, 401);
      assert.deepEqual(await (await post(publicURL, '/webhook?type=naytron', raw.replace('master', 'else'), keys.push, headers)).json(), {ignored: true});
      assert.equal((await post(publicURL, '/webhook?type=naytron', raw, keys.push, headers)).status, 202);
      const [bytes, originalHeaders] = await callback;
      assert.deepEqual(calls, [sha]);
      assert.equal(bytes, raw);
      assert.equal(originalHeaders['x-github-delivery'], 'test-delivery');
      assert.equal(originalHeaders['x-hub-signature-256'], 'sha256=' + createHmac('sha256', keys.push).update(raw).digest('hex'));
    } finally {
      for (const server of servers) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
  });
}

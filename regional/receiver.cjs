'use strict';

// Regional GitHub receiver based on Naytron deploy-hook 372e2e3 (see LICENSE).
const express = require('express');
const {createHmac} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {workspaceRouter, signed} = require('./workspaces.cjs');

async function retry(url, options, attempts, wait) {
  for (let n = 1; n <= attempts; n++) {
    try {
      const response = await fetch(url, {...options, signal: AbortSignal.timeout(30_000)});
      if (![502, 503, 504].includes(response.status) || n === attempts) return response;
      await response.body?.cancel();
    } catch (error) {
      if (n === attempts) throw error;
    }
    await delay(wait);
    wait = Math.min(wait * 2, 15_000);
  }
}

// Keep GitHub's signed bytes untouched. Only the local release can supply measurements.
function timingHeaders(secret, sha, receivedAt, startedAt, metrics) {
  if (!Number.isSafeInteger(receivedAt) || receivedAt <= 0 || receivedAt > startedAt) return {};
  const timing = {webhookReceivedAt: receivedAt, queueMs: startedAt - receivedAt};
  for (const key of ['prepareMs', 'buildMs', 'exportMs', 'promotionMs', 'readyMs', 'imageBytes']) {
    if (Number.isSafeInteger(metrics?.[key]) && metrics[key] >= 0) timing[key] = metrics[key];
  }
  if (metrics?.imageReused === true) timing.imageReused = true;
  const encoded = Buffer.from(JSON.stringify(timing)).toString('base64url');
  const signature = createHmac('sha256', secret)
    .update('naytron-deployment-timing-v1\n' + sha + '\n' + encoded).digest('hex');
  return {'X-Naytron-Deployment-Timing': encoded, 'X-Naytron-Deployment-Timing-Signature': 'sha256=' + signature};
}

async function release(config, sha, raw, headers, receivedAt, startedAt = Date.now()) {
  const metrics = await config.deployCentral(sha, receivedAt);
  const health = await retry(new URL('/api/health', config.centralOrigin), {method: 'GET'}, 30, 5000);
  if (!health.ok) throw new Error('Regional central health check failed');
  await health.body?.cancel();
  const callback = await retry(new URL('/api/deploy/webhook', config.centralOrigin), {
    method: 'POST', headers: {...headers, ...timingHeaders(config.keys.push, sha, receivedAt, startedAt, metrics)}, body: raw,
  }, 3, 1000);
  if (!callback.ok) throw new Error('Regional workspace update callback failed');
  await callback.body?.cancel();
}

async function rolloutActive(config, sha, remainingMs) {
  const body = JSON.stringify({rolloutStatus: sha, ref: 'refs/heads/master'});
  const signature = createHmac('sha256', config.keys.push).update(body).digest('hex');
  const response = await fetch(new URL('/api/deploy/webhook', config.centralOrigin), {
    method: 'POST', body, redirect: 'error',
    headers: {'Content-Type': 'application/json', 'X-GitHub-Event': 'naytron-rollout-status',
      'X-Hub-Signature-256': 'sha256=' + signature},
    signal: AbortSignal.timeout(Math.max(1, Math.min(3000, remainingMs))),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Regional rollout query failed');
  }
  return (await response.json()).active === true;
}

function createHandlers(config) {
  const deliveries = config.deliveryDirectory && require('./delivery.cjs').deliveryWorker(
    config.deliveryDirectory, (...args) => release(config, ...args), config.isCurrentMaster, config.recordDelivery,
    {coalesceMs: config.coalesceMs, clientPriorityMs: config.clientPriorityMs,
      rolloutActive: (sha, remainingMs) => rolloutActive(config, sha, remainingMs)},
  );
  const publicApp = express();
  const privateApp = express();
  if (config.holdRequest) {
    for (const app of [publicApp, privateApp]) {
      app.use((_req, res, next) => {
        res.once('close', config.holdRequest());
        next();
      });
    }
  }
  const workspace = workspaceRouter(config.workspace, config.keys);
  if (config.privateSocket) privateApp.use(workspace);
  else publicApp.use(workspace);

  if (config.legacyApp) {
    publicApp.use((req, res, next) => {
      if (req.method === 'POST' && req.path === '/webhook' && config.legacyTypes.includes(req.query.type)) {
        return config.legacyApp(req, res, next);
      }
      next();
    });
  }
  publicApp.post('/webhook', (req, res, next) => req.query.type === 'naytron' ? next() : res.sendStatus(404),
    express.raw({type: 'application/json', inflate: false, limit: '1mb'}), async (req, res) => {
      const signature = req.get('X-Hub-Signature-256');
      if (!signed(req.body, signature, config.keys.push)) return res.sendStatus(401);
      let payload;
      try { payload = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return res.sendStatus(400);
      if (req.get('X-GitHub-Event') !== 'push' || payload.ref !== 'refs/heads/master' || payload.deleted) return res.json({ignored: true});
      if (typeof payload.after !== 'string' || !/^(?!0{40}$)[a-f0-9]{40}$/.test(payload.after)) return res.sendStatus(400);
      const delivery = req.get('X-GitHub-Delivery');
      const headers = {'Content-Type': 'application/json', 'X-Hub-Signature-256': signature, 'X-GitHub-Event': 'push'};
      if (delivery) headers['X-GitHub-Delivery'] = delivery;
      if (deliveries) {
        try {
          return res.status(202).json(await deliveries.accept(payload.after, req.body, headers));
        } catch {
          return res.status(503).json({error: 'Cannot persist regional release'});
        }
      }
      release(config, payload.after, req.body, headers, Date.now()).then(
        () => console.info('Regional push forwarded', payload.after),
        error => console.error('Regional push failed', payload.after, error.message),
      );
      res.status(202).json({received: true});
    });
  return {publicApp, privateApp};
}

module.exports = {createHandlers};

'use strict';

const {createHmac, timingSafeEqual} = require('node:crypto');
const express = require('express');

function signed(body, signature, secret) {
  if (!secret || !Buffer.isBuffer(body) || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

function jsonBody(req) {
  if (!Buffer.isBuffer(req.body)) return null;
  try {
    const obj = JSON.parse(req.body.toString('utf8'));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

function respond(run) {
  return async (req, res) => {
    try {
      const [status, value] = await run(req);
      res.status(status).json(value);
    } catch (error) {
      if (error?.code === 'host_capacity') {
        return res.set('Retry-After', '60').status(503).json({code: 'host_capacity'});
      }
      res.status(503).json({error: 'Regional workspace operation did not complete'});
    }
  };
}

// Mount before the release receiver parses the body. Public GitHub deliveries keep
// their original signed bytes. A private-socket profile mounts this router only on that socket.
function workspaceRouter(adapter, keys) {
  const router = express.Router();
  const raw = express.raw({type: 'application/json', inflate: false, limit: '16kb'});
  router.post('/webhook', (req, res, next) => ['client', 'client-status'].includes(req.query.type) ? next() : next('route'), raw, respond(async req => {
    if (!signed(req.body, req.get('X-Hub-Signature-256'), keys.client)) return [401, {}];
    const payload = jsonBody(req);
    if (!payload) return [400, {}];
    if (!(adapter.branches || ['master']).includes(payload.gitBranch)) return [200, {ignored: true}];
    if (typeof payload.env?.domain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(payload.env.domain)) return [400, {}];
    if (payload.gitCommitSha !== undefined && (typeof payload.gitCommitSha !== 'string' || !/^(?!0{40}$)[a-f0-9]{40}$/.test(payload.gitCommitSha))) return [400, {}];
    if (req.query.type === 'client-status') {
      if (!adapter.status) return [503, {code: 'unverified'}];
      return [200, await adapter.status(payload)];
    }
    const outcome = await adapter.deploy(req.body, payload);
    return [202, {received: true, ...(outcome && typeof outcome === 'object' ? outcome : {})}];
  }));
  router.post('/webhook/client-cleanup', raw, (req, res, next) => {
    if (!keys.cleanup) return res.status(503).json({version: 1, code: 'cleanupUnavailable'});
    if (!signed(req.body, req.get('X-Hub-Signature-256'), keys.cleanup)) return res.sendStatus(401);
    return adapter.cleanup(req, res, next);
  });
  if (adapter.routes) {
    router.use('/api/hosts', (req, res, next) => {
      const expected = Buffer.from('Bearer ' + keys.routes);
      const supplied = Buffer.from(req.get('Authorization') || '');
      if (!keys.routes || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.sendStatus(401);
      next();
    });
    router.get('/api/hosts', respond(() => adapter.routes({action: 'list'})));
    router.delete('/api/hosts/:name', respond(req => adapter.routes({action: 'remove', name: req.params.name})));
    router.post('/api/hosts/:name', raw, respond(req => {
      const target = jsonBody(req);
      return target ? adapter.routes({action: 'add', name: req.params.name, target}) : [400, {}];
    }));
  }
  return router;
}

module.exports = {workspaceRouter, signed, respond};

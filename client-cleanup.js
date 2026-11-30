const { createHmac, timingSafeEqual } = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const { closeSync, fsyncSync, openSync } = require('node:fs');
const { join } = require('node:path');

const version = 1;
const lockDirectory = join(__dirname, 'worktrees');
const roles = ['ui', 'db', 'setup'];
const domainPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const idPattern = /^[a-f0-9]{64}$/;
const portIsValid = port => Number.isInteger(port) && port > 0 && port <= 65535;

function fail(code, resource) {
  throw Object.assign(new Error(code), { code, resource });
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 35_000, maxBuffer: 16 * 1024 * 1024 });
}

function inspect(slug) {
  const ui = 'naytron-server-' + slug;
  const names = [ui, 'mongodb.' + slug, ui + '-perms-init'];
  const services = ['server-back', 'mongodb', 'builder2-perms-init'];
  const entries = docker('ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}')
    .trim().split('\n').map(line => line.trim().split(' '));
  return roles.map((role, index) => {
    const name = names[index];
    const id = entries.find(entry => entry[1] === name)?.[0];
    if (!id) return { role, id: null, ports: [] };
    const [container] = JSON.parse(docker('container', 'inspect', id));
    const labels = container.Config.Labels ?? {};
    if (container.Name !== '/' + name || container.Id !== id ||
        labels['com.docker.compose.project'] !== 'naytron-' + slug ||
        labels['com.docker.compose.service'] !== services[index]) {
      fail('containerConflict', role);
    }
    const ports = new Set([
      ...portsOf(container.HostConfig.PortBindings), ...portsOf(container.NetworkSettings.Ports),
    ]);
    return { role, id, ports: [...ports].sort((a, b) => a - b) };
  });
}

function portsOf(bindings) {
  return [...new Set(Object.values(bindings ?? {}).flatMap(bindings => (bindings ?? [])
    .map(binding => Number(binding.HostPort)).filter(portIsValid)))].sort((a, b) => a - b);
}

function assertFreePorts(ports) {
  if (!ports.length) return;
  const ids = docker('ps', '-q', '--no-trunc').trim().split(/\s+/).filter(Boolean);
  for (let offset = 0; offset < ids.length; offset += 40) {
    const bindings = docker('container', 'inspect', '--format', '{{json .NetworkSettings.Ports}}', ...ids.slice(offset, offset + 40));
    for (const line of bindings.trim().split('\n')) {
      const conflict = portsOf(JSON.parse(line)).find(port => ports.includes(port));
      if (conflict !== undefined) fail('portConflict', conflict);
    }
  }
}

function retire(slug) {
  const path = join(lockDirectory, '.naytron-retired-' + slug);
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const dir = openSync(lockDirectory, 'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

function execute(request, host = { inspect, retire, docker, assertFreePorts }) {
  const { slug, targets, ports, action, revision } = request;
  const current = host.inspect(slug);
  if (action === 'review') return { version, slug, targets: current };
  for (const [index, target] of current.entries()) {
    if ((target.id && targets[index].id !== target.id) ||
        target.ports.some(port => !ports.includes(port))) fail('reviewChanged', target.role);
  }
  host.retire(slug);
  for (const { role, id } of current) {
    if (!id) continue;
    try {
      host.docker('stop', '--time', role === 'db' ? '25' : '10', id);
      host.docker('rm', id);
    } catch (error) {
      if (host.inspect(slug).find(target => target.role === role)?.id) fail('containerFailed', role);
    }
  }
  const remaining = host.inspect(slug).find(target => target.id);
  if (remaining) fail('reviewChanged', remaining.role);
  host.assertFreePorts(ports);
  return { version, slug, revision, completed: true, ports };
}

function validRequest(request) {
  return request?.version === version &&
    typeof request.slug === 'string' && domainPattern.test(request.slug) &&
    Number.isSafeInteger(request.timestamp) && Math.abs(Date.now() - request.timestamp) <= 120_000 &&
    (request.action === 'review' || (request.action === 'cleanup' &&
      typeof request.revision === 'string' && idPattern.test(request.revision) &&
      Array.isArray(request.ports) && request.ports.length <= 128 &&
      request.ports.every(portIsValid) &&
      Array.isArray(request.targets) && request.targets.length === roles.length &&
      roles.every((role, i) => request.targets[i]?.role === role &&
        (request.targets[i].id === null ||
          (typeof request.targets[i].id === 'string' && idPattern.test(request.targets[i].id))))));
}

function handleClientCleanup(req, res) {
  const secret = process.env.DEPLOY_HOOK_CLEANUP_SECRET;
  if (!secret) return res.status(503).json({ version, code: 'cleanupUnavailable' });
  const signature = req.get('X-Hub-Signature-256');
  if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature) || !Buffer.isBuffer(req.body)) {
    return res.sendStatus(401);
  }
  const expected = 'sha256=' + createHmac('sha256', secret).update(req.body).digest('hex');
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return res.sendStatus(401);

  let request;
  try { request = JSON.parse(req.body.toString('utf8')); } catch { return res.sendStatus(400); }
  if (!validRequest(request)) return res.sendStatus(400);
  const worker = [process.execPath, __filename, JSON.stringify(request)];
  const program = request.action === 'review' ? worker : [
    'flock', '-F', '-w', '4', '-E', '75', join(lockDirectory, '.naytron-deploy-' + request.slug + '.lock'), ...worker
  ];
  execFile(program[0], program.slice(1), { timeout: 100_000 }, (error, stdout) => {
    if (error?.code === 75) return res.status(409).json({ version, code: 'waitingDeployment' });
    if (error) return res.status(502).json({ version, code: 'hostFailed' });
    let result;
    try { result = JSON.parse(stdout); } catch { return res.status(502).json({ version, code: 'hostFailed' }); }
    res.status(result.code ? 409 : 200).json(result);
  });
}

if (require.main === module) {
  try {
    process.stdout.write(JSON.stringify(execute(JSON.parse(process.argv[2]))));
  } catch (error) {
    const known = ['containerConflict', 'reviewChanged', 'containerFailed', 'portConflict'].includes(error.code);
    process.stdout.write(JSON.stringify({ version, code: known ? error.code : 'hostFailed', resource: error.resource }));
  }
}

module.exports = { handleClientCleanup, execute };

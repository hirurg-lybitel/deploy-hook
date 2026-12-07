// Called after workspace MongoDB startup, before creating server-back.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { randomBytes, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

function provisionerPassword(domain) {
  const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  const dir = path.join(state, 'naytron', 'hosted-mongodb', domain);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'provisioner-password');
  if (!fs.existsSync(file)) {
    // Publish a complete password once, even if a deploy is interrupted or retried.
    const temporary = path.join(dir, randomUUID());
    try {
      fs.writeFileSync(temporary, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      try {
        fs.linkSync(temporary, file);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  const password = fs.readFileSync(file, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid stored provisioner password');
  return password;
}

async function main() {
  const { DOMAIN: domain, DB_HOST: host, DB_PORT: port } = process.env;
  const envFile = process.argv[2];
  const hostname = host?.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const ipv6 = net.isIPv6(hostname || '');
  if (!domain || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(domain) ||
      !host || (!ipv6 && !/^[a-zA-Z0-9._-]+$/.test(host)) ||
      !port || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
      !envFile || !fs.lstatSync(envFile).isFile()) {
    throw new Error('Missing or invalid workspace database configuration');
  }
  const container = 'mongodb.' + domain;
  const deadline = Date.now() + 180_000;
  while (execFileSync('docker', ['inspect', '--format', '{{.State.Health.Status}}', container],
    { encoding: 'utf8', timeout: 10_000 }).trim() !== 'healthy') {
    if (Date.now() >= deadline) throw new Error('Workspace MongoDB did not become healthy');
    await sleep(2000);
  }
  const password = provisionerPassword(domain);
  const script = fs.readFileSync(path.join(__dirname, 'hosted-mongodb.mongo.js'), 'utf8');
  // Only the password for this workspace crosses stdin. Bootstrap credentials
  // are read inside MongoDB's own container.
  const replicaSet = execFileSync('docker', ['exec', '-i', container, 'mongosh',
    '--nodb', '--quiet', '--norc', '--eval', script], {
    input: password, encoding: 'utf8', timeout: 45_000, stdio: ['pipe', 'pipe', 'inherit'],
  }).trim();
  if (!/^[a-zA-Z0-9._~%-]+$/.test(replicaSet)) throw new Error('Unexpected MongoDB replica set response');

  const address = ipv6 ? '[' + hostname + ']' : host;
  const uri = 'mongodb://naytronHostedProvisioner:' + password + '@' + address + ':' + port +
    '/?authSource=admin&replicaSet=' + replicaSet;
  const original = fs.readFileSync(envFile, 'utf8');
  const kept = original.replace(/^STANDALONE_HOSTED_MONGODB_URI=[^\r\n]*(?:\r?\n|$)/gm, '');
  const separator = kept && !kept.endsWith('\n') ? '\n' : '';
  const temporary = envFile + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, kept + separator + 'STANDALONE_HOSTED_MONGODB_URI=' + uri + '\n',
      { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, envFile);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

main().catch(error => {
  console.error(error.status !== undefined ? 'Workspace MongoDB configuration command failed' : error.message);
  process.exitCode = 1;
});

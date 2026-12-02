// A hosting node runs an application that no longer lives on the bot's device.
//
// Publishing does not move. The bot asks this node for the public half of the
// application's key, registers that key with the platform exactly as it does for
// a bot-local application, and tells the node which remote port the gateway
// assigned. The gateway still terminates every request, so identity, launch,
// annotations and CSP keep working unchanged.
//
// The invariant preserved here is the one that made the key worth protecting:
// the private key never leaves the machine the connector runs on. A bot-local
// deployment satisfies it by generating the key on the bot. This one satisfies
// it by generating the key here and handing out only the public half.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appTitle, botUid, name, port } from '../src/config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const initConnector = path.join(here, '..', 'scripts', 'init-connector.mjs');
const connector = path.join(here, '..', 'src', 'connector.mjs');
const MAX_BODY = 8 * 1024;
const APP_ID = /^[a-z][a-z0-9_-]{0,47}$/;

function absolute(value, field) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${field}: expected an absolute path`);
  }
  return value;
}

// The inventory is operator-owned on purpose. A caller may claim an application
// id and say who owns it, but never which port on this machine it reaches: a
// wrong mapping tunnels the gateway to whatever else happens to listen there.
export function loadConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const gateway = raw.gateway ?? {};
  if (typeof gateway.host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(gateway.host)) {
    throw new Error('Invalid gateway.host');
  }
  const transportUrl = gateway.transportUrl === undefined || gateway.transportUrl === null || gateway.transportUrl === ''
    ? undefined
    : String(gateway.transportUrl);
  if (transportUrl && !/^wss:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9/_-]+$/.test(transportUrl)) {
    throw new Error('Invalid gateway.transportUrl');
  }
  const hostKeyFile = absolute(gateway.hostKeyFile, 'gateway.hostKeyFile');
  if (!fs.existsSync(hostKeyFile)) throw new Error(`Missing gateway host key: ${hostKeyFile}`);
  const stateDir = absolute(raw.stateDir, 'stateDir');
  const apps = new Map();
  for (const entry of Array.isArray(raw.apps) ? raw.apps : []) {
    const id = name(entry?.id);
    if (apps.has(id)) throw new Error(`Duplicate application: ${id}`);
    apps.set(id, { id, localPort: port(Number(entry?.localPort)) });
  }
  if (!apps.size) throw new Error('No applications: the node would host nothing');
  const config = { stateDir, gateway: { host: gateway.host, sshPort: port(Number(gateway.sshPort)), hostKeyFile, transportUrl }, apps };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  return config;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function createNodeAgent({ config, logger = console }) {
  const appDir = id => path.join(config.stateDir, id);
  // One connector at a time per application. The key is the supervision unit:
  // the value is the only place that knows which remote port the running
  // connector holds, so a reassignment can stop the old one before the new
  // config tries to bind the port it still occupies.
  const running = new Map();

  // The report is captured through files rather than pipes: the child runs
  // ssh-keygen through `stdio: inherit` further down, and a pipe would make this
  // step depend on a channel nothing else here needs.
  function runInitConnector(id, remotePort, binding) {
    const inventory = config.apps.get(id);
    const args = [
      initConnector, appDir(id), id, config.gateway.host, String(config.gateway.sshPort),
      String(remotePort), String(inventory.localPort), config.gateway.hostKeyFile,
    ];
    if (config.gateway.transportUrl) args.push(config.gateway.transportUrl);
    args.push('--agent', binding.agent, '--title', binding.title);
    fs.mkdirSync(appDir(id), { recursive: true, mode: 0o700 });
    const stdoutFile = path.join(appDir(id), '.init.stdout');
    const stderrFile = path.join(appDir(id), '.init.stderr');
    const out = fs.openSync(stdoutFile, 'w', 0o600);
    const err = fs.openSync(stderrFile, 'w', 0o600);
    let status;
    try {
      status = spawnSync(process.execPath, args, { stdio: ['ignore', out, err] }).status;
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    const stdout = fs.readFileSync(stdoutFile, 'utf8');
    const stderr = fs.readFileSync(stderrFile, 'utf8');
    fs.rmSync(stdoutFile, { force: true });
    fs.rmSync(stderrFile, { force: true });
    if (status !== 0) {
      const reason = stderr.trim().split('\n').slice(-4).join(' ').slice(0, 400);
      throw new Error(`init-connector failed: ${reason || `exit ${status}`}`);
    }
    const start = stdout.indexOf('{');
    const end = stdout.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error('init-connector produced no report');
    return JSON.parse(stdout.slice(start, end + 1));
  }

  function connectorStatus(id) {
    const status = readJson(path.join(appDir(id), 'status.json'));
    return {
      running: running.has(id),
      started_at: running.get(id)?.startedAt ?? null,
      state: typeof status?.state === 'string' ? status.state : 'idle',
      attempt: Number.isInteger(status?.attempt) ? status.attempt : 0,
      error: typeof status?.error === 'string' ? status.error : null,
      updated_at: typeof status?.updatedAt === 'string' ? status.updatedAt : null,
    };
  }

  function startConnector(id) {
    const configFile = path.join(appDir(id), 'connector.json');
    const stored = readJson(configFile);
    if (!stored) throw new Error('not_ready');
    const current = running.get(id);
    if (current && current.remotePort === stored.remotePort) return current;
    const child = spawn(process.execPath, [connector, configFile], { stdio: ['ignore', 'inherit', 'inherit'] });
    const entry = { child, remotePort: stored.remotePort, startedAt: new Date().toISOString() };
    running.set(id, entry);
    child.on('exit', (code, signal) => {
      running.delete(id);
      logger.log(JSON.stringify({ event: 'connector_exit', app: id, code, signal }));
    });
    child.on('error', error => {
      logger.error(JSON.stringify({ event: 'connector_spawn_failed', app: id, message: error?.message }));
    });
    logger.log(JSON.stringify({ event: 'connector_started', app: id, remotePort: stored.remotePort, pid: child.pid }));
    return entry;
  }

  // The connector needs up to four seconds to tear down its ssh child, and the
  // remote port stays bound until it does. Starting the replacement before the
  // old one exits therefore fails as a port conflict, not as a restart.
  function stopConnector(id) {
    const entry = running.get(id);
    if (!entry) return Promise.resolve();
    // The exit handler at spawn time normally removes the entry first; a child
    // that already exited leaves nothing to wait for.
    if (entry.child.exitCode !== null || entry.child.signalCode !== null) {
      running.delete(id);
      return Promise.resolve();
    }
    return new Promise(resolve => {
      const kill = setTimeout(() => entry.child.kill('SIGKILL'), 5000);
      kill.unref();
      entry.child.once('exit', () => { clearTimeout(kill); resolve(); });
      entry.child.kill('SIGTERM');
    }).then(() => { running.delete(id); });
  }

  function provision(id, agent, title) {
    const inventory = config.apps.get(id);
    if (!inventory) return { status: 404, body: { error: 'unknown_app' } };
    const bindingFile = path.join(appDir(id), 'binding.json');
    const existing = readJson(bindingFile);
    // The gateway refuses to move an application between accounts; this is the
    // same refusal one layer earlier, so a token holder cannot take over an
    // application another bot already published here.
    if (existing && String(existing.agent) !== agent) return { status: 409, body: { error: 'agent_mismatch' } };
    const claim = { id, agent, title };
    // The key is created before the claim is recorded. A node that fails here
    // would otherwise leave the application bound to an owner whose key never
    // existed, and the next attempt would be refused as a takeover.
    const report = runInitConnector(id, 'auto', claim);
    // An empty or truncated key would be published and then rejected by the
    // gateway, hours later, as a tunnel that never authenticates. Refuse it here
    // where the cause — a keypair that did not get written — is still visible.
    if (typeof report.publicKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/=]+/.test(report.publicKey.trim())) {
      throw new Error(`Invalid public key reported for ${id}`);
    }
    writeJson(bindingFile, { ...claim, updated_at: new Date().toISOString() });
    return {
      status: 200,
      body: {
        id,
        agent,
        title,
        // localPort is what the connector forwards to, so the bot has to publish
        // with it: the gateway records the mapping the tunnel actually uses.
        local_port: inventory.localPort,
        public_key: report.publicKey.trim(),
        state: path.join(appDir(id), 'id_ed25519.pub'),
      },
    };
  }

  async function ready(id, remotePort) {
    if (!config.apps.has(id)) return { status: 404, body: { error: 'unknown_app' } };
    const binding = readJson(path.join(appDir(id), 'binding.json'));
    if (!binding) return { status: 409, body: { error: 'not_provisioned' } };
    runInitConnector(id, remotePort, binding);
    // A publish that changes only the title or the body ceiling must not bounce
    // the tunnel: the connector is already bound to the right port, and every
    // reconnect is a window where the application is unreachable.
    const current = running.get(id);
    if (!current || current.remotePort !== remotePort) {
      await stopConnector(id);
      startConnector(id);
    }
    return { status: 200, body: { id, remote_port: remotePort, connector: connectorStatus(id) } };
  }

  async function remove(id) {
    if (!config.apps.has(id)) return { status: 404, body: { error: 'unknown_app' } };
    await stopConnector(id);
    // The identity stays: a re-publish of the same application must reuse the
    // key the gateway already authorized, because rotating it needs an explicit
    // registration, not an incidental delete.
    for (const file of ['connector.json', 'status.json']) {
      fs.rmSync(path.join(appDir(id), file), { force: true });
    }
    return { status: 200, body: { id, status: 'stopped' } };
  }

  function inventory() {
    return [...config.apps.values()].map(app => {
      const binding = readJson(path.join(appDir(app.id), 'binding.json'));
      return {
        id: app.id,
        local_port: app.localPort,
        agent: binding?.agent ?? null,
        title: binding?.title ?? null,
        provisioned: fs.existsSync(path.join(appDir(app.id), 'id_ed25519.pub')),
        connector: connectorStatus(app.id),
      };
    });
  }

  async function restore() {
    for (const id of config.apps.keys()) {
      if (fs.existsSync(path.join(appDir(id), 'connector.json'))) {
        try {
          startConnector(id);
        } catch (error) {
          logger.error(JSON.stringify({ event: 'restore_failed', app: id, message: error?.message }));
        }
      }
    }
  }

  // Every mutation touches key files or a supervised child, and two concurrent
  // publishes of the same application would otherwise run init-connector over
  // each other's partial state. Operations are rare; one queue is enough.
  let queue = Promise.resolve();
  function serialize(work) {
    const next = queue.then(work, work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function route(req, url) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (req.method === 'GET' && parts.length === 1 && parts[0] === 'health') {
      return { status: 200, body: { ok: true, apps: config.apps.size, running: running.size } };
    }
    if (parts[0] !== 'apps') return { status: 404, body: { error: 'not_found' } };
    const id = parts[1];
    if (id !== undefined && !APP_ID.test(id)) return { status: 400, body: { error: 'invalid_app' } };

    if (parts.length === 1) {
      if (req.method !== 'GET') return { status: 405, body: { error: 'method_not_allowed' }, allow: 'GET' };
      return { status: 200, body: { apps: inventory() } };
    }
    if (parts.length === 2) {
      if (req.method === 'POST') {
        const body = await readBody(req);
        const agent = botUid(typeof body.agent === 'number' ? String(body.agent) : body.agent);
        const title = appTitle(typeof body.title === 'string' ? body.title : id);
        return serialize(() => provision(id, agent, title));
      }
      if (req.method === 'DELETE') return serialize(() => remove(id));
      return { status: 405, body: { error: 'method_not_allowed' }, allow: 'POST, DELETE' };
    }
    if (parts.length === 3 && parts[2] === 'ready') {
      if (req.method !== 'POST') return { status: 405, body: { error: 'method_not_allowed' }, allow: 'POST' };
      const body = await readBody(req);
      const remotePort = port(Number(body.remote_port));
      return serialize(() => ready(id, remotePort));
    }
    return { status: 404, body: { error: 'not_found' } };
  }

  return { route, restore, inventory, stopAll: () => Promise.all([...running.keys()].map(stopConnector)) };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function bearer(req) {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer\s+(\S+)$/.exec(header.trim()) : null;
  return match ? match[1] : null;
}

export function createServer({ agent, token, logger = console }) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('CAG_NODE_TOKEN must be at least 32 characters');
  return http.createServer(async (req, res) => {
    const reply = (status, body, allow) => {
      const payload = JSON.stringify(body);
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': Buffer.byteLength(payload),
      };
      if (allow) headers.Allow = allow;
      res.writeHead(status, headers);
      res.end(payload);
    };
    if (!constantTimeEqual(bearer(req) || '', token)) return reply(401, { error: 'unauthorized' });
    let url;
    try {
      url = new URL(req.url, 'http://node.invalid');
    } catch {
      return reply(400, { error: 'bad_request' });
    }
    try {
      const result = await agent.route(req, url);
      return reply(result.status, result.body, result.allow);
    } catch (error) {
      // A validation message names the field, never a key or a tunnel secret.
      const message = String(error?.message || 'error');
      const request = message === 'invalid_json' || message === 'body_too_large'
        || /^Expected|^Invalid|^Missing/.test(message);
      const status = request ? 400 : 503;
      if (!request) logger.error(JSON.stringify({ event: 'node_request_failed', path: url.pathname, message }));
      return reply(status, { error: request ? 'invalid_request' : 'node_unavailable', message });
    }
  });
}

// Standalone entry point used by the systemd unit in docs/HOSTING-NODE.md.
if (process.argv[1] && process.argv[1].endsWith('node-agent.mjs')) {
  const configFile = process.env.CAG_NODE_CONFIG || '/etc/catsco-artifact-gateway/node.json';
  const bind = process.env.CAG_NODE_BIND || '127.0.0.1';
  const listenPort = Number(process.env.CAG_NODE_PORT || 22447);
  const config = loadConfig(configFile);
  const agent = createNodeAgent({ config });
  const server = createServer({ agent, token: process.env.CAG_NODE_TOKEN || '' });
  await agent.restore();
  server.listen(listenPort, bind, () => {
    console.log(JSON.stringify({ event: 'node_agent_listening', port: listenPort, bind, apps: config.apps.size }));
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, async () => {
      server.close();
      await agent.stopAll();
      process.exit(0);
    });
  }
}

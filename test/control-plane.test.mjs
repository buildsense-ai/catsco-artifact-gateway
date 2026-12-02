import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ViewerStore, pseudonym, COOKIE_NAME, VIEWER_CONTRACT } from '../src/viewer-store.mjs';
import { createControlPlane, buildAppList, matchBySuffix, safeNext, handshakeTarget, DEFAULT_HANDSHAKE_URL } from '../src/control-plane.mjs';
import { createStatusProbe, probeApplication } from '../src/status-probe.mjs';
import { renderGateway } from '../src/gateway-config.mjs';
import { remotePortAvailable } from '../src/remote-ports.mjs';
import { APP_IDENTITY_CONTRACT, APP_IDENTITY_PATH } from '../src/app-identity.mjs';

const CONTROL_TOKEN = 'test-control-token-0123456789abcdef';
const CONFIG = {
  sshPort: 22443,
  user: 'cag_ingress',
  publicHosts: ['artifact.example.cc', 'artifact.example.cn'],
  hostKey: '/etc/cag/key',
  authorizedKeys: '/etc/cag/keys',
  controlPort: 22445,
  apps: [
    { id: 'demo', remotePort: 28191, publicKey: 'ssh-ed25519 AAAATEST demo', title: '演示应用' },
    { id: 'other', remotePort: 28192, publicKey: 'ssh-ed25519 AAAATEST2 other' },
  ],
};

function tmpState() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cag-test-'));
  return path.join(dir, 'viewer-state.json');
}

async function withServer(fn, options = {}) {
  // The options are read key by key instead of being spread: the registration
  // tests hand over a helper object that also carries `file` (the gateway config
  // they assert on), and a spread would make the viewer store write its state
  // into that very file.
  const { config, configPath, transportUrl, remotePortBase, remotePortCeiling, portAvailable, readAppIdentity, handshakeUrl, handshakeUrls, platformIdentityUrl, platformCookieName, platformIdentityTimeoutMs, fetchImpl, statusProbe } = options;
  const store = new ViewerStore({ file: tmpState() });
  const server = createControlPlane({
    config: config || CONFIG,
    store,
    controlToken: CONTROL_TOKEN,
    cookieSecure: false,
    corsOrigins: ['https://app.example.cc'],
    configPath,
    transportUrl,
    remotePortBase,
    remotePortCeiling,
    portAvailable: portAvailable || (async () => true),
  // Same reason as portAvailable: the lease check must not depend on what is
  // listening on the machine running the tests. The default reports "no claim",
  // which is what an application predating the contract answers.
  readAppIdentity: readAppIdentity || (async () => ({ state: 'unusable' })),
    handshakeUrl,
    handshakeUrls,
    platformIdentityUrl,
    platformCookieName,
    platformIdentityTimeoutMs,
    // Default to a fetcher that refuses, so no test can silently reach the real
    // platform; the platform tests inject a loopback one.
    fetchImpl: fetchImpl || (() => { throw new Error('unexpected platform call'); }),
    // Same rule for reachability: the configured test ports are not listening, so
    // a real probe would make every list assertion depend on the machine it runs
    // on. The default reports "nothing is listening", and the probe tests inject
    // their own.
    statusProbe: statusProbe || { probeAll: async apps => new Map(apps.map(app => [app.id, 'offline'])) },
    logger: { error() {} },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { return await fn({ base, store, server }); } finally { await new Promise(resolve => server.close(resolve)); }
}

async function issue(base, body) {
  const res = await fetch(`${base}/_gateway/codes`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CONTROL_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('viewer id is stable per application and not correlatable across applications', () => {
  const secret = Buffer.alloc(32, 7);
  const a = pseudonym(secret, 'demo', '441');
  assert.equal(a, pseudonym(secret, 'demo', '441'));
  assert.notEqual(a, pseudonym(secret, 'other', '441'));
  assert.ok(a.startsWith('ap_'));
  assert.ok(!a.includes('441'));
  assert.throws(() => pseudonym(secret, 'demo', ''));
  assert.throws(() => pseudonym(Buffer.alloc(8), 'demo', '1'));
});

test('codes are single use and expire', () => {
  let now = 1_700_000_000_000;
  const store = new ViewerStore({ file: tmpState(), codeTtlSeconds: 60, sessionTtlSeconds: 100, now: () => now });
  const { code } = store.issueCode({ app: 'demo', uid: 'u1', topic: 't1' });
  assert.equal(store.redeemCode(code, { app: 'other' }), null, 'code must not be usable for another application');
  const first = store.redeemCode(code);
  assert.ok(first);
  assert.equal(store.redeemCode(code), null, 'code is one time');
  assert.ok(store.resolve(first.token, { app: 'demo' }));
  assert.equal(store.resolve(first.token, { app: 'other' }), null, 'session is application scoped');
  now += 200_000;
  assert.equal(store.resolve(first.token, { app: 'demo' }), null, 'session expires');
});

test('expired code is rejected', () => {
  let now = 1_700_000_000_000;
  const store = new ViewerStore({ file: tmpState(), codeTtlSeconds: 60, now: () => now });
  const { code } = store.issueCode({ app: 'demo', uid: 'u1' });
  now += 61_000;
  assert.equal(store.redeemCode(code), null);
});

test('state survives a restart and the pseudonym secret is not rotated', () => {
  const file = tmpState();
  const first = new ViewerStore({ file });
  const session = first.redeemCode(first.issueCode({ app: 'demo', uid: 'u1' }).code);
  const subject = session.record.sub;
  const second = new ViewerStore({ file });
  assert.ok(second.resolve(session.token, { app: 'demo' }));
  assert.equal(second.pseudonymFor('demo', 'u1'), subject);
});

test('public list exposes only id, title, url, status and time', () => {
  // Without probes the list still answers, and says so honestly: 'unknown'
  // rather than a claim that every application is reachable.
  const apps = buildAppList(CONFIG, { updatedAt: '2026-09-17T00:00:00.000Z' });
  assert.deepEqual(apps, [
    { id: 'demo', title: '演示应用', url: 'https://artifact.example.cc/demo/', status: 'unknown', updated_at: null },
    { id: 'other', title: 'other', url: 'https://artifact.example.cc/other/', status: 'unknown', updated_at: null },
  ]);
  // A probe result is reported per application, and an application the probe did
  // not cover stays 'unknown' instead of inheriting a neighbour's answer.
  const probed = buildAppList(CONFIG, { statuses: new Map([['demo', 'online']]) });
  assert.equal(probed[0].status, 'online');
  assert.equal(probed[1].status, 'unknown');
});

// The list used to answer a constant 'ready', so a stopped application and a
// healthy one looked the same. These two checks separate the cases the sidebar
// could not previously tell apart, using the tunnel's own forwarding socket.
test('a listening application is reported online even when it answers an error', async () => {
  // 401 is the ordinary answer of an application that wants a login: it proves
  // the local end is up, which is all the probe claims to know.
  const app = http.createServer((req, res) => { res.writeHead(401); res.end('no'); });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  try {
    const probe = createStatusProbe();
    const statuses = await probe.probeAll([{ id: 'demo', remotePort: app.address().port }]);
    assert.equal(statuses.get('demo'), 'online');
  } finally { await new Promise(resolve => app.close(resolve)); }
});

test('a port with nothing behind it is reported offline', async () => {
  // Bind and release, so the port is free and therefore refuses connections —
  // the shape of a tunnel that is up while its application is not, and of a
  // connector that never came back after a reboot.
  const app = http.createServer();
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const port = app.address().port;
  await new Promise(resolve => app.close(resolve));

  const probe = createStatusProbe();
  const statuses = await probe.probeAll([{ id: 'demo', remotePort: port }]);
  assert.equal(statuses.get('demo'), 'offline');
});

test('the probe caches per target, so the caller cannot drive how much is probed', async () => {
  let calls = 0;
  const probe = createStatusProbe({ probe: async () => { calls += 1; return 'online'; }, cacheMs: 60_000 });
  const apps = [{ id: 'demo', remotePort: 28191 }, { id: 'other', remotePort: 28192 }];
  const first = await probe.probeAll(apps);
  assert.equal(calls, 2);
  const second = await probe.probeAll(apps);
  assert.equal(calls, 2, 'a second call inside the window must not probe again');
  assert.equal(second.get('demo'), 'online');
  assert.deepEqual([...first.keys()].sort(), ['demo', 'other']);

  // The cache is keyed by target, so an application that was removed and
  // re-registered is probed again: its new forwarding socket has never been
  // checked, and reporting the old port's answer would describe a socket nobody
  // looked at.
  await probe.probeAll([{ id: 'demo', remotePort: 28999 }, { id: 'other', remotePort: 28192 }]);
  assert.equal(calls, 3, 'a changed port must be probed again, and only that target');

  // A set that only differs by order is the same set of targets.
  const current = [{ id: 'demo', remotePort: 28999 }, { id: 'other', remotePort: 28192 }];
  await probe.probeAll([...current].reverse());
  assert.equal(calls, 3, 'a reordered set is the same set');
});

test('alternating between two application sets does not multiply probing', async () => {
  // `?agent=` is a public query parameter, so the caller decides which set is
  // asked for. A cache keyed by the requested set would miss on every alternation
  // and re-probe both sets in full, request after request — an unauthenticated
  // caller driving outbound connections to every application of every bot it can
  // name. Per-target caching makes the amount probed independent of who asks.
  let calls = 0;
  const probe = createStatusProbe({ probe: async () => { calls += 1; return 'online'; }, cacheMs: 60_000 });
  const first = [{ id: 'a1', remotePort: 1 }, { id: 'a2', remotePort: 2 }, { id: 'a3', remotePort: 3 }];
  const second = [{ id: 'b1', remotePort: 4 }, { id: 'b2', remotePort: 5 }];
  for (let round = 0; round < 5; round += 1) {
    await probe.probeAll(first);
    await probe.probeAll(second);
  }
  assert.equal(calls, 5, 'ten alternating requests must cost one probe per target, not one per request');
});

test('adding one application probes only that application', async () => {
  // The sidebar and the platform both poll this list; a registration must not
  // turn into a full round over every application of that account.
  let calls = 0;
  const probe = createStatusProbe({ probe: async () => { calls += 1; return 'online'; }, cacheMs: 60_000 });
  const base = [{ id: 'a1', remotePort: 1 }, { id: 'a2', remotePort: 2 }];
  await probe.probeAll(base);
  assert.equal(calls, 2);
  await probe.probeAll([...base, { id: 'a3', remotePort: 3 }]);
  assert.equal(calls, 3, 'only the new application needs a probe');
});

test('concurrent callers with different sets never share an answer', async () => {
  const probe = createStatusProbe({
    probe: async port => { await new Promise(resolve => setTimeout(resolve, 25)); return port === 28191 ? 'online' : 'offline'; },
    cacheMs: 60_000,
  });
  const [left, right] = await Promise.all([
    probe.probeAll([{ id: 'left', remotePort: 28191 }]),
    probe.probeAll([{ id: 'right', remotePort: 28192 }]),
  ]);
  assert.equal(left.get('left'), 'online');
  assert.equal(right.get('right'), 'offline');
  assert.deepEqual([...left.keys()], ['left'], 'a caller must not receive another set\'s applications');
  assert.deepEqual([...right.keys()], ['right']);
});

test('concurrent callers wanting the same target share one probe', async () => {
  let calls = 0;
  const probe = createStatusProbe({
    probe: async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 20)); return 'online'; },
    cacheMs: 60_000,
  });
  const apps = [{ id: 'demo', remotePort: 28191 }];
  await Promise.all([probe.probeAll(apps), probe.probeAll(apps), probe.probeAll(apps)]);
  assert.equal(calls, 1, 'the same target must cost one probe, not one per caller');
});

test('the concurrency limit bounds probes across all callers at once', async () => {
  // The gate is per probe, not per request: a per-request limit would multiply by
  // the number of concurrent requests, which is exactly what an unauthenticated
  // caller can raise.
  let active = 0;
  let peak = 0;
  const probe = createStatusProbe({
    concurrency: 3,
    cacheMs: 60_000,
    probe: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active -= 1;
      return 'online';
    },
  });
  const many = Array.from({ length: 20 }, (_, index) => ({ id: `s${index}`, remotePort: index + 1 }));
  await Promise.all([probe.probeAll(many), probe.probeAll(many), probe.probeAll(many)]);
  assert.ok(peak <= 3, `at most 3 probes at once, saw ${peak}`);
});

test('the shipped probe reports a slow but healthy application as online', async () => {
  // This exercises `probeApplication` itself, with its own defaults, rather than an
  // injected stand-in: the timeout is the thing under test, so replacing the probe
  // would test nothing about it. The deployment lets an application take 3s to
  // accept and 65s to answer, so a healthy application may legitimately take
  // seconds — reporting it offline would be the very confusion this field removes.
  // The delay sits between the old 1.5s budget and the shipped 3s one, so the test
  // distinguishes them: a shorter timeout reports this application offline.
  const server = http.createServer((request, response) => {
    setTimeout(() => { response.writeHead(200); response.end('slow but fine'); }, 2000);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    assert.equal(await probeApplication(port), 'online');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('the shipped probe closes the socket instead of streaming a body forever', async () => {
  // Only the response line is needed, so the probe must not wait for a body that
  // never ends. An application that streams — SSE, a progress feed — resets Node's
  // *idle* timeout on every chunk, so draining the body would hold the connection
  // open until the process runs out of file descriptors. Every probe after that
  // fails with EMFILE and healthy applications get reported as offline.
  let open = 0;
  const server = http.createServer((request, response) => {
    open += 1;
    request.on('close', () => { open -= 1; });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const tick = setInterval(() => response.write(': ping\n\n'), 20);
    request.on('close', () => clearInterval(tick));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    for (let round = 0; round < 5; round += 1) {
      assert.equal(await probeApplication(port), 'online');
    }
    // Give the close events a moment to land before judging how many are still open.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.ok(open <= 1, `the probe must not leave streaming sockets behind, ${open} still open`);
  } finally {
    // A leaked socket would keep `close` waiting forever, and a test that hangs is
    // worse than one that fails: tear the connections down rather than awaiting them.
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the shipped probe reports an unreachable port as offline', async () => {
  // A port nothing listens on: the answer must be offline, and it must come back
  // without waiting out the full timeout.
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  const started = Date.now();
  assert.equal(await probeApplication(port), 'offline');
  assert.ok(Date.now() - started < 1000, 'a refused connection must not wait for the timeout');
});

test('the shipped probe gives up on an application that trickles', async () => {
  // `http.request`'s `timeout` option is an *idle* timer: any byte resets it. An
  // application that keeps a socket busy without ever completing its response line
  // therefore never triggers it, and a probe that never settles holds a slot in the
  // concurrency gate forever — enough of them stop every other application from
  // being probed. The deadline has to be a wall clock.
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 200 OK\r\nX-Filler: ');
    const tick = setInterval(() => { if (!socket.destroyed) socket.write('x'); }, 20);
    socket.on('close', () => clearInterval(tick));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const started = Date.now();
    // Raced against an outer timer so a probe that never settles fails the test
    // rather than hanging the run: a test that hangs is worse than one that fails,
    // and this is exactly the regression being guarded against.
    const status = await Promise.race([
      probeApplication(port, { timeoutMs: 300 }),
      new Promise(resolve => setTimeout(() => resolve('never-settled'), 2_000)),
    ]);
    const elapsed = Date.now() - started;
    assert.equal(status, 'offline');
    assert.ok(elapsed < 1_200, `the probe must give up on a wall clock, took ${elapsed}ms`);
  } finally {
    // Destroy the sockets directly: `closeAllConnections` belongs to http.Server,
    // not net.Server, and `close` alone would wait forever on a probe that leaked.
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('the shipped probe gives up on a connection that never speaks', async () => {
  // The other way to keep a socket busy without completing a response: send nothing
  // at all. Nothing resets an idle timer here, so this one the idle timeout would
  // have caught — it is covered because it is the shape a hung application actually
  // takes, and because the two cases must not diverge.
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const started = Date.now();
    const status = await Promise.race([
      probeApplication(port, { timeoutMs: 300 }),
      new Promise(resolve => setTimeout(() => resolve('never-settled'), 2_000)),
    ]);
    assert.equal(status, 'offline');
    assert.ok(Date.now() - started < 1_200, 'a silent connection must not hold the probe open');
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  }
});

test('one unresponsive application cannot stretch the list past its budget', async () => {
  // This list is fetched by every sidebar refresh, so the wait is bounded for the
  // whole set rather than per application: with only a per-application budget, an
  // application that accepts the connection and never answers costs a full timeout
  // per batch, and the sidebar waits for all of them.
  const probe = createStatusProbe({
    budgetMs: 300,
    concurrency: 2,
    cacheMs: 60_000,
    probe: async () => { await new Promise(resolve => setTimeout(resolve, 5_000)); return 'online'; },
  });
  const many = Array.from({ length: 8 }, (_, index) => ({ id: `s${index}`, remotePort: index + 1 }));
  const started = Date.now();
  const statuses = await probe.probeAll(many);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1_500, `the wait must be bounded by the budget, took ${elapsed}ms`);
  // What the deadline cut off is 'unknown', not 'offline': nothing was established
  // about those applications, and claiming they are down would be a guess.
  for (const status of statuses.values()) assert.equal(status, 'unknown');
  assert.equal(statuses.size, 8, 'every application must still get an answer');
});

test('a probe that outlives the budget still caches its answer', async () => {
  // The deadline bounds the wait, not the probe: the connection that is already
  // open finishes and records its result, so the next caller reads it instead of
  // paying the timeout again.
  let calls = 0;
  const probe = createStatusProbe({
    budgetMs: 50,
    cacheMs: 60_000,
    probe: async () => { calls += 1; await new Promise(resolve => setTimeout(resolve, 200)); return 'online'; },
  });
  const apps = [{ id: 'slow', remotePort: 28191 }];
  const first = await probe.probeAll(apps);
  assert.equal(first.get('slow'), 'unknown', 'the first caller does not wait past the budget');
  await new Promise(resolve => setTimeout(resolve, 300));
  const second = await probe.probeAll(apps);
  assert.equal(calls, 1, 'the finished probe must be reused, not run again');
  assert.equal(second.get('slow'), 'online', 'the recorded answer is the real one');
});

test('the list reports a probe failure as offline rather than failing the request', async () => {
  await withServer(async ({ base }) => {
    const listed = await (await fetch(`${base}/api/apps`)).json();
    // The injected default probe reports offline; the important part is that the
    // request answered 200 with a status per application instead of erroring.
    assert.equal(listed.apps.length, CONFIG.apps.length);
    for (const app of listed.apps) assert.equal(app.status, 'offline');
  });
});

test('a probe that throws still leaves the list answering', async () => {
  // Reachability is the only thing this field claims, so a probe that fails has
  // established nothing and must not turn the sidebar's list into an error.
  const throwing = createStatusProbe({ probe: async () => { throw new Error('probe exploded'); } });
  await withServer(async ({ base }) => {
    const response = await fetch(`${base}/api/apps`);
    assert.equal(response.status, 200);
    const listed = await response.json();
    assert.equal(listed.apps.length, CONFIG.apps.length);
    for (const app of listed.apps) assert.equal(app.status, 'offline');
  }, { statusProbe: throwing });
});

test('list endpoint answers the sidebar and ignores unknown origins', async () => {
  await withServer(async ({ base }) => {
    const allowed = await fetch(`${base}/api/apps`, { headers: { Origin: 'https://app.example.cc' } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.cc');
    const body = await allowed.json();
    assert.equal(body.apps.length, 2);
    assert.equal(body.apps[0].url, 'https://artifact.example.cc/demo/');
    const stranger = await fetch(`${base}/api/apps`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(stranger.headers.get('access-control-allow-origin'), null);
  });
});

test('code issuance requires the control token and a known application', async () => {
  await withServer(async ({ base }) => {
    const unauthorized = await fetch(`${base}/_gateway/codes`, { method: 'POST', body: '{}' });
    assert.equal(unauthorized.status, 401);
    const wrongToken = await fetch(`${base}/_gateway/codes`, { method: 'POST', headers: { Authorization: `Bearer ${'x'.repeat(33)}` }, body: JSON.stringify({ app: 'demo', uid: 'u1' }) });
    assert.equal(wrongToken.status, 401);
    const unknown = await issue(base, { app: 'ghost', uid: 'u1' });
    assert.equal(unknown.status, 404);
    const ok = await issue(base, { app: 'demo', uid: 'u1', topic: 'topic-1' });
    assert.equal(ok.status, 201);
    assert.match(ok.body.launch_url, /^http?s:\/\/artifact\.example\.cc\/_launch\/[A-Za-z0-9_-]{32,}\?next=\/demo\/$/);
  });
});

test('top-level entry redeems into an HttpOnly session cookie and lands on the clean URL', async () => {
  await withServer(async ({ base }) => {
    const { body } = await issue(base, { app: 'demo', uid: 'u1', topic: 'topic-1' });
    const res = await fetch(body.launch_url.replace('https://artifact.example.cc', base), { redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/demo/');
    const cookie = res.headers.get('set-cookie');
    assert.ok(cookie.startsWith(`${COOKIE_NAME}=`));
    for (const attr of ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=']) assert.ok(cookie.includes(attr), attr);
    const replay = await fetch(body.launch_url.replace('https://artifact.example.cc', base), { redirect: 'manual' });
    assert.equal(replay.status, 410, 'code cannot be redeemed twice');
  });
});

test('identity endpoint returns the same shape for cookie and bearer, guest without credential', async () => {
  await withServer(async ({ base }) => {
    const guest = await (await fetch(`${base}/_gateway/me?app=demo`)).json();
    assert.deepEqual(guest, { contract: VIEWER_CONTRACT, authenticated: false, viewer: null, app_id: 'demo', topic_id: null, expires_at: null });

    const { body } = await issue(base, { app: 'demo', uid: 'u1', topic: 'topic-1' });
    const json2 = await (await fetch(`${base}/_launch/${body.code}?format=json`)).json();
    assert.equal(json2.app_id, 'demo');

    const viaBearer = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Authorization: `Bearer ${json2.token}` } });
    const viaCookie = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: `${COOKIE_NAME}=${json2.token}` } });
    const bearerViewer = await viaBearer.json();
    const cookieViewer = await viaCookie.json();
    assert.deepEqual(bearerViewer, cookieViewer);
    const viewer = cookieViewer;
    assert.equal(viewer.authenticated, true);
    assert.equal(viewer.app_id, 'demo');
    assert.equal(viewer.topic_id, 'topic-1');
    assert.match(viewer.viewer.id, /^ap_[A-Za-z0-9_-]{22}$/);
    assert.equal(viewer.viewer.kind, 'user');
  });
});

test('a session minted for one application is refused for another sharing the origin', async () => {
  await withServer(async ({ base }) => {
    const { body } = await issue(base, { app: 'demo', uid: 'u1' });
    const token = (await (await fetch(`${base}/_launch/${body.code}?format=json`)).json()).token;
    const cross = await fetch(`${base}/_gateway/me?app=other`, { headers: { Cookie: `${COOKIE_NAME}=${token}` } });
    assert.equal(cross.status, 401);
    const forged = await fetch(`${base}/_gateway/me?app=other`, { headers: { Cookie: `${COOKIE_NAME}=${'a'.repeat(43)}` } });
    assert.equal(forged.status, 401);
    const unknownApp = await fetch(`${base}/_gateway/me?app=ghost`);
    assert.equal(unknownApp.status, 404);
  });
});

// The session cookie carries one application, but the browser holds one value
// per gateway host: after visiting another application on the same origin, the
// visitor presents a record this application cannot use. The platform domain
// cookie still speaks for them, so that must not be answered as an error.
test('an unusable session cookie still lets the platform cookie identify the visitor', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363, expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base, store }) => {
      const foreign = await issueToken(base, 'u1'); // minted for `demo`
      const res = await fetch(`${base}/_gateway/me?app=other`, {
        headers: { Cookie: `${COOKIE_NAME}=${foreign}; ${PLATFORM_COOKIE}` },
      });
      assert.equal(res.status, 200, 'a session for another application is not a failed request');
      const viewer = await res.json();
      assert.equal(viewer.authenticated, true);
      assert.equal(viewer.app_id, 'other');
      assert.equal(viewer.topic_id, null, 'the platform path carries no session context');
      assert.equal(viewer.viewer.uid, 363);
      assert.equal(viewer.viewer.id, store.pseudonymFor('other', '363'));
      assert.equal(platform.calls(), 1);
      assert.equal(platform.seen[0].cookie, PLATFORM_COOKIE, 'the platform is asked about the domain cookie');

      // Nothing vouches for the visitor: the present-but-unusable credential is
      // still reported, so an application can re-launch instead of degrading.
      const bare = await fetch(`${base}/_gateway/me?app=other`, { headers: { Cookie: `${COOKIE_NAME}=${foreign}` } });
      assert.equal(bare.status, 401);
      assert.equal(platform.calls(), 1, 'a request without a platform cookie must not reach the platform');
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('identity resolves the application from the referring path', async () => {
  await withServer(async ({ base }) => {
    const { body } = await issue(base, { app: 'demo', uid: 'u7', topic: 't-9' });
    const token = (await (await fetch(`${base}/_launch/${body.code}?format=json`)).json()).token;
    const res = await fetch(`${base}/_gateway/me`, {
      headers: { Cookie: `${COOKIE_NAME}=${token}`, Referer: 'https://artifact.example.cc/demo/index.html' },
    });
    const viewer = await res.json();
    assert.equal(viewer.app_id, 'demo');
    assert.equal(viewer.topic_id, 't-9');
  });
});

test('an application is only listed for the bot that owns it', () => {
  const owned = {
    ...CONFIG,
    apps: [
      { ...CONFIG.apps[0], agent: '365' },
      { ...CONFIG.apps[1], agent: '9308' },
      { id: 'unowned', remotePort: 28193, publicKey: 'ssh-ed25519 AAAATEST3 unowned' },
    ],
  };
  const ids = (agent) => buildAppList(owned, agent === undefined ? {} : { agent }).map(app => app.id);
  assert.deepEqual(ids('365'), ['demo']);
  assert.deepEqual(ids('9308'), ['other']);
  assert.deepEqual(ids('999'), [], 'a bot with no registered application sees nothing');
  assert.ok(!ids('365').includes('unowned'), 'an application with no declared owner belongs to no bot');
  assert.deepEqual(ids(), ['demo', 'other', 'unowned'], 'an unscoped caller still sees the inventory');
});

test('the list endpoint scopes to the requested bot', async () => {
  const store = new ViewerStore({ file: tmpState() });
  const server = createControlPlane({
    config: { ...CONFIG, apps: [{ ...CONFIG.apps[0], agent: '365' }, { ...CONFIG.apps[1], agent: '9308' }] },
    store,
    controlToken: CONTROL_TOKEN,
    logger: { error() {} },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const scoped = await (await fetch(`${base}/api/apps?agent=365`)).json();
    assert.deepEqual(scoped.apps.map(app => app.id), ['demo']);
    const empty = await (await fetch(`${base}/api/apps?agent=777`)).json();
    assert.deepEqual(empty.apps, []);
    const all = await (await fetch(`${base}/api/apps`)).json();
    assert.equal(all.apps.length, 2);
    assert.equal((await fetch(`${base}/api/apps?agent=bot`)).status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('gateway exposes the control plane and lets applications read their own cookie', () => {
  const r = renderGateway(CONFIG);
  assert.ok(r.locations.includes('location = /_gateway/tunnel'));
  assert.ok(r.locations.includes('location = /_gateway/me'));
  assert.ok(r.locations.includes('location = /_gateway/codes'));
  // Publishing is a platform-to-gateway call, so this route has to be reachable
  // from outside the host like `/_gateway/codes` is.
  assert.ok(r.locations.includes('location ^~ /_gateway/apps'));
  assert.ok(r.locations.includes('location ^~ /_launch/'));
  assert.ok(r.locations.includes('location = /api/apps'));
  assert.ok(r.locations.includes('proxy_pass http://127.0.0.1:22445'));
  const appBlock = r.locations.split('location ^~ /demo/')[1];
  assert.ok(!appBlock.includes('proxy_set_header Cookie ""'), 'application path must receive the viewer cookie');
  assert.ok(!appBlock.includes('proxy_hide_header Set-Cookie'), 'application path may set its own cookies');
  assert.ok(r.locations.includes('proxy_set_header Cookie ""'), 'tunnel and control-plane ingress still strip cookies');
  // The control plane picks a public domain and a handshake page by the request
  // Host. Without the forward, nginx sends its own upstream address and every
  // lookup silently falls back to the first domain, so a `.cn` visitor would be
  // sent to the `.cc` login page.
  const controlBlock = r.locations.split('location ^~ /demo/')[0];
  const toControl = controlBlock.match(/proxy_pass http:\/\/127\.0\.0\.1:22445;/g) || [];
  const forwarded = controlBlock.match(/proxy_pass http:\/\/127\.0\.0\.1:22445; proxy_set_header Host \$host;/g) || [];
  assert.equal(toControl.length, 9, 'expected the seven shared control routes plus the forbidden page and the guard');
  assert.equal(forwarded.length, toControl.length, 'every control route must forward the browser Host');
  assert.ok(!renderGateway({ ...CONFIG, controlPort: undefined }).locations.includes('/_gateway/me'), 'control routes are optional');
  for (const controlPort of [80, '22445', 0]) assert.throws(() => renderGateway({ ...CONFIG, controlPort }));
  assert.throws(() => renderGateway({ ...CONFIG, controlPort: 28191 }), 'control port must not collide with an application');
});

test('return paths stay inside the requesting application', () => {
  assert.equal(safeNext('/demo/page.html', 'demo'), '/demo/page.html');
  assert.equal(safeNext('/demo/', 'demo'), '/demo/');
  for (const hostile of [
    'https://evil.example/',
    '//evil.example/',
    '/other/',
    '/demo/../../etc',
    '/demo/x\\y',
    null,
    '',
    'x'.repeat(600),
  ]) assert.equal(safeNext(hostile, 'demo'), '/demo/', `must be rejected: ${hostile}`);
});

test('the default handshake page is the file the platform actually serves', () => {
  // The platform's single-page app owns every extension-less path, so a bare
  // `/artifact-auth` renders the app itself and the exchange silently becomes a
  // no-op. This guard keeps the default on the real file, and keeps the
  // validator able to accept it.
  assert.equal(DEFAULT_HANDSHAKE_URL, 'https://app.catsco.cc/artifact-auth.html');
  const target = new URL(handshakeTarget(DEFAULT_HANDSHAKE_URL, 'demo', '/demo/', 'https://artifact.catsco.cc'));
  assert.equal(target.pathname, '/artifact-auth.html');
});

test('handshake target carries the application, the return path and the gateway origin', () => {
  const target = new URL(handshakeTarget('https://app.example.cc/artifact-auth', 'demo', '/demo/page.html', 'https://artifact.example.cn'));
  assert.equal(target.origin, 'https://app.example.cc');
  assert.equal(target.pathname, '/artifact-auth');
  assert.equal(target.searchParams.get('app'), 'demo');
  assert.equal(target.searchParams.get('next'), '/demo/page.html');
  assert.equal(target.searchParams.get('gw'), 'https://artifact.example.cn');
});

test('an application without a credential is sent to the platform handshake', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/_auth/start?app=demo&next=%2Fdemo%2Findex.html`, { redirect: 'manual' });
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get('location'));
    assert.equal(location.origin, 'https://app.catsco.cc');
    assert.equal(location.pathname, '/artifact-auth.html');
    assert.equal(location.searchParams.get('app'), 'demo');
    assert.equal(location.searchParams.get('next'), '/demo/index.html');

    const hostile = await fetch(`${base}/_auth/start?app=demo&next=https%3A%2F%2Fevil.example%2F`, { redirect: 'manual' });
    assert.equal(new URL(hostile.headers.get('location')).searchParams.get('next'), '/demo/', 'open redirect must not survive');

    const unknown = await fetch(`${base}/_auth/start?app=ghost`, { redirect: 'manual' });
    assert.equal(unknown.status, 404);

    const wrongMethod = await fetch(`${base}/_auth/start?app=demo`, { method: 'POST' });
    assert.equal(wrongMethod.status, 405);
  });
});

test('a failed handshake offers login or guest instead of silently continuing', async () => {
  await withServer(async ({ base }) => {
    const res = await fetch(`${base}/_auth/declined?app=demo&next=%2Fdemo%2F`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.ok(html.includes('/_auth/start?app=demo'));
    assert.ok(html.includes('identity=guest'));
    assert.ok(html.includes('/demo/'));
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.equal((await fetch(`${base}/_auth/declined?app=ghost`)).status, 404);
  });
});

test('the rendered gateway routes the auth handshake to the control plane', () => {
  assert.ok(renderGateway(CONFIG).locations.includes('location ^~ /_auth/'));
  assert.ok(!renderGateway({ ...CONFIG, controlPort: undefined }).locations.includes('/_auth/'));
});

// --- Private applications ----------------------------------------------------
//
// nginx can only ask the guard for a status (auth_request forwards 2xx/401/403
// and nothing else), so the whole access decision is the status code. A wrong
// one is either a lockout or an open door, which is why every row of §14.4 is
// pinned here rather than only the happy path.

const PRIVATE_CONFIG = {
  ...CONFIG,
  apps: [
    { ...CONFIG.apps[0], agent: '365', ownerUid: '994', visibility: 'private' },
    { ...CONFIG.apps[1], agent: '365', ownerUid: '994', visibility: 'public' },
    // A legacy entry has no owner. If a hand edit marks one private, §14.4
    // still serves it as public: the guard must not invent an owner and lock
    // everybody out of an application nobody can claim.
    { id: 'legacy', remotePort: 28193, publicKey: 'ssh-ed25519 AAAALEGACY legacy', agent: '365', visibility: 'private' },
  ],
};

test('the guard answers the private access matrix', async () => {
  await withServer(async ({ base, store }) => {
    const guard = (id, cookie) => fetch(`${base}/_gateway/guard/${id}`, { headers: cookie === undefined ? {} : { Cookie: cookie } });

    assert.equal((await guard('ghost')).status, 404, 'unknown id');
    assert.equal((await guard('other')).status, 204, 'a public application is not consulted');

    // No session at all is the only condition that asks for a handshake.
    assert.equal((await guard('demo')).status, 401);
    assert.equal((await guard('demo', `${COOKIE_NAME}=${'a'.repeat(43)}`)).status, 401, 'an unresolvable cookie is no session');

    const owner = await issueToken(base, '994');
    assert.equal((await guard('demo', `${COOKIE_NAME}=${owner}`)).status, 204, 'the owner session');

    const stranger = await issueToken(base, '441');
    assert.equal((await guard('demo', `${COOKIE_NAME}=${stranger}`)).status, 403, 'a session that is not the owner');
    assert.equal((await guard('demo', `${COOKIE_NAME}=${stranger}`)).status, 403, 'and it stays a 403, never a handshake loop');

    // A session written before `uid` existed is present but identifies nobody:
    // it is not the owner, and it must not degrade into another handshake.
    const anonymous = await issueToken(base, '994');
    delete store.state.sessions[anonymous].uid;
    assert.equal((await guard('demo', `${COOKIE_NAME}=${anonymous}`)).status, 403, 'a session without a uid');

    // A legacy entry is open, with or without a session.
    assert.equal((await guard('legacy')).status, 204);
    assert.equal((await guard('legacy', `${COOKIE_NAME}=${stranger}`)).status, 204);

    assert.equal((await fetch(`${base}/_gateway/guard/demo`, { method: 'POST' })).status, 405);
  }, { config: PRIVATE_CONFIG });
});

test('the rendered gateway guards private applications and nothing else', () => {
  const rendered = renderGateway({ ...PRIVATE_CONFIG, controlPort: 22445 });
  const privateBlock = rendered.locations.split('location ^~ /demo/')[1].split('location = /other')[0];
  assert.ok(privateBlock.includes('auth_request /_gateway/guard/demo;'));
  assert.ok(privateBlock.includes('error_page 401 = @cag_handshake_demo;'));
  assert.ok(privateBlock.includes('error_page 403 /_gateway/forbidden.html;'));

  // Public applications stay byte-for-byte on the old path: no guard, and no
  // error_page redirection of their own 401/403 answers.
  const publicBlock = rendered.locations.split('location ^~ /other/')[1].split('location = /legacy')[0];
  assert.ok(!publicBlock.includes('auth_request'), 'a public application must not consult the guard');
  assert.ok(!publicBlock.includes('error_page'));

  // The legacy entry is not guarded either: its private flag has no owner to
  // compare against, so it is served as public.
  const legacyBlock = rendered.locations.split('location ^~ /legacy/')[1];
  assert.ok(!legacyBlock.includes('auth_request'));
  assert.ok(!rendered.locations.includes('location @cag_handshake_legacy'));

  // The guard route has no public location. Its only route is the internal one
  // nginx uses for auth_request, so the internet cannot probe which ids exist.
  const guardBlock = rendered.locations.split('location ^~ /_gateway/guard/')[1].split('}')[0];
  assert.match(guardBlock, /^ \{ internal; /);
  assert.ok(!rendered.locations.includes('location = /_gateway/guard'));
  assert.ok(rendered.locations.includes('location @cag_handshake_demo {'));

  // A private application without a control port has no guard to call, and
  // rendering it public would be the silent failure this refuses.
  assert.throws(() => renderGateway({ ...PRIVATE_CONFIG, controlPort: undefined }), /control port/i);
});

test('a failed handshake for a private application offers no guest entry', async () => {
  await withServer(async ({ base }) => {
    const privatePage = await fetch(`${base}/_auth/declined?app=demo&next=%2Fdemo%2F`);
    assert.equal(privatePage.status, 200);
    const privateHtml = await privatePage.text();
    assert.ok(privateHtml.includes('/_auth/start?app=demo'), 'the login retry is the only way forward');
    assert.ok(!privateHtml.includes('identity=guest'), 'the guest choice must be gone');
    assert.ok(!privateHtml.includes('<a class="secondary"'), 'no guest link is rendered');
    assert.match(privateHtml, /无权访问此应用/);

    // A public application keeps both choices.
    const publicHtml = await (await fetch(`${base}/_auth/declined?app=other&next=%2Fother%2F`)).text();
    assert.ok(publicHtml.includes('identity=guest'));
    assert.ok(publicHtml.includes('以访客身份继续'));
  }, { config: PRIVATE_CONFIG });
});

test('the public list drops enforced private applications and lists an unenforceable one as public', async () => {
  await withServer(async ({ base }) => {
    // §14.3: this route is unauthenticated, so a private id must never appear —
    // not even when the caller names the bot that first published it.
    //
    // `legacy` stands for a hand-edited entry that claims private but names no
    // owner. Nothing can compare a session against nobody, so it is served
    // publicly; hiding it would advertise a closure that does not exist while the
    // URL stays reachable.
    const publicList = await (await fetch(`${base}/api/apps`)).json();
    assert.deepEqual(publicList.apps.map(app => app.id), ['other', 'legacy']);
    const scoped = await (await fetch(`${base}/api/apps?agent=365`)).json();
    assert.deepEqual(scoped.apps.map(app => app.id), ['other', 'legacy'], '?agent= is not an exception');

    // The control-token inventory is how the platform manages its own private
    // applications, so it must still return them with their fields intact.
    const inventory = await apps(base);
    assert.equal(inventory.status, 200);
    const byId = new Map(inventory.body.apps.map(app => [app.id, app]));
    assert.equal(byId.get('demo').visibility, 'private');
    assert.equal(byId.get('demo').owner_uid, '994');
    assert.equal(byId.get('other').visibility, 'public');
    // The response reports what the entry is served as, which is what the
    // platform's toggle claims. Reporting the stored `private` here would tell
    // the owner a page is closed while it is open.
    assert.equal(byId.get('legacy').visibility, 'public', 'an unenforceable private is reported as public');
    assert.equal(byId.get('legacy').owner_uid, null, 'a legacy entry reports no owner');
  }, { config: PRIVATE_CONFIG });
});

// --- Platform domain cookie relay -------------------------------------------
//
// The platform sets `catsco_artifact_id` with Domain=.catsco.cc, so the browser
// also sends it to the application host. These tests stand in for the platform
// endpoint with a loopback server: the gateway is handed a normal https URL and
// an injected fetcher re-points it at the stub, so the production URL rule stays
// exactly as configured while the outbound request is still counted and read.

const PLATFORM_COOKIE = 'catsco_artifact_id=363.1758260000.sig';
const PLATFORM_EXPIRES = '2026-09-19T12:00:00.000Z';
const GUEST = { contract: VIEWER_CONTRACT, authenticated: false, viewer: null, app_id: 'demo', topic_id: null, expires_at: null };

function platformBody(body, status = 200) {
  return (req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
}

async function platformStub(handler = platformBody({})) {
  const seen = [];
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls += 1;
    seen.push({ url: req.url, cookie: req.headers.cookie, authorization: req.headers.authorization });
    handler(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stub = {
    url: 'https://platform-identity.test/api/artifacts/identity',
    seen,
    calls: () => calls,
    attempts: 0,
    fetch: (uri, init) => { stub.attempts += 1; return fetch(origin + new URL(uri).pathname, init); },
    close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
  };
  return stub;
}

function issueToken(base, uid) {
  return issue(base, { app: 'demo', uid }).then(({ body }) => fetch(`${base}/_launch/${body.code}?format=json`).then(r => r.json()).then(r => r.token));
}

test('a gateway session answers /_gateway/me without asking the platform', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363 }));
  try {
    await withServer(async ({ base }) => {
      const token = await issueToken(base, 'u1');
      const res = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: `${COOKIE_NAME}=${token}; ${PLATFORM_COOKIE}` } });
      const viewer = await res.json();
      assert.equal(viewer.authenticated, true);
      assert.equal(viewer.topic_id, null, 'the session record still wins, it carries the topic');
      assert.equal(platform.attempts, 0, 'a gateway session must not cost a platform round trip');
      assert.equal(platform.calls(), 0);
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('a platform domain cookie identifies the viewer without a launch code', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363, expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base, store }) => {
      const res = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } });
      assert.equal(res.status, 200);
      const viewer = await res.json();
      assert.equal(viewer.contract, VIEWER_CONTRACT);
      assert.equal(viewer.authenticated, true);
      assert.equal(viewer.app_id, 'demo');
      assert.equal(viewer.topic_id, null, 'a domain cookie carries no session context');
      assert.equal(viewer.expires_at, PLATFORM_EXPIRES);
      assert.equal(viewer.viewer.kind, 'user');
      assert.match(viewer.viewer.id, /^ap_[A-Za-z0-9_-]{22}$/);
      assert.equal(viewer.viewer.id, store.pseudonymFor('demo', '363'), 'the relay reuses the one-shot pseudonym');

      const codeToken = await issueToken(base, 363);
      const viaCode = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: `${COOKIE_NAME}=${codeToken}` } })).json();
      assert.equal(viaCode.viewer.id, viewer.viewer.id, 'both entries must land on the same viewer id');

      const other = await (await fetch(`${base}/_gateway/me?app=other`, { headers: { Cookie: PLATFORM_COOKIE } })).json();
      assert.notEqual(other.viewer.id, viewer.viewer.id, 'the pseudonym stays application scoped');

      assert.equal(platform.attempts, 2, 'one check per platform-cookie request, none for the code path');
      assert.deepEqual(platform.seen[0], { url: '/api/artifacts/identity', cookie: PLATFORM_COOKIE, authorization: `Bearer ${CONTROL_TOKEN}` });
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('a platform cookie the platform will not confirm degrades to guest', async () => {
  const rejecting = await platformStub(platformBody({ error: 'unauthorized' }, 401));
  const denying = await platformStub(platformBody({ authenticated: false }));
  const garbage = await platformStub((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('not json'); });
  const hanging = await platformStub(() => { /* never answers */ });
  const dead = await platformStub();
  const deadUrl = dead.url;
  const deadFetch = dead.fetch;
  await dead.close();
  try {
    for (const [label, stub, options] of [
      ['401', rejecting, {}],
      ['authenticated false', denying, {}],
      ['unreadable body', garbage, {}],
      ['network error', null, { platformIdentityUrl: deadUrl, fetchImpl: deadFetch }],
      ['timeout', hanging, { platformIdentityTimeoutMs: 120 }],
    ]) {
      await assert.doesNotReject(async () => {
        await withServer(async ({ base }) => {
          const res = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } });
          assert.equal(res.status, 200, `${label} must not fail the request`);
          assert.deepEqual(await res.json(), GUEST, `${label} must fall back to guest`);
        }, { platformIdentityUrl: stub ? stub.url : options.platformIdentityUrl, fetchImpl: stub ? stub.fetch : options.fetchImpl, ...options });
      });
    }
    assert.equal(dead.calls(), 0);
  } finally {
    for (const stub of [rejecting, denying, garbage, hanging]) await stub.close();
  }
});

test('a visitor without the platform cookie is never sent to the platform', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363 }));
  try {
    await withServer(async ({ base }) => {
      const res = await fetch(`${base}/_gateway/me?app=demo`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), GUEST);
      assert.equal(platform.attempts, 0, 'a real guest must not cost a network round trip');
      assert.equal(platform.calls(), 0);
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('an empty platform identity URL switches the relay off', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363 }));
  try {
    await withServer(async ({ base }) => {
      const res = await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), GUEST);
      assert.equal(platform.attempts, 0);
    }, { platformIdentityUrl: '', fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('the platform cookie name is configurable and both settings are validated', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 363, expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base }) => {
      const renamed = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: 'catsco_alt=363.1758260000.sig' } })).json();
      assert.equal(renamed.authenticated, true);
      const ignored = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } })).json();
      assert.deepEqual(ignored, GUEST, 'the default name is no longer read');
    }, { platformIdentityUrl: platform.url, platformCookieName: 'catsco_alt', fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }

  const plain = { config: CONFIG, store: new ViewerStore({ file: tmpState() }), controlToken: CONTROL_TOKEN };
  for (const platformCookieName of ['', 'a b', 'a=b', '__Host-aid\n', 'x'.repeat(65), 42, null]) {
    assert.throws(() => createControlPlane({ ...plain, platformCookieName }), `cookie name must be rejected: ${platformCookieName}`);
  }
  for (const platformIdentityUrl of ['http://app.catsco.cc/api/artifacts/identity', 'https://', 'https://app.catsco.cc', 'https://app.catsco.cc/x?y=1', 'https://app.catsco.cc/%2e%2e/x', 42]) {
    assert.throws(() => createControlPlane({ ...plain, platformIdentityUrl }), `identity URL must be rejected: ${platformIdentityUrl}`);
  }
  assert.ok(createControlPlane({ ...plain, platformIdentityUrl: '' }), 'an empty URL is the documented off switch');
});

// --- One site per visitor ----------------------------------------------------
//
// The platform and the gateway each answer on two registrable domains. A visitor
// signed in on one of them must be handed a URL on the same one, because the
// cookies that carry the identity are Lax and scoped to that site. Getting this
// wrong does not fail loudly: the other domain serves the very same application
// and simply shows the visitor as a guest.

// fetch() will not let a test choose the Host header, and the Host is exactly
// what this decision reads, so this one request is made with the raw client.
function requestWithHost(base, path, host) {
  const url = new URL(base + path);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers: { Host: host } }, res => {
      res.resume();
      resolve({ status: res.statusCode, location: res.headers.location });
    });
    req.on('error', reject);
    req.end();
  });
}

test('the launch URL stays on the domain the caller is signed in to', () => {
  const hosts = CONFIG.publicHosts;
  assert.equal(matchBySuffix(hosts, 'app.example.cc'), 'artifact.example.cc');
  assert.equal(matchBySuffix(hosts, 'app.example.cn'), 'artifact.example.cn');
  assert.equal(matchBySuffix(hosts, 'app.example.cn:8443'), 'artifact.example.cn', 'a port is not part of the site');
  assert.equal(matchBySuffix(hosts, 'APP.EXAMPLE.CN'), 'artifact.example.cn', 'hostnames are case insensitive');
  // A hint that names no configured site falls back to the first host. An older
  // platform sends no hint at all, and the fallback must never echo the hint
  // back: that would let the caller choose the domain.
  for (const hint of ['', undefined, null, 'evil.example', 'app.example.com', 'app.catsco.cn', 'not a host', '127.0.0.1', 'x'.repeat(300)]) {
    assert.equal(matchBySuffix(hosts, hint), 'artifact.example.cc', `unexpected choice for ${JSON.stringify(hint)}`);
  }
  assert.equal(matchBySuffix([], 'app.example.cn'), null);
});

test('code issuance puts the launch URL on the caller own domain', async () => {
  await withServer(async ({ base }) => {
    const cn = await issue(base, { app: 'demo', uid: '441', host: 'app.example.cn' });
    assert.equal(cn.status, 201);
    assert.match(cn.body.launch_url, /^https:\/\/artifact\.example\.cn\/_launch\/[A-Za-z0-9_-]{32,}\?next=\/demo\/$/);

    const cc = await issue(base, { app: 'demo', uid: '441', host: 'app.example.cc' });
    assert.match(cc.body.launch_url, /^https:\/\/artifact\.example\.cc\/_launch\//);

    const noHint = await issue(base, { app: 'demo', uid: '441' });
    assert.match(noHint.body.launch_url, /^https:\/\/artifact\.example\.cc\/_launch\//, 'the first host stays the default');

    const hostile = await issue(base, { app: 'demo', uid: '441', host: 'evil.example' });
    assert.match(hostile.body.launch_url, /^https:\/\/artifact\.example\.cc\/_launch\//, 'a hint can only select a configured host');
  });
});

test('the handshake page follows the domain the browser is on', async () => {
  const handshakeUrls = ['https://app.example.cc/artifact-auth.html', 'https://app.example.cn/artifact-auth.html'];
  await withServer(async ({ base }) => {
    const at = async host => new URL((await requestWithHost(base, '/_auth/start?app=demo', host)).location);
    assert.equal((await at('artifact.example.cn')).origin, 'https://app.example.cn');
    assert.equal((await at('artifact.example.cc')).origin, 'https://app.example.cc');
    assert.equal((await at('unknown.example.com')).origin, 'https://app.example.cc', 'an unknown host gets the default page');
    assert.equal((await at('artifact.example.cn')).searchParams.get('gw'), 'https://artifact.example.cn', 'the exchange returns to the same gateway domain');
  }, { handshakeUrls });
});

// --- Identity fields ---------------------------------------------------------

test('both entry paths publish the platform uid and the account name', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 441, username: 'john.doe', expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base }) => {
      const silent = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } })).json();
      assert.equal(silent.viewer.uid, 441);
      assert.equal(silent.viewer.username, 'john.doe');

      const { body } = await issue(base, { app: 'demo', uid: '441', username: 'john.doe', topic: 't1' });
      const token = (await (await fetch(`${base}/_launch/${body.code}?format=json`)).json()).token;
      const coded = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: `${COOKIE_NAME}=${token}` } })).json();
      assert.equal(coded.viewer.uid, 441);
      assert.equal(coded.viewer.username, 'john.doe');
      assert.equal(coded.viewer.id, silent.viewer.id, 'both entries still agree on the pseudonym');
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('a missing or non-numeric identity publishes null instead of a guess', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 441, expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base }) => {
      const silent = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } })).json();
      assert.ok('username' in silent.viewer, 'the field is part of the shape, not optional by omission');
      assert.equal(silent.viewer.username, null, 'a platform that sends no name must not break the exchange');
      assert.equal(silent.viewer.uid, 441);

      const { body } = await issue(base, { app: 'demo', uid: 'u1', username: 'saturday' });
      const token = (await (await fetch(`${base}/_launch/${body.code}?format=json`)).json()).token;
      const viewer = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: `${COOKIE_NAME}=${token}` } })).json();
      assert.equal(viewer.viewer.uid, null, 'a subject that is not a number publishes null');
      assert.equal(viewer.viewer.username, 'saturday');
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('a platform uid of the wrong shape is refused, not minted into a viewer', async () => {
  const platform = await platformStub(platformBody({ authenticated: true, uid: 'u1', expires_at: PLATFORM_EXPIRES }));
  try {
    await withServer(async ({ base }) => {
      const viewer = await (await fetch(`${base}/_gateway/me?app=demo`, { headers: { Cookie: PLATFORM_COOKIE } })).json();
      assert.deepEqual(viewer, GUEST, 'the platform is the only authority on the shape of its own uid');
    }, { platformIdentityUrl: platform.url, fetchImpl: platform.fetch });
  } finally {
    await platform.close();
  }
});

test('a session minted before the account name existed still answers', () => {
  const store = new ViewerStore({ file: tmpState(), now: () => 1_700_000_000_000 });
  const session = store.redeemCode(store.issueCode({ app: 'demo', uid: '441' }).code);
  // A record written by the previous release carries only the pseudonym.
  delete store.state.sessions[session.token].uid;
  delete store.state.sessions[session.token].username;
  const viewer = store.viewerRecord(session.token, 'demo');
  assert.equal(viewer.authenticated, true);
  assert.match(viewer.viewer.id, /^ap_[A-Za-z0-9_-]{22}$/);
  assert.equal(viewer.viewer.uid, null);
  assert.equal(viewer.viewer.username, null);
  assert.equal(viewer.topic_id, null);
});

test('a handshake list is validated like every other outbound URL', () => {
  const plain = { config: CONFIG, store: new ViewerStore({ file: tmpState() }), controlToken: CONTROL_TOKEN };
  for (const handshakeUrls of [['http://app.example.cc/artifact-auth.html'], ['https://app.example.cc'], ['https://app.example.cc/x?y=1'], [42]]) {
    assert.throws(() => createControlPlane({ ...plain, handshakeUrls }), `handshake list must be rejected: ${handshakeUrls}`);
  }
  assert.ok(createControlPlane({ ...plain, handshakeUrls: [] }), 'an empty list falls back to the single handshake URL');
});

// --- Application registration ------------------------------------------------
//
// Publishing used to be an edit to the gateway host's own config file by whoever
// owned that machine. These tests drive the interface that replaces it: a
// control-token call that picks the port, persists the application and makes it
// visible everywhere at once. Every test that writes runs against a real config
// file, because re-reading that file is the whole mechanism.

// A fresh copy per test: a registration must not leak into the next test's port
// space, and the assertions compare the file before and after a refusal.
function registrationConfig(extraApps = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cag-config-'));
  const file = path.join(dir, 'gateway.json');
  const content = { ...CONFIG, apps: [...CONFIG.apps.map(app => ({ ...app })), ...extraApps] };
  fs.writeFileSync(file, JSON.stringify(content, null, 2) + '\n', { mode: 0o600 });
  return { file, content, configPath: file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

function registration(overrides = {}) {
  return { id: 'board', title: '我的看板', agent: '365', publicKey: 'ssh-ed25519 AAAABOARD board', ...overrides };
}

async function apps(base, { method = 'GET', path = '/_gateway/apps', body, token = CONTROL_TOKEN } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

test('registration requires the control token for every method', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    for (const call of [
      { method: 'GET' },
      { method: 'POST', body: registration() },
      { method: 'DELETE', path: '/_gateway/apps/demo' },
    ]) {
      const anonymous = await apps(base, { ...call, token: null });
      assert.equal(anonymous.status, 401, `${call.method} must refuse an anonymous caller`);
      const wrong = await apps(base, { ...call, token: 'x'.repeat(33) });
      assert.equal(wrong.status, 401, `${call.method} must refuse a wrong token`);
    }
    assert.equal((await apps(base, { method: 'PUT' })).status, 405);
    assert.deepEqual(config.read(), config.content, 'a refused caller must not touch the config');
  }, config);
});

test('a registration is assigned a port and answers with every public URL', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const first = await apps(base, { method: 'POST', body: registration({ localPort: 20000 }) });
    assert.equal(first.status, 201);
    assert.equal(first.body.status, 'registered');
    assert.equal(first.body.id, 'board');
    assert.equal(first.body.title, '我的看板');
    assert.equal(first.body.agent, '365');
    // The documented allocation: the first free port at or above 28201.
    assert.equal(first.body.remote_port, 28201);
    assert.deepEqual(first.body.urls, ['https://artifact.example.cc/board/', 'https://artifact.example.cn/board/']);
    assert.equal(first.body.url, first.body.urls[0], 'the single url is the first public domain');
    assert.equal(first.body.transport_url, 'wss://artifact.example.cc/_gateway/tunnel');
    assert.equal(first.body.local_port, 20000, 'the local port is echoed, not acted on');
    assert.equal(new Date(first.body.updated_at).toISOString(), first.body.updated_at);

    // The port belongs to the gateway: a caller-supplied one is ignored rather
    // than allowed to collide with a running tunnel.
    const second = await apps(base, { method: 'POST', body: registration({ id: 'second', title: 'Second', publicKey: 'ssh-ed25519 AAAASECOND second', remotePort: 28191 }) });
    assert.equal(second.status, 201);
    assert.equal(second.body.remote_port, 28202);

    const onDisk = config.read();
    assert.deepEqual(onDisk.apps.map(app => app.id), ['demo', 'other', 'board', 'second']);
    // The entry carries its own timestamp, so it is asserted separately from the
    // fields a registration is allowed to choose.
    const { updatedAt, ...storedBoard } = onDisk.apps[2];
    assert.deepEqual(storedBoard, { id: 'board', title: '我的看板', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board', localPort: 20000 });
    assert.equal(new Date(updatedAt).toISOString(), updatedAt, 'the stored entry stamps its own time');
    assert.equal(fs.statSync(config.configPath).mode & 0o777, 0o600, 'the config keeps its mode');
  }, config);
});

test('an application without an owner is refused', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const missing = await apps(base, { method: 'POST', body: registration({ agent: undefined }) });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error, 'agent_required');
    for (const agent of ['', null, 0, '0', 'bot', -1]) {
      const res = await apps(base, { method: 'POST', body: registration({ agent }) });
      assert.equal(res.status, 400, `agent ${JSON.stringify(agent)} must be refused`);
    }
    assert.deepEqual(config.read(), config.content, 'not one refused registration may be persisted');
  }, config);
});

test('an application cannot be registered as private without an owner', async () => {
  // A private entry with no owner cannot be enforced. It would vanish from the
  // public directory while staying reachable by URL - the reader would take it
  // for protected - so registration refuses it instead of storing that shape.
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const anonymous = await apps(base, { method: 'POST', body: registration({ visibility: 'private' }) });
    assert.equal(anonymous.status, 400);
    assert.equal(anonymous.body.error, 'owner_required_for_private');
    assert.deepEqual(config.read(), config.content, 'the refused entry must not be persisted');

    // An existing owner is enough: an update need not resend it, which is what
    // keeps a later publish from accidentally turning private into public.
    const owned = await apps(base, { method: 'POST', body: registration({ ownerUid: '994', visibility: 'private' }) });
    assert.equal(owned.status, 201);
    assert.equal(owned.body.owner_uid, '994');
    assert.equal(owned.body.visibility, 'private');
    const republished = await apps(base, { method: 'POST', body: registration({ title: '改名', visibility: 'private' }) });
    assert.equal(republished.status, 201, 'the recorded owner is inherited');
    assert.equal(config.read().apps.find(app => app.id === 'board').ownerUid, '994');

    // The same refusal applies when an existing legacy entry is switched to
    // private: there is still no owner to compare a session against.
    const legacy = await apps(base, { method: 'POST', body: registration({ id: 'other', agent: '365', visibility: 'private', publicKey: 'ssh-ed25519 AAAAOTHER2 other' }) });
    assert.equal(legacy.status, 400);
    assert.equal(legacy.body.error, 'owner_required_for_private');
  }, config);
});

test('every registration passes through the renderer', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const rejected = [
      ['malformed id', registration({ id: 'Bad Id' })],
      ['empty id', registration({ id: '' })],
      ['uppercase id', registration({ id: 'Board' })],
      ['over-long id', registration({ id: `b${'x'.repeat(48)}` })],
      ['missing key', registration({ publicKey: undefined })],
      ['non ed25519 key', registration({ publicKey: 'ssh-rsa AAAABOARD board' })],
      ['truncated key', registration({ publicKey: 'ssh-ed25519' })],
      ['key with a newline', registration({ publicKey: 'ssh-ed25519 AAAABOARD\nboard' })],
      ['key of another application', registration({ publicKey: 'ssh-ed25519 AAAATEST demo' })],
      ['over-long title', registration({ title: 'x'.repeat(61) })],
      ['unprivileged local port', registration({ localPort: 80 })],
      ['non numeric local port', registration({ localPort: '20000' })],
    ];
    for (const [label, body] of rejected) {
      const res = await apps(base, { method: 'POST', body });
      assert.equal(res.status, 400, `${label} must be refused`);
      assert.ok(res.body.message, `${label} must report the renderer's reason`);
      assert.ok(!JSON.stringify(res.body).includes('publicHosts'), 'a failure must not echo the config back');
    }
    assert.equal((await apps(base, { method: 'POST', body: 'not json' })).body.error, 'invalid_json');
    assert.equal((await apps(base, { method: 'POST', body: '[1,2]' })).status, 400);
    assert.deepEqual(config.read(), config.content, 'nothing that failed validation may be persisted');
  }, config);
});

test('re-registering an application keeps its remote port and its title', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const first = await apps(base, { method: 'POST', body: registration() });
    const again = await apps(base, { method: 'POST', body: registration({ publicKey: 'ssh-ed25519 AAAAROTATED board', localPort: 20011 }) });
    assert.equal(again.status, 201);
    assert.equal(again.body.status, 'updated');
    assert.equal(again.body.remote_port, first.body.remote_port, 'a running tunnel must not be moved');

    const retitled = await apps(base, { method: 'POST', body: registration({ title: undefined, publicKey: 'ssh-ed25519 AAAALATER board' }) });
    assert.equal(retitled.body.title, '我的看板', 'a caller that sends no title cannot rename the sidebar entry');

    const stored = config.read().apps.filter(app => app.id === 'board');
    assert.equal(stored.length, 1, 'an update replaces the entry instead of adding one');
    const { updatedAt: restamped, ...restoredBoard } = stored[0];
    assert.deepEqual(restoredBoard, { id: 'board', title: '我的看板', agent: '365', remotePort: first.body.remote_port, publicKey: 'ssh-ed25519 AAAALATER board', localPort: 20011 });
    assert.equal(new Date(restamped).toISOString(), restamped, 'an update restamps the entry');
  }, config);
});

test('the list reports each application\'s own time, not the config file\'s', () => {
  // One config file holds every application, so its mtime changes whenever any
  // one of them is published. Reporting that as every entry's time made a single
  // publish look like it had touched all of them — the sidebar showed every
  // application as just-updated. An entry that predates stamping has no time of
  // its own, so it reports none and the sidebar omits the line.
  const stamped = { ...CONFIG, apps: [
    { id: 'demo', remotePort: 28191, publicKey: 'ssh-ed25519 AAAATEST demo', title: '演示应用', updatedAt: '2026-09-17T00:00:00.000Z' },
    { id: 'other', remotePort: 28192, publicKey: 'ssh-ed25519 AAAATEST2 other' },
  ] };
  const apps = buildAppList(stamped, { updatedAt: '2026-10-20T00:00:00.000Z' });
  assert.equal(apps[0].updated_at, '2026-09-17T00:00:00.000Z', 'an entry that carries its own time answers with it');
  assert.equal(apps[1].updated_at, null, 'an entry without one reports no time instead of inheriting the file time');

  // The file is read directly, so a hand edit can put anything in the field; a
  // value that does not parse must fall back rather than render as an invalid
  // date in the sidebar.
  const broken = { ...CONFIG, apps: [
    { id: 'demo', remotePort: 28191, publicKey: 'ssh-ed25519 AAAATEST demo', updatedAt: 'not a date' },
    { id: 'other', remotePort: 28192, publicKey: 'ssh-ed25519 AAAATEST2 other', updatedAt: '   ' },
  ] };
  for (const app of buildAppList(broken, { updatedAt: '2026-10-20T00:00:00.000Z' })) {
    assert.equal(app.updated_at, null, 'an unusable stamp reports nothing instead of leaking or borrowing the file time');
  }
});

test('registration cannot enable runtime and preserves operator-owned annotation opt-in', async () => {
  const config = registrationConfig();
  config.content.annotationRuntime = { enabled: true, directory: '/opt/cag/runtime', parentOrigins: ['https://app.example.cc'] };
  fs.writeFileSync(config.file, JSON.stringify(config.content));
  await withServer(async ({ base }) => {
    const first = await apps(base, { method: 'POST', body: registration({ annotations: true }) });
    assert.equal(first.status, 201);
    assert.equal(config.read().apps.find(app => app.id === 'board').annotations, undefined, 'API caller cannot opt itself in');
    const approved = config.read();
    approved.apps.find(app => app.id === 'board').annotations = true;
    fs.writeFileSync(config.file, JSON.stringify(approved));
    const update = await apps(base, { method: 'POST', body: registration({ title: 'Updated', annotations: false }) });
    assert.equal(update.status, 201);
    assert.equal(config.read().apps.find(app => app.id === 'board').annotations, true);
    assert.deepEqual(config.read().annotationRuntime, config.content.annotationRuntime);
    assert.ok(renderGateway(config.read()).locations.includes('sub_filter'));
  }, config);
});

test('new registrations inherit the operator runtime default without owning the flag', async () => {
  const config = registrationConfig();
  config.content.annotationRuntime = { enabled: true, defaultEnabled: true, directory: '/opt/cag/runtime', parentOrigins: ['https://app.example.cc'] };
  fs.writeFileSync(config.file, JSON.stringify(config.content));
  await withServer(async ({ base }) => {
    const first = await apps(base, { method: 'POST', body: registration({ annotations: false }) });
    assert.equal(first.status, 201);
    const stored = config.read();
    assert.equal(stored.apps.find(app => app.id === 'board').annotations, undefined);
    assert.ok(renderGateway(stored).locations.split('location ^~ /board/')[1].includes('sub_filter'));
    stored.apps.find(app => app.id === 'board').annotations = false;
    fs.writeFileSync(config.file, JSON.stringify(stored));
    await apps(base, { method: 'POST', body: registration({ annotations: true }) });
    assert.equal(config.read().apps.find(app => app.id === 'board').annotations, false);
    assert.ok(!renderGateway(config.read()).locations.split('location ^~ /board/')[1].includes('sub_filter'));
  }, config);
});

test('an application cannot be taken over by re-registering its id', async () => {
  // An update replaces the entry by id, so a caller that skipped its own
  // ownership check could otherwise move another account's application — and the
  // public key, and the port its connector forwards — onto itself.
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const mine = await apps(base, { method: 'POST', body: registration({ id: 'taken', agent: '365', publicKey: 'ssh-ed25519 AAAAOWNER taken' }) });
    assert.equal(mine.status, 201);

    const stolen = await apps(base, { method: 'POST', body: registration({ id: 'taken', agent: '999', publicKey: 'ssh-ed25519 AAAATHIEF taken' }) });
    assert.equal(stolen.status, 409);
    assert.equal(stolen.body.error, 'agent_mismatch');

    // An application that declares no owner is not up for grabs either.
    const orphan = await apps(base, { method: 'POST', body: registration({ id: 'other', agent: '999', publicKey: 'ssh-ed25519 AAAAORPHAN other' }) });
    assert.equal(orphan.status, 409);

    // Untouched: same owner, same key, same port.
    const stored = config.read().apps.filter(app => app.id === 'taken');
    assert.equal(stored.length, 1);
    assert.equal(stored[0].agent, '365');
    assert.equal(stored[0].publicKey, 'ssh-ed25519 AAAAOWNER taken');
    assert.equal(stored[0].remotePort, mine.body.remote_port);

    // The owner can still update, and still keeps the port.
    const again = await apps(base, { method: 'POST', body: registration({ id: 'taken', agent: '365', publicKey: 'ssh-ed25519 AAAAROTATED taken' }) });
    assert.equal(again.status, 201);
    assert.equal(again.body.status, 'updated');
    assert.equal(again.body.remote_port, mine.body.remote_port);
  }, config);
});

test('a new application is visible to every route at once', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    const created = await apps(base, { method: 'POST', body: registration() });
    assert.equal(created.status, 201);

    const listed = await apps(base);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.apps.map(app => app.id), ['demo', 'other', 'board']);
    const board = listed.body.apps.find(app => app.id === 'board');
    assert.equal(board.remote_port, created.body.remote_port);
    assert.equal(board.agent, '365');
    assert.deepEqual(board.urls, created.body.urls);
    assert.ok(!('publicKey' in board), 'the inventory never reads the public key back');
    assert.ok(!JSON.stringify(listed.body).includes('AAAABOARD'));

    const sidebar = await (await fetch(`${base}/api/apps`)).json();
    assert.deepEqual(sidebar.apps.map(app => app.id), ['demo', 'other', 'board']);
    assert.equal(sidebar.apps[2].url, 'https://artifact.example.cc/board/');

    // `known` was recomputed with the same snapshot, so the identity routes
    // stopped answering 404 for the application that just appeared.
    const me = await fetch(`${base}/_gateway/me?app=board`);
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), { contract: VIEWER_CONTRACT, authenticated: false, viewer: null, app_id: 'board', topic_id: null, expires_at: null });

    const { body } = await issue(base, { app: 'board', uid: 'u1' });
    assert.equal((await fetch(`${body.launch_url.replace('https://artifact.example.cc', base)}`, { redirect: 'manual' })).status, 302);
    assert.equal((await fetch(`${base}/_auth/declined?app=board`)).status, 200);
  }, config);
});

test('the production inventory reports each application\'s own time', async () => {
  // The sidebar reads this route (`/_gateway/apps` -> registeredApp), not
  // `/api/apps`, so the per-entry stamp has to be asserted here too. Reverting
  // registeredApp to the config file's timestamp would leave every sidebar entry
  // comparing equal and the recency sort meaningless, while the `/api/apps` test
  // above would still pass — that is the gap this covers.
  const stamped = {
    id: 'stamped',
    remotePort: 28193,
    publicKey: 'ssh-ed25519 AAAASTAMPED stamped',
    title: '带时间戳',
    // A fixed past date, so the assertion cannot depend on how fast the test ran.
    updatedAt: '2026-09-17T00:00:00.000Z',
  };
  const config = registrationConfig([stamped]);
  await withServer(async ({ base }) => {
    const listed = await apps(base);
    assert.equal(listed.status, 200);
    const byId = new Map(listed.body.apps.map(app => [app.id, app]));
    assert.equal(byId.get('stamped').updated_at, '2026-09-17T00:00:00.000Z', 'an entry that carries its own time answers with it');
    // `demo` predates entries being stamped, so it has no time of its own. It must
    // report none: the config file's mtime changes on every publish by anyone, so
    // borrowing it is what made one publish look like it touched every entry.
    assert.equal(byId.get('demo').updated_at, null, 'an unstamped entry reports no time rather than the shared file time');
  }, config);
});

test('two registrations in flight both persist', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    // Port checks yield, so the mutation queue must keep both registrations
    // rather than letting them read and overwrite the same config snapshot.
    const [one, two] = await Promise.all([
      apps(base, { method: 'POST', body: registration({ id: 'alpha', publicKey: 'ssh-ed25519 AAAAALPHA alpha' }) }),
      apps(base, { method: 'POST', body: registration({ id: 'beta', publicKey: 'ssh-ed25519 AAAABETA beta' }) }),
    ]);
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    assert.deepEqual(config.read().apps.map(app => app.id), ['demo', 'other', 'alpha', 'beta']);
    assert.notEqual(one.body.remote_port, two.body.remote_port);
  }, config);
});

test('an application can be unregistered, but not the last one', async () => {
  const config = registrationConfig();
  await withServer(async ({ base }) => {
    await apps(base, { method: 'POST', body: registration() });
    const removed = await apps(base, { method: 'DELETE', path: '/_gateway/apps/board' });
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body, { status: 'removed', id: 'board' });
    assert.deepEqual(config.read().apps.map(app => app.id), ['demo', 'other']);
    assert.equal((await fetch(`${base}/_gateway/me?app=board`)).status, 404, 'the routes forget it immediately');
    assert.equal((await apps(base)).body.apps.length, 2);

    assert.equal((await apps(base, { method: 'DELETE', path: '/_gateway/apps/board' })).status, 404, 'removing twice is a 404');
    assert.equal((await apps(base, { method: 'DELETE', path: '/_gateway/apps/ghost' })).status, 404, 'an unknown id is a 404');
    assert.equal((await apps(base, { method: 'GET', path: '/_gateway/apps/board' })).status, 405);

    assert.equal((await apps(base, { method: 'DELETE', path: '/_gateway/apps/demo' })).status, 200);
    const last = await apps(base, { method: 'DELETE', path: '/_gateway/apps/other' });
    assert.equal(last.status, 409, 'an empty application list cannot be rendered');
    assert.equal(last.body.error, 'last_application');
    assert.deepEqual(config.read().apps.map(app => app.id), ['other']);
  }, config);
});

test('an exhausted port range is reported instead of reused', async () => {
  // A one-port range that is already taken: the allocation must fail loudly
  // rather than hand out a port a running tunnel is using.
  const config = registrationConfig([{ id: 'taken', remotePort: 28200, publicKey: 'ssh-ed25519 AAAATAKEN taken', agent: '365' }]);
  await withServer(async ({ base }) => {
    const res = await apps(base, { method: 'POST', body: registration() });
    assert.equal(res.status, 409);
    assert.equal(res.body.error, 'no_free_remote_port');
    assert.match(res.body.message, /28200 and 28200/);
    assert.deepEqual(config.read(), config.content);
  }, { configPath: config.configPath, remotePortBase: 28200, remotePortCeiling: 28200 });
});

test('registration skips an orphaned listener that is absent from the config', async () => {
  const orphan = net.createServer();
  await new Promise(resolve => orphan.listen(0, '127.0.0.1', resolve));
  const occupied = orphan.address().port;
  const config = registrationConfig();
  try {
    await withServer(async ({ base }) => {
      const result = await apps(base, { method: 'POST', body: registration() });
      assert.equal(result.status, 409, 'an unregistered listener must not be routed as the new application');
      assert.equal(result.body.error, 'no_free_remote_port');
      assert.deepEqual(config.read(), config.content);
    }, { ...config, remotePortBase: occupied, remotePortCeiling: occupied, portAvailable: remotePortAvailable });
  } finally {
    await new Promise(resolve => orphan.close(resolve));
  }
});

test('deleted application ports stay retired across restarts even after their listener closes', async () => {
  const orphan = net.createServer();
  await new Promise(resolve => orphan.listen(0, '127.0.0.1', resolve));
  const oldPort = orphan.address().port;
  const config = registrationConfig([{ ...registration(), remotePort: oldPort }]);
  const options = { ...config, remotePortBase: oldPort, remotePortCeiling: 65535 };
  try {
    await withServer(async ({ base }) => {
      assert.equal((await apps(base, { method: 'DELETE', path: '/_gateway/apps/board' })).status, 200);
      assert.deepEqual(config.read().retiredRemotePorts, [oldPort]);
      const replacement = await apps(base, { method: 'POST', body: registration({ id: 'replacement' }) });
      assert.equal(replacement.status, 201);
      assert.notEqual(replacement.body.remote_port, oldPort);
    }, options);
  } finally {
    await new Promise(resolve => orphan.close(resolve));
  }
  await withServer(async ({ base }) => {
    const replacement = await apps(base, { method: 'POST', body: registration({ id: 'board', publicKey: 'ssh-ed25519 AAAARESTARTED board' }) });
    assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
    assert.notEqual(replacement.body.remote_port, oldPort, 'reusing the id must not revive its old port');
    assert.deepEqual(config.read().retiredRemotePorts, [oldPort]);
  }, { ...options, config: config.read() });
});

test('port inspection errors refuse publication and do not block later mutations', async () => {
  const config = registrationConfig();
  let fail = true;
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration() });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'port_allocation_unavailable');
    assert.deepEqual(config.read(), config.content);
    fail = false;
    assert.equal((await apps(base, { method: 'POST', body: registration() })).status, 201);
  }, { ...config, portAvailable: async () => { if (fail) throw new Error('socket inspection failed'); return true; } });
});

test('an update preserves its live port without trying to allocate it again', async () => {
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration({ title: 'New title' }) });
    assert.equal(result.status, 201);
    assert.equal(result.body.remote_port, original.remotePort);
    assert.equal(result.body.title, 'New title');
  }, { ...config, portAvailable: async () => { throw new Error('must not inspect an existing application port'); } });
});

test('a delete queued during port inspection cannot be undone by a stale registration snapshot', async () => {
  const config = registrationConfig();
  let inspected, release;
  const inspecting = new Promise(resolve => { inspected = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  await withServer(async ({ base, server }) => {
    const publishing = apps(base, { method: 'POST', body: registration() });
    await inspecting;
    const receivedDelete = new Promise(resolve => server.on('request', req => { if (req.method === 'DELETE') resolve(); }));
    const deleting = apps(base, { method: 'DELETE', path: '/_gateway/apps/other' });
    await receivedDelete;
    release();
    assert.equal((await publishing).status, 201);
    assert.equal((await deleting).status, 200);
    assert.deepEqual(config.read().apps.map(app => app.id), ['demo', 'board']);
    assert.deepEqual(config.read().retiredRemotePorts, [28192]);
  }, { ...config, portAvailable: async () => { inspected(); await gate; return true; } });
});

test('a config change during port inspection is re-read before publishing', async () => {
  const config = registrationConfig();
  let changed = false;
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration() });
    assert.equal(result.status, 201);
    assert.equal(result.body.remote_port, 28202);
    assert.equal(config.read().apps[1].title, 'Changed by the operator');
    assert.deepEqual(config.read().retiredRemotePorts, [28201]);
  }, { ...config, portAvailable: async () => {
    if (!changed) {
      changed = true;
      const next = config.read();
      next.apps[1].title = 'Changed by the operator';
      next.retiredRemotePorts = [28201];
      fs.writeFileSync(config.file, JSON.stringify(next));
    }
    return true;
  } });
});

test('registration is unavailable without a config file to write', async () => {
  await withServer(async ({ base }) => {
    assert.equal((await apps(base)).status, 200, 'the inventory still answers from the loaded config');
    for (const call of [{ method: 'POST', body: registration() }, { method: 'DELETE', path: '/_gateway/apps/demo' }]) {
      const res = await apps(base, call);
      assert.equal(res.status, 503);
      assert.equal(res.body.error, 'registration_unavailable');
    }
  });
});


// ---------------------------------------------------------------- identity
//
// What these cover: a port number says where traffic goes, never who answers.
// Before this, a port serving somebody else's application answered 200, so
// every reachability check called it healthy and the sidebar offered it as
// normal. The identity document is the only thing that makes that visible.

async function withApplication(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(server.address().port, server);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function servesIdentity(appId, page = '<title>some page</title>') {
  return (req, res) => {
    if (req.url === APP_IDENTITY_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ contract: APP_IDENTITY_CONTRACT, app_id: appId }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page);
  };
}

test('a port that answers as a different application is a mismatch, not online', async () => {
  await withApplication(servesIdentity('hr-portal'), async port => {
    const asOther = await createStatusProbe().probeAll([{ id: 'report-pa-project', remotePort: port }]);
    assert.equal(asOther.get('report-pa-project'), 'mismatch');
    // The same port is correct for the application that actually owns it.
    const asOwn = await createStatusProbe().probeAll([{ id: 'hr-portal', remotePort: port }]);
    assert.equal(asOwn.get('hr-portal'), 'online');
  });
});

test('a port that makes no claim stays "online", so existing applications are unaffected', async () => {
  // Everything published before the contract answers exactly like this. If this
  // test ever flips, deploying the check would relabel the whole fleet.
  await withApplication((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<title>legacy application</title>');
  }, async port => {
    const statuses = await createStatusProbe().probeAll([{ id: 'report-pa-project', remotePort: port }]);
    assert.equal(statuses.get('report-pa-project'), 'online');
  });
});

test('an unreachable port is still offline, identity or not', async () => {
  assert.equal(await probeApplication(1, { timeoutMs: 300 }), 'offline');
  const statuses = await createStatusProbe().probeAll([{ id: 'demo', remotePort: 1 }]);
  assert.equal(statuses.get('demo'), 'offline');
});

// ------------------------------------------------- identity must not starve the list
//
// These exist because the first version of this change asked reachability and
// identity inside one slot and under one budget, and 141 applications then pushed
// each other past the whole-list deadline: every entry came back `unknown` and the
// sidebar read "unknown" for the entire fleet.

test('a slow identity document cannot turn the fleet into unknowns', async () => {
  const apps = Array.from({ length: 141 }, (_, i) => ({ id: `app-${i}`, remotePort: 30000 + i }));
  let identityCalls = 0;
  const probe = createStatusProbe({
    probe: async () => 'online',
    identity: async () => {
      identityCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 300));
      return { state: 'absent' };
    },
    cacheMs: 0,
  });
  const started = Date.now();
  const statuses = await probe.probeAll(apps);
  const counts = {};
  for (const value of statuses.values()) counts[value] = (counts[value] || 0) + 1;

  assert.equal(counts.online, 141, `every application stayed online: ${JSON.stringify(counts)}`);
  assert.equal(counts.unknown, undefined);
  // The identity pass is capped by its own budget, so the caller is never held
  // for the sum of every application's identity latency.
  assert.ok(Date.now() - started < 1500, `list answered in ${Date.now() - started}ms`);
  assert.ok(identityCalls > 0, 'identity was still consulted');
});

test('the concurrency gate keeps its full width across refreshes', async () => {
  // Regression: an earlier version kept a `held` flag per gate and consulted it
  // in release. One gate serves many holders, so the first release cleared the
  // flag and every other holder's release returned early without decrementing
  // the count. The count only rose, and from the second refresh onward the probe
  // ran one application at a time — the same whole-list timeout the two passes
  // were meant to avoid, arrived at by a different route and never recovered.
  const apps = Array.from({ length: 40 }, (_, i) => ({ id: `app-${i}`, remotePort: 30000 + i }));
  let live = 0;
  let peak = 0;
  const probe = createStatusProbe({
    cacheMs: 0,
    probe: async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise(resolve => setTimeout(resolve, 5));
      live -= 1;
      return 'online';
    },
    identity: async () => ({ state: 'absent' }),
  });

  const peaks = [];
  for (let round = 1; round <= 3; round += 1) {
    peak = 0;
    await probe.probeAll(apps);
    peaks.push(peak);
  }
  // Width is what the deadline depends on: 40 applications at 5ms each fit in a
  // single budget only while the gate runs wide. A leaking count shows up as a
  // collapsing peak on the second round, not on the first.
  assert.deepEqual(peaks, [8, 8, 8], `gate width collapsed: ${JSON.stringify(peaks)}`);
});

test('a complete "no document" answer is cached, so a refresh does not re-ask the fleet', async () => {
  // The fleet-wide case: every application predates the contract and answers 404
  // once. Re-asking all of them on every sidebar refresh is a permanent cost paid
  // for an answer that has not changed — measured at 141 requests per refresh
  // before this was cached.
  const apps = Array.from({ length: 20 }, (_, i) => ({ id: `app-${i}`, remotePort: 30000 + i }));
  let identityCalls = 0;
  const probe = createStatusProbe({
    probe: async () => 'online',
    identity: async () => { identityCalls += 1; return { state: 'absent' }; },
    cacheMs: 0,
  });

  identityCalls = 0;
  await probe.probeAll(apps);
  const firstRound = identityCalls;
  await probe.probeAll(apps);
  await probe.probeAll(apps);

  assert.equal(firstRound, 20, 'the first round asks once per application');
  assert.equal(identityCalls, 20, `later rounds must read the cache, got ${identityCalls} total`);
});

test('an answer that never arrived is not cached, so the next refresh asks again', async () => {
  // 'unusable' means nothing answered or the answer was cut short. That is a fact
  // about the moment, not about the application — remembering it would silently
  // skip the check for an application whose document was merely slow once.
  const apps = [{ id: 'slow', remotePort: 28191 }];
  let identityCalls = 0;
  const probe = createStatusProbe({
    probe: async () => 'online',
    identity: async () => { identityCalls += 1; return { state: 'unusable' }; },
    cacheMs: 0,
  });

  await probe.probeAll(apps);
  await probe.probeAll(apps);
  await probe.probeAll(apps);

  assert.equal(identityCalls, 3, `an unsettled answer must be retried, got ${identityCalls}`);
});

test('an answer with no recognised state is not cached', async () => {
  // The cache predicate names the states it trusts rather than excluding the ones
  // it does not. This is the case that difference exists for: an identity reader
  // that answers something the contract does not define (`null`, a missing
  // `state`, a future state nobody taught the probe about) must not be remembered
  // as a settled fact — that would skip the check for a whole window on the
  // strength of an answer nobody understood.
  for (const odd of [null, undefined, {}, { state: 'something-new' }]) {
    let identityCalls = 0;
    const probe = createStatusProbe({
      probe: async () => 'online',
      identity: async () => { identityCalls += 1; return odd; },
      cacheMs: 0,
    });
    await probe.probeAll([{ id: 'demo', remotePort: 28191 }]);
    await probe.probeAll([{ id: 'demo', remotePort: 28191 }]);
    assert.equal(identityCalls, 2, `${JSON.stringify(odd)} must be asked again`);
  }
});

test('a claim is cached, and a mismatch keeps being reported from cache', async () => {
  const apps = [{ id: 'mine', remotePort: 28191 }];
  let identityCalls = 0;
  const probe = createStatusProbe({
    probe: async () => 'online',
    identity: async () => {
      identityCalls += 1;
      return { state: 'claimed', appId: 'somebody-else' };
    },
    cacheMs: 0,
  });

  assert.equal((await probe.probeAll(apps)).get('mine'), 'mismatch');
  assert.equal((await probe.probeAll(apps)).get('mine'), 'mismatch');
  assert.equal(identityCalls, 1, 'a settled claim is read from cache');
});

test('an identity read that throws cannot make a reachable application offline', async () => {
  // The reachability answer is the product; identity only refines it. A failure in
  // the refinement must not downgrade a working application.
  const probe = createStatusProbe({
    probe: async () => 'online',
    identity: async () => { throw new Error('socket exploded'); },
    cacheMs: 0,
  });
  const statuses = await probe.probeAll([{ id: 'demo', remotePort: 28191 }]);
  assert.equal(statuses.get('demo'), 'online');
});

test('identity is asked only about ports that answered', async () => {
  const asked = [];
  const probe = createStatusProbe({
    probe: async port => (port === 28191 ? 'online' : 'offline'),
    identity: async port => { asked.push(port); return { state: 'absent' }; },
    cacheMs: 0,
  });
  await probe.probeAll([
    { id: 'up', remotePort: 28191 },
    { id: 'down', remotePort: 28192 },
  ]);
  assert.deepEqual(asked, [28191], 'a port nobody answers on cannot be serving somebody else');
});

test('an update moves the application off a port that answers as somebody else', async () => {
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration({ title: 'New title' }) });
    assert.equal(result.status, 201);
    // The mapping was wrong, so it must not be kept: this is the only path that
    // repairs an application that has been serving the wrong content since
    // before ports were checked on the way out.
    assert.notEqual(result.body.remote_port, original.remotePort);
    assert.equal(result.body.title, 'New title');
  }, {
    ...config,
    readAppIdentity: async port => (port === 28201
      ? { state: 'claimed', appId: 'somebody-else' }
      : { state: 'unusable' }),
  });
  // The port we walked away from must never be handed out again: an old session
  // may still hold it, which is the same reason a deleted application's port is
  // retired.
  assert.deepEqual(config.read().retiredRemotePorts, [original.remotePort]);
});

test('an update keeps its port when nothing claims it', async () => {
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration({ title: 'New title' }) });
    assert.equal(result.status, 201);
    assert.equal(result.body.remote_port, original.remotePort);
  }, { ...config, readAppIdentity: async () => ({ state: 'unusable' }) });
  assert.equal(config.read().retiredRemotePorts, undefined, 'nothing to retire when the lease still stands');
});

test('an update keeps its port when the port claims this very application', async () => {
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration({ title: 'New title' }) });
    assert.equal(result.status, 201);
    assert.equal(result.body.remote_port, original.remotePort);
  }, {
    ...config,
    readAppIdentity: async () => ({ state: 'claimed', appId: 'board' }),
  });
});

test('an inspection that throws does not move a working application', async () => {
  // A socket error while inspecting is not evidence that the port is wrong.
  // Churning the port there would break a working tunnel for an unrelated
  // failure, which is the opposite of what this check is for.
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    const result = await apps(base, { method: 'POST', body: registration({ title: 'New title' }) });
    assert.equal(result.status, 201);
    assert.equal(result.body.remote_port, original.remotePort);
  }, {
    ...config,
    readAppIdentity: async () => { throw new Error('socket exploded'); },
  });
});

test('a registration still never moves an existing application for no reason', async () => {
  // The inverse guard: the lease check must not become a reason to reallocate on
  // every publish. With no claim there is nothing to react to.
  const original = { id: 'board', title: 'Old title', agent: '365', remotePort: 28201, publicKey: 'ssh-ed25519 AAAABOARD board' };
  const config = registrationConfig([original]);
  await withServer(async ({ base }) => {
    for (const title of ['A', 'B', 'C']) {
      const result = await apps(base, { method: 'POST', body: registration({ title }) });
      assert.equal(result.status, 201);
      assert.equal(result.body.remote_port, original.remotePort, `publish ${title} kept the port`);
    }
  }, { ...config, readAppIdentity: async () => ({ state: 'absent' }) });
});

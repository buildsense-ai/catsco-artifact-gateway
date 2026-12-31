import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TUNNEL_MAX_CONNECTIONS, ownerUid, sshArgs, validateConnector, visibility } from '../src/config.mjs';
import { renderGateway, defaultMaxBody } from '../src/gateway-config.mjs';
const c = { appId: 'demo', user: 'cag', host: 'example.com', sshPort: 22443, remotePort: 28191, localPort: 20171, identityFile: '/key', knownHostsFile: '/known', statusFile: '/status' };
const g = { sshPort: 22443, user: 'cag', publicHosts: ['artifact.example.cc', 'artifact.example.cn'], hostKey: '/etc/cag/key', authorizedKeys: '/etc/cag/keys', apps: [{ id: 'demo', remotePort: 28191, publicKey: 'ssh-ed25519 AAAATEST demo' }] };
test('connector pins host and binds only loopback without a remote shell', () => {
  const args = sshArgs(c); for (const x of ['StrictHostKeyChecking=yes', 'ExitOnForwardFailure=yes', '-N', '-T', 'ForwardAgent=no', '127.0.0.1:28191:127.0.0.1:20171']) assert.ok(args.includes(x));
});
test('reject command injection and invalid ports', () => {
  for (const patch of [{ host: '-oProxyCommand=evil' }, { user: 'root\nPermitRootLogin yes' }, { localPort: 80 }, { remotePort: '28191' }, { identityFile: '/key\n' }]) assert.throws(() => validateConnector({ ...c, ...patch }));
});
test('connector records a declared owner and stays valid without one', () => {
  assert.equal(validateConnector({ ...c, agent: '365', title: '演示' }).agent, '365');
  assert.ok(validateConnector({ ...c }), 'a connector generated before ownership was recorded must keep working');
  for (const agent of ['bot', '0', '-1', 365.5, '', null]) assert.throws(() => validateConnector({ ...c, agent }));
  assert.throws(() => validateConnector({ ...c, title: ' ' }));
  assert.throws(() => validateConnector({ ...c, title: 'x'.repeat(61) }));
});
test('gateway validates application ownership', () => {
  assert.equal(renderGateway({ ...g, apps: [{ ...g.apps[0], agent: '365', title: '演示' }] }).locations.includes('location ^~ /demo/'), true);
  for (const agent of ['bot', '0', 0, '', 1.5]) assert.throws(() => renderGateway({ ...g, apps: [{ ...g.apps[0], agent }] }));
  assert.throws(() => renderGateway({ ...g, apps: [{ ...g.apps[0], title: '' }] }));
  assert.throws(() => renderGateway({ ...g, apps: [{ ...g.apps[0], title: 'x'.repeat(61) }] }));
  // Ownership is optional in the schema: an application without it renders, but
  // no bot-scoped caller will ever receive it.
  assert.ok(renderGateway({ ...g, apps: [{ ...g.apps[0] }] }).locations.includes('location ^~ /demo/'));
});
test('owner and visibility are validated as the platform declares them', () => {
  // The platform is the authority on ownership, so the gateway accepts the two
  // forms a JSON caller can send and normalizes to the decimal string the config
  // stores. Nothing here derives an owner from anything else.
  assert.equal(ownerUid('994'), '994');
  assert.equal(ownerUid(994), '994', 'a numeric caller is the same owner as a string one');
  for (const value of ['0', '-1', 'bot', '', ' 994', 1.5, null, undefined]) {
    assert.throws(() => ownerUid(value), `must reject ownerUid ${JSON.stringify(value)}`);
  }
  assert.equal(visibility('public'), 'public');
  assert.equal(visibility('private'), 'private');
  // An unknown visibility is refused instead of coerced: coercing it has a
  // fail-open direction, where a typo publishes what its owner closed.
  for (const value of ['PUBLIC', 'Private', 'secret', '', null, undefined, 1]) {
    assert.throws(() => visibility(value), `must reject visibility ${JSON.stringify(value)}`);
  }
  // A valid private entry still renders: visibility is enforced per request by
  // the guard route, not by refusing the configuration.
  assert.ok(renderGateway({ ...g, controlPort: 22445, apps: [{ ...g.apps[0], ownerUid: '994', visibility: 'private' }] }).locations.includes('location ^~ /demo/'));
  // The guard lives on the control port, so a private entry cannot be rendered
  // into a deployment that has none: there would be nothing to authorize it.
  assert.throws(() => renderGateway({ ...g, apps: [{ ...g.apps[0], ownerUid: '994', visibility: 'private' }] }), /control port/i);
});
test('each application declares its own request body ceiling, bounded by the gateway', () => {
  // Absent means the small default, so every application published before the
  // field existed keeps the limit it was published under.
  assert.ok(renderGateway(g).locations.includes(`client_max_body_size ${defaultMaxBody};`));
  const declared = renderGateway({ ...g, apps: [{ ...g.apps[0], maxBody: '256m' }] }).locations;
  assert.ok(declared.includes('client_max_body_size 256m;'));
  assert.ok(!declared.includes(`client_max_body_size ${defaultMaxBody};`));
  // The ceiling is the point of the field. nginx buffers a request body before
  // handing it over, so an unbounded declaration is how one application fills the
  // disk the gateway host shares with the platform.
  for (const maxBody of ['257m', '1g', '0', '', '1m;', '1M ', '10000000000000', 1024, '1x', ' 1m', '1m\n', -1, null]) {
    assert.throws(() => renderGateway({ ...g, apps: [{ ...g.apps[0], maxBody }] }), `must reject maxBody ${JSON.stringify(maxBody)}`);
  }
});
test('the rendered CSP lets an application serve its own page', () => {
  const line = renderGateway(g).locations.split('\n').find(l => l.includes('Content-Security-Policy'));
  // Loading one's own script file, showing an image, playing a video and running a
  // worker is the ordinary case for a published application; a policy missing these
  // directives blocks all four, which is how a working page turns into a blank one.
  //
  // `media-src` is listed separately from the rest because it is the one that was
  // missing: media has no directive of its own to fall back on other than
  // `default-src`, so `default-src 'none'` silently blocked every <video>/<audio>
  // while scripts, images and fonts kept working — a page that looked fine until
  // something tried to play.
  //
  // `frame-src` is the same failure one level up: frames fall back to `default-src`
  // too, so `default-src 'none'` silently blocked every <iframe>, including an
  // application showing a PDF it produced itself (an Office document converted to
  // PDF, a generated report). Allowing the frame is all the platform owes here;
  // producing the PDF stays the application's business.
  //
  // It is scoped to the application's own path rather than `'self'`. Every
  // application shares one origin (`/<id>/` is a path, not a host), so `'self'`
  // would also let one application frame — and, being same-origin, read — another
  // application's pages, including `/_gateway/me`. The path form matches the
  // application's own frames while keeping that boundary, exactly like
  // `connect-src` above.
  for (const directive of ["script-src 'self'", "style-src 'self'", "media-src 'self' blob:", "frame-src https://artifact.example.cc/demo/ https://artifact.example.cn/demo/ blob:", "img-src 'self' data: blob:", "font-src 'self' data:", "worker-src 'self' blob:", 'object-src']) assert.ok(line.includes(directive), directive);
  // ...while the directives that keep a hosted page from escaping its own origin
  // stay in place.
  for (const directive of ["default-src 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(line.includes(directive), directive);
});
test('WSS wrapper preserves SSH pinning and rejects proxy command injection', () => {
  const args = sshArgs({ ...c, transportUrl: 'wss://artifact.example.cc/_gateway/tunnel' });
  assert.ok(args.some(x => x.startsWith('ProxyCommand=')));
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  for (const transportUrl of ['ws://host/tunnel', "wss://host/tunnel'; evil", 'wss://host/%h']) assert.throws(() => sshArgs({ ...c, transportUrl }));
});
test('gateway denies shell, local forwards, passwords and root', () => {
  const r = renderGateway(g); for (const x of ['MaxSessions 0', 'MaxStartups 64:30:200', 'PermitOpen none', 'AllowTcpForwarding remote', 'PermitRootLogin no', 'PasswordAuthentication no', 'GatewayPorts no']) assert.ok(r.sshd.includes(x));
  assert.ok(r.authorizedKeys.includes('permitlisten="127.0.0.1:28191"'));
  assert.ok(r.locations.includes('proxy_pass http://127.0.0.1:28191'));
  assert.ok(r.locations.includes('proxy_buffering off'));
  assert.ok(r.sshd.includes('ListenAddress 127.0.0.1'));
});
test('the tunnel uses its own connection and burst budgets sized for multi-app hosts and shared NAT egress', () => {
  // One bot host or shared NAT egress maintains dozens of persistent tunnels
  // from one IP and reconnects them in a wave after sshd restarts. Sharing the
  // 50-connection bulk app zone and burst=10 request ceiling caused bot hosts
  // (and shared jump-host NAT IPs) to get 503'd while ws-gateway still had
  // plenty of global capacity.
  const lines = renderGateway(g).locations.split('\n');
  const blockOf = (header) => {
    const start = lines.findIndex(line => line.includes(header));
    assert.ok(start >= 0, `${header} must be rendered`);
    const end = lines.indexOf('}', start);
    assert.ok(end > start, `${header} must be a closed block`);
    return lines.slice(start, end + 1).join('\n');
  };
  const tunnelBlock = blockOf('location = /_gateway/tunnel');
  const appBlock = blockOf('location ^~ /demo/');
  const tunnelConn = tunnelBlock.match(/limit_conn (\w+) (\d+);/);
  const tunnelReq = tunnelBlock.match(/limit_req zone=(\w+) burst=(\d+)/);
  const appConn = appBlock.match(/limit_conn (\w+) (\d+);/);
  assert.equal(tunnelConn?.[1], 'cag_p0_tunnel_connections');
  assert.equal(tunnelConn?.[2], '160');
  assert.equal(tunnelReq?.[1], 'cag_p0_tunnel_requests');
  assert.equal(tunnelReq?.[2], '100');
  assert.equal(appConn?.[1], 'cag_p0_connections');
  assert.equal(appConn?.[2], '50');
  assert.ok(Number(tunnelConn[2]) >= Number(appConn[2]));
  assert.ok(Number(tunnelConn[2]) < DEFAULT_TUNNEL_MAX_CONNECTIONS, 'a single source IP must not be able to exhaust the global ws-gateway pool');
});

test('bulk application traffic cannot starve the endpoints that open an application', () => {
  // Every application route and every control-plane route used to share one
  // per-client budget. An application loading its own assets therefore spent the
  // allowance the browser needed for the launch that followed it, and the launch
  // came back 503 — the application could not be opened at all. Measured against
  // production before the split: one page load issued ~44 concurrent asset
  // requests, and the launch immediately after was refused.
  //
  // The same applies to connections: limit_conn_zone is one counter per client
  // shared by every location, so a bulk route admitting more connections than a
  // control-plane route lets a client spend the allowance its own identity
  // request needs. Both budgets must therefore be split, not just the request one.
  const r = renderGateway({ ...g, controlPort: 22445 });

  const definedZones = (directive) => r.nginx.split('\n')
    .filter((line) => line.startsWith(directive))
    .map((line) => line.match(/zone=(\w+):/)?.[1])
    .filter(Boolean);
  const requestZones = definedZones('limit_req_zone');
  const connectionZones = definedZones('limit_conn_zone');
  assert.ok(requestZones.includes('cag_p0_requests'), 'the bulk request zone must be defined');
  assert.ok(requestZones.includes('cag_p0_control'), 'the control request zone must be defined');
  assert.ok(requestZones.includes('cag_p0_tunnel_requests'), 'the tunnel request zone must be defined');
  assert.ok(connectionZones.includes('cag_p0_connections'), 'the bulk connection zone must be defined');
  assert.ok(connectionZones.includes('cag_p0_control_connections'), 'the control connection zone must be defined');
  assert.ok(connectionZones.includes('cag_p0_tunnel_connections'), 'the tunnel connection zone must be defined');

  // Blocks are matched on the rendered text, so a single-line control-plane
  // location and a multi-line application route are read the same way.
  const blockOf = (header) => {
    const pattern = new RegExp(`${header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([\\s\\S]*?)\\}`);
    const match = r.locations.match(pattern);
    assert.ok(match, `${header} must be rendered as a closed block`);
    return match[0];
  };
  const requestZoneOf = (block) => block.match(/limit_req zone=(\w+) burst=(\d+)/);
  const connectionZoneOf = (block) => block.match(/limit_conn (\w+) (\d+)/);

  // Every endpoint a browser must reach to open an application, and to stay
  // identified once it has: none of them may sit on the bulk budget.
  const controlLocations = [
    'location = /api/apps',
    'location = /_gateway/health',
    'location = /_gateway/me',
    'location = /_gateway/codes',
    'location ^~ /_gateway/apps',
    'location ^~ /_auth/',
    'location ^~ /_launch/',
  ];
  for (const header of controlLocations) {
    const block = blockOf(header);
    assert.equal(requestZoneOf(block)?.[1], 'cag_p0_control', `${header} must use the control request budget`);
    const connection = connectionZoneOf(block);
    if (connection) {
      assert.equal(connection[1], 'cag_p0_control_connections', `${header} must use the control connection budget`);
    }
  }

  // Bulk traffic keeps its own budget.
  const application = blockOf('location ^~ /demo/');
  assert.equal(requestZoneOf(application)?.[1], 'cag_p0_requests', 'application content must use the bulk request budget');
  assert.equal(connectionZoneOf(application)?.[1], 'cag_p0_connections', 'application content must use the bulk connection budget');

  // Tunnel transports have their own dedicated budget so neither bulk app
  // requests nor control-plane requests share counters with persistent tunnels.
  const tunnel = blockOf('location = /_gateway/tunnel');
  assert.equal(requestZoneOf(tunnel)?.[1], 'cag_p0_tunnel_requests', 'the tunnel must use its dedicated request budget');
  assert.equal(connectionZoneOf(tunnel)?.[1], 'cag_p0_tunnel_connections', 'the tunnel must use its dedicated connection budget');

  // A control-plane ceiling below the bulk one reintroduces the same starvation
  // in the connection dimension, so the control ceiling must not be the smaller.
  const applicationConnections = Number(connectionZoneOf(application)?.[2]);
  for (const header of controlLocations) {
    const connection = connectionZoneOf(blockOf(header));
    if (!connection) continue;
    assert.ok(Number(connection[2]) >= applicationConnections,
      `${header} must not admit fewer connections than a bulk route`);
  }

  // The bulk burst has to hold a real page load, not a token one.
  assert.ok(Number(requestZoneOf(application)?.[2]) >= 44, 'the bulk burst must hold a real page load');
});

test('reject duplicate routes and configuration injection', () => {
  assert.throws(() => renderGateway({ ...g, apps: [g.apps[0], g.apps[0]] }));
  assert.throws(() => renderGateway({ ...g, hostKey: '/etc/cert;evil' }));
  assert.throws(() => renderGateway({ ...g, apps: [g.apps[0], { ...g.apps[0], id: 'other', remotePort: 28192 }] }));
});

test('both domains expose identical root app paths, without preview dependency', () => {  const r = renderGateway(g);
  assert.ok(r.locations.includes('location ^~ /demo/'));
  assert.ok(r.locations.includes('location = /_gateway/tunnel'));
  for (const host of g.publicHosts) assert.ok(r.locations.includes(`https://${host}/demo/`));
  assert.ok(!r.locations.includes('_cag_p0'));
  for (const publicHosts of [[], ['a', 'a'], ['a;evil'], ['a\n']]) assert.throws(() => renderGateway({ ...g, publicHosts }));
});

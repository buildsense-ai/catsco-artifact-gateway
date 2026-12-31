import { appTitle, bodySize, botUid, guardedApp, name, ownerUid, port, visibility } from './config.mjs';
import { retiredRemotePorts } from './remote-ports.mjs';
import { annotationRuntime, validateAppAnnotations, runtimeHttpConfig, runtimeAssetLocations, runtimeScript, runtimeFilterAppConfig } from './annotation-runtime.mjs';
import { webmcpRuntime, validateAppWebMcp, webmcpRuntimeAssetLocation, webmcpRuntimeScript } from './webmcp-runtime.mjs';

// What an application may declare for its own request body, and what one that
// declares nothing keeps. Most applications are pages, so the default stays
// small and the ones that accept uploads say so explicitly; the ceiling exists
// because the gateway host's disk is shared with the platform (see bodySize).
export const maxBodyCeilingBytes = 256 * 1024 ** 2;
export const defaultMaxBody = '1m';

// P0 only: trusted disposable demos, not arbitrary untrusted HTML hosting.
export function renderGateway(c) {
  port(c.sshPort); name(c.user);
  if (!Array.isArray(c.apps) || !c.apps.length) throw new Error('No applications');
  const hosts = c.publicHosts;
  if (!Array.isArray(hosts) || !hosts.length || new Set(hosts).size !== hosts.length || hosts.some(h => typeof h !== 'string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(h))) throw new Error('Invalid publicHosts');
  for (const field of ['hostKey', 'authorizedKeys']) if (!/^\/[a-zA-Z0-9/_.-]+$/.test(c[field])) throw new Error(`Invalid ${field}`);
  const controlPort = c.controlPort === undefined ? null : port(c.controlPort);
  const runtime = annotationRuntime(c);
  const webmcp = webmcpRuntime(c);
  const ids = new Set(), ports = new Set([c.sshPort, 22444, controlPort, ...retiredRemotePorts(c)].filter(Boolean)), keys = new Set();
  for (const a of c.apps) {
    name(a.id); port(a.remotePort); validateAppAnnotations(a); validateAppWebMcp(a);
    if (ids.has(a.id) || ports.has(a.remotePort)) throw new Error('Duplicate application/port');
    ids.add(a.id); ports.add(a.remotePort);
    if (a.agent !== undefined) botUid(a.agent);
    if (a.title !== undefined) appTitle(a.title);
    if (a.maxBody !== undefined) bodySize(a.maxBody, maxBodyCeilingBytes);
    // Null is the same as absent, matching registration: a caller that sends
    // null for either field is not declaring it. Any other unreadable value is
    // refused, because a typo that renders as public publishes what its owner
    // asked to close.
    if (a.ownerUid !== undefined && a.ownerUid !== null) ownerUid(a.ownerUid);
    if (a.visibility !== undefined && a.visibility !== null) visibility(a.visibility);
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(a.publicKey)) throw new Error('Expected ed25519 public key');
    const key = a.publicKey.split(' ')[1];
    if (keys.has(key)) throw new Error('Each application must use a distinct key');
    keys.add(key);
  }
  const guarded = c.apps.filter(guardedApp);
  // A private application with no control port cannot be authorized at all:
  // the guard route lives on that port and there is no identity endpoint
  // either. Refusing to render fails closed, instead of publishing a page its
  // owner asked to close.
  if (guarded.length && controlPort === null) throw new Error('Private applications require a control port');
  // Control plane routes are shared by every application, so they are rendered
  // once instead of per application. They forward the browser's own Host: the
  // control plane picks a public domain and a handshake page by suffix, and
  // without this nginx would send `127.0.0.1:<controlPort>` instead, leaving the
  // lookup with nothing to match and silently falling back to the first domain —
  // so a `.cn` visitor would be sent to the `.cc` login page, which is exactly
  // the cross-site hop this is meant to avoid.
  const control = controlPort === null ? '' : `location = /api/apps { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=20 nodelay; limit_conn cag_p0_control_connections 50; }
location = /_gateway/health { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
location = /_gateway/me { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie $http_cookie; proxy_set_header Authorization $http_authorization; proxy_buffering off; limit_req zone=cag_p0_control burst=20 nodelay; limit_conn cag_p0_control_connections 50; }
location = /_gateway/codes { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
location ^~ /_gateway/apps { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
location ^~ /_auth/ { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
location ^~ /_launch/ { proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
# The page a private application answers with when the session is real but is
# not the owner. It is an error_page target, so it only has to be reachable by
# nginx: an internal location keeps it off the public host, where it would add nothing.
location = /_gateway/forbidden.html { internal; proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie ""; proxy_hide_header Set-Cookie; proxy_buffering off; limit_req zone=cag_p0_control burst=10 nodelay; }
# The auth_request target for private applications. Being internal is what keeps
# this off the public host: otherwise the internet could probe which ids are
# private (401 vs 403 vs 204). No limit_req here on purpose: one page load
# produces one subrequest per asset, so the client-facing rate limit would
# throttle the page itself. The body is never read and the answer is a status.
location ^~ /_gateway/guard/ { internal; proxy_pass http://127.0.0.1:${controlPort}; proxy_set_header Host $host; proxy_set_header Cookie $http_cookie; proxy_pass_request_body off; proxy_set_header Content-Length ""; proxy_buffering off; }
`;
  return {
    sshd: `Port ${c.sshPort}\nListenAddress 127.0.0.1\nHostKey ${c.hostKey}\nPidFile /run/catsco-artifact-gateway.pid\nAuthorizedKeysFile ${c.authorizedKeys}\nAllowUsers ${c.user}\nPubkeyAuthentication yes\nAuthenticationMethods publickey\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\nUsePAM yes\nAllowTcpForwarding remote\nAllowStreamLocalForwarding no\nGatewayPorts no\nPermitListen ${c.apps.map(a => `127.0.0.1:${a.remotePort}`).join(' ')}\nPermitOpen none\nAllowAgentForwarding no\nX11Forwarding no\nPermitTunnel no\nPermitTTY no\nPermitUserEnvironment no\nMaxSessions 0\nMaxAuthTries 3\nMaxStartups 64:30:200\nLoginGraceTime 20\nClientAliveInterval 15\nClientAliveCountMax 2\nLogLevel VERBOSE\n`,
    authorizedKeys: c.apps.map(a => `restrict,port-forwarding,permitlisten="127.0.0.1:${a.remotePort}" ${a.publicKey.split(' ').slice(0, 2).join(' ')} ${a.id}`).join('\n') + '\n',
    nginx: `# http-context only; ordinary CatsCompany locations are unaffected.
# Three zones on purpose: bulk application traffic, browser identity/launch
# endpoints, and long-lived bot tunnel transports must not starve one another.
# A multi-artifact host or shared NAT egress holds dozens of persistent tunnels
# and reconnects in bursts after an sshd restart, while the per-IP tunnel cap
# (160) stays strictly below DEFAULT_TUNNEL_MAX_CONNECTIONS (320) so one source
# IP cannot exhaust the global ws-gateway pool.
limit_req_zone $binary_remote_addr zone=cag_p0_requests:1m rate=50r/s;\nlimit_req_zone $binary_remote_addr zone=cag_p0_control:1m rate=20r/s;\nlimit_req_zone $binary_remote_addr zone=cag_p0_tunnel_requests:1m rate=50r/s;\nlimit_conn_zone $binary_remote_addr zone=cag_p0_connections:1m;\nlimit_conn_zone $binary_remote_addr zone=cag_p0_control_connections:1m;\nlimit_conn_zone $binary_remote_addr zone=cag_p0_tunnel_connections:1m;\nmap $http_upgrade $cag_p0_upgrade { default upgrade; '' close; }\n` + (runtime || webmcp ? runtimeHttpConfig() : ''),
    locations: `# Include only in dedicated Artifact virtual hosts.\nlocation = /_gateway/tunnel {\n proxy_pass http://127.0.0.1:22444/tunnel;\n proxy_http_version 1.1;\n proxy_set_header Upgrade $http_upgrade;\n proxy_set_header Connection "upgrade";\n proxy_set_header Cookie "";\n proxy_read_timeout 65s;\n proxy_buffering off;\n limit_req zone=cag_p0_tunnel_requests burst=100 nodelay;\n limit_conn cag_p0_tunnel_connections 160;\n}\n` + control + (runtime || webmcp ? (runtime ? runtimeAssetLocations(runtime) : '') + (webmcp ? webmcpRuntimeAssetLocation(webmcp) : '') + 'location ^~ /_catsco/runtime/ { return 404; }\n' : '') + c.apps.map(a => {
      const tags = [];
      if (runtime && (a.annotations === true || (runtime.defaultEnabled && a.annotations !== false))) tags.push(runtimeScript(runtime));
      if (webmcp && (a.webmcp === true || (webmcp.defaultEnabled && a.webmcp !== false))) tags.push(webmcpRuntimeScript(webmcp));
      return `location = /${a.id} { return 308 /${a.id}/; }\nlocation ^~ /${a.id}/ {\n${guardedApp(a) ? ` # T0 verified: auth_request coexists with the annotation sub_filter in one
  # location, byte for byte, as long as proxy_buffering stays off, the runtime's
  # Accept-Encoding override stays in place, and the runtime asset locations are
  # not guarded. Do not add a buffering directive here.
  auth_request /_gateway/guard/${a.id};
  error_page 401 = @cag_handshake_${a.id};
  # error_page 403 intercepts only 403s nginx itself produces, including the
  # guard's. The upstream application's own 403 passes through unchanged because
  # proxy_intercept_errors stays off; do not enable it to "fix" this, or the app
  # could no longer answer a forbidden request itself.
  error_page 403 /_gateway/forbidden.html;
 ` : ''} proxy_pass http://127.0.0.1:${a.remotePort}/;\n proxy_http_version 1.1;\n proxy_set_header Host $host;\n proxy_set_header Upgrade $http_upgrade;\n proxy_set_header Connection $cag_p0_upgrade;\n proxy_set_header X-Forwarded-Proto https;\n proxy_set_header X-Forwarded-For $remote_addr;\n proxy_buffering off;\n${tags.length ? runtimeFilterAppConfig(tags) : ''} proxy_read_timeout 65s;\n proxy_connect_timeout 3s;\n client_max_body_size ${a.maxBody ?? defaultMaxBody};\n limit_req zone=cag_p0_requests burst=100 nodelay;\n limit_conn cag_p0_connections 50;\n add_header Cache-Control "no-store" always;\n add_header X-Content-Type-Options "nosniff" always;\n add_header Referrer-Policy "no-referrer" always;\n add_header Content-Security-Policy "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src ${hosts.map(h => `https://${h}/${a.id}/ wss://${h}/${a.id}/`).join(' ')}; media-src 'self' blob:; img-src 'self' data: blob:; font-src 'self' data:; frame-src ${hosts.map(h => `https://${h}/${a.id}/`).join(' ')} blob:; base-uri 'none'; form-action 'none'; worker-src 'self' blob:; object-src 'none'" always;\n}\n`;
    }).join('') + (guarded.length ? guarded.map(a => `
# One handshake redirect per private application. "error_page 401 =" replaces the
# 401 with this response, and next keeps the original URI; /_auth/start validates
# it against /${a.id}/ and falls back when it is not inside the application.
# A query string's "&" truncates next at that point, which costs deep-link
# parameters only; the remaining path prefix is still legal and safeNext
# re-validates it, so a long URL silently lands on the application root.
location @cag_handshake_${a.id} {
 return 302 /_auth/start?app=${a.id}&next=$request_uri;
}
`).join('') : '')
  };
}

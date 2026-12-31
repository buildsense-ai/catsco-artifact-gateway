import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function port(value) {
  if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error('Expected an unprivileged TCP port');
  return value;
}
export function name(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/.test(value)) throw new Error('Invalid application/user name');
  return value;
}
// Owner of an application: the CatsCompany bot uid. A bot reads its own value
// from CATSCOMPANY_BOT_UID and declares it when registering the application.
export function botUid(value) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,18}$/.test(text)) throw new Error('Expected a positive bot uid');
  return text;
}
// Owner of an application: the CatsCompany user uid the platform derives (a
// bot's owner, or the person publishing directly). This is the field ownership
// decisions read; `agent` is only the first publisher. Nothing here infers an
// owner - the platform is the authority - so the gateway just accepts the shape
// it is handed. A number is accepted because a JSON caller may send either form
// and normalized to the decimal string the config stores.
//
// Absent is valid: entries registered before ownership existed are legacy and
// keep the old agent-based behaviour, so requiring the field here would make an
// existing gateway.json unloadable. A legacy entry is upgraded by a later
// registration that names an owner, not by refusing the old one.
export function ownerUid(value) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^[1-9][0-9]{0,18}$/.test(text)) throw new Error('Expected a positive owner uid');
  return text;
}
// How an application is exposed. `public` is the default and the historical
// behaviour; `private` is enforced by the guard route at request time, so this
// field only records the choice.
//
// An unknown value is refused rather than coerced, because every coercion has a
// fail-open direction: a typo that silently reads as `public` publishes a page
// its owner asked to keep closed, and that is not visible from the config.
export const DEFAULT_VISIBILITY = 'public';
export function visibility(value) {
  if (value !== 'public' && value !== 'private') throw new Error('Expected visibility public or private');
  return value;
}
// Whether an entry claims to be private. This raw field is what the public
// directory hides; whether it can actually be enforced is `guardedApp` below.
export function isPrivateApp(app) {
  return app?.visibility === 'private';
}
// The owner an entry names, or null for a legacy entry. An empty string counts
// as absent: a hand-edited `""` is not an owner, and treating it as one would
// leave the entry permanently unopenable instead of falling back to public.
export function appOwner(app) {
  const value = app?.ownerUid;
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}
// Whether an entry must actually be guarded. A legacy entry has no owner to
// compare a session against and §14.4 serves it as public; rendering a guard
// for it would at best waste a subrequest per asset and at worst turn a data
// gap into "nobody can open this". The guard reads the same two fields, so the
// rendered location and the access check cannot disagree about who is covered.
export function guardedApp(app) {
  return isPrivateApp(app) && appOwner(app) !== null;
}
export function appTitle(value) {
  if (typeof value !== 'string') throw new Error('Invalid application title');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 60 || /[\r\n\0]/.test(trimmed)) throw new Error('Invalid application title');
  return trimmed;
}
// A per-application ceiling on the request body the gateway will accept, written
// in the syntax nginx itself uses so the rendered directive is the declared value
// verbatim and no unit conversion can drift.
//
// The ceiling is enforced here rather than left to the caller because the gateway
// host's disk and bandwidth are shared with the platform: nginx buffers a request
// body before handing it over, so an application able to declare any size could
// fill that disk a request at a time. A value above the ceiling is refused
// instead of clamped, so a caller learns immediately that its declaration was not
// honoured rather than discovering it on the first upload that no longer fits.
const bodySizeUnits = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

// The one place a size string becomes bytes, so a caller that needs to compare
// two sizes does not re-implement the unit table (and get an unknown unit wrong).
export function bodySizeBytes(value, ceilingBytes) {
  const match = typeof value === 'string' ? /^([1-9][0-9]{0,9})([kKmMgG]?)$/.exec(value) : null;
  if (!match) throw new Error('Invalid maxBody');
  const unit = match[2].toLowerCase();
  const bytes = Number(match[1]) * bodySizeUnits[unit];
  if (!Number.isSafeInteger(bytes) || bytes > ceilingBytes) throw new Error('maxBody exceeds the gateway ceiling');
  return bytes;
}

export function bodySize(value, ceilingBytes) {
  bodySizeBytes(value, ceilingBytes);
  return value;
}
// Absolute https endpoint on a named host with a restricted path charset and no
// query, fragment or credentials. Shared by every URL the control plane calls
// out to, so one integration cannot quietly weaken the rule for another.
export function httpsUrl(value, field = 'URL') {
  // The path may contain a dot: the platform handshake page is a real file
  // (`artifact-auth.html`), because the platform's single-page app owns every
  // extension-less path. Rejecting the dot here would make the correct value
  // impossible to configure and abort startup.
  if (typeof value !== 'string' || !/^https:\/\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9/_.-]+$/.test(value)) throw new Error(`Invalid ${field}`);
  return value;
}
// A cookie name is copied into an outbound request header, so it stays inside
// the token charset instead of accepting separators or whitespace.
export function cookieName(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(value)) throw new Error('Invalid cookie name');
  return value;
}
// How many tunnels may be open at once. One pool is shared by every bot — this is
// not a per-user quota — so the value has to hold every application on the gateway
// rather than one account's share.
//
// The ceiling is about memory, not sockets: each tunnel spawns a pair of sshd
// processes costing roughly 13 MB, so the limit is what stops a burst of
// applications from exhausting the host. 320 holds 237+ registered applications
// with growth headroom on the 15 GB gateway host (~4 GB worst case) while
// staying far below the service's file descriptor allowance (LimitNOFILE=4096).
//
// The upper bound is a sanity rail, not a capacity statement: a typo of 999999
// would be accepted by a naive check and then take the host down on the first
// busy minute.
export const DEFAULT_TUNNEL_MAX_CONNECTIONS = 320;
export function tunnelMaxConnections(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_TUNNEL_MAX_CONNECTIONS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > 4096) {
    throw new Error('Expected TUNNEL_MAX_CONNECTIONS to be an integer between 1 and 4096');
  }
  return limit;
}
export function validateConnector(c) {
  name(c.appId); name(c.user);
  if (typeof c.host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(c.host)) throw new Error('Invalid gateway hostname');
  for (const k of ['sshPort', 'remotePort', 'localPort']) port(c[k]);
  for (const k of ['identityFile', 'knownHostsFile', 'statusFile']) {
    if (typeof c[k] !== 'string' || !path.isAbsolute(c[k]) || /[\r\n\0]/.test(c[k])) throw new Error(`Invalid ${k}`);
  }
  if (c.transportUrl && !/^wss:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9/_-]+$/.test(c.transportUrl)) throw new Error('Invalid WSS transport URL');
  // Optional so a connector generated before ownership was recorded keeps
  // running; new registrations always record it.
  if (c.agent !== undefined) botUid(c.agent);
  if (c.title !== undefined) appTitle(c.title);
  return c;
}
export function sshArgs(input) {
  const c = validateConnector(input);
  const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
  const proxy = c.transportUrl ? ['-o', `ProxyCommand=${[process.execPath, fileURLToPath(new URL('./ws-proxy.mjs', import.meta.url)), c.transportUrl].map(quote).join(' ')}`] : [];
  return ['-F', '/dev/null', '-v', '-N', '-T', ...proxy, '-p', String(c.sshPort),
    '-i', c.identityFile,
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${c.knownHostsFile}`,
    '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ForwardAgent=no',
    '-R', `127.0.0.1:${c.remotePort}:127.0.0.1:${c.localPort}`, `${c.user}@${c.host}`];
}

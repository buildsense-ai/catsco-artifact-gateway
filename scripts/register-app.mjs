import fs from 'node:fs';
import path from 'node:path';
import { guardedApp } from '../src/config.mjs';
import { renderGateway } from '../src/gateway-config.mjs';
import { inspectLease, LEASE, remotePortAvailable, retireRemotePort } from '../src/remote-ports.mjs';

// Registration is the one step that needs the gateway host, so this script is
// for whoever operates the gateway (a bot can also run it against a copy and
// hand the file over). It validates through the same renderer the deployment
// uses, so a registration that would break sshd or nginx fails here instead.
const [file, second, third] = process.argv.slice(2);
if (!file) {
  throw new Error([
    'Usage:',
    '  register-app GATEWAY_JSON REGISTRATION_JSON   add or update one application',
    '  register-app GATEWAY_JSON --remove APP_ID     unregister one application',
    '  register-app GATEWAY_JSON --list             show applications and their owners',
  ].join('\n'));
}

const original = fs.readFileSync(file, 'utf8');
const config = JSON.parse(original);

function write(next) {
  renderGateway(next);
  if (fs.readFileSync(file, 'utf8') !== original) throw new Error('Gateway config changed; retry registration');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

if (second === '--list') {
  const rows = (config.apps || []).map(app => ({
    id: app.id,
    title: app.title ?? app.id,
    // Who published it first. Not the owner: ownership moved to people, and an
    // entry can only name one when the platform registered it.
    agent: app.agent ?? null,
    owner: app.ownerUid ?? null,
    // What the entry is served as, not the raw flag: a hand-edited `private`
    // without an owner cannot be enforced and the loader serves it publicly, so
    // reporting `private` here would describe a closed page that is open.
    visibility: guardedApp(app) ? 'private' : 'public',
    remotePort: app.remotePort,
  }));
  const legacy = rows.filter(row => row.owner === null).map(row => row.id);
  console.log(JSON.stringify({ apps: rows, legacy }, null, 2));
  if (legacy.length) console.error(`warning: ${legacy.join(', ')} record no owner; they are served as public and belong to whoever the platform's metadata says published them`);
  process.exit(0);
}

if (second === '--remove') {
  if (!third) throw new Error('--remove needs an application id');
  const removed = (config.apps || []).find(app => app.id === third);
  if (!removed) throw new Error(`Unknown application: ${third}`);
  const next = { ...retireRemotePort(config, removed.remotePort), apps: config.apps.filter(app => app.id !== third) };
  write(next);
  console.log(JSON.stringify({ status: 'removed', id: third }, null, 2));
  process.exit(0);
}

if (!second) throw new Error('Missing registration file');
const registration = JSON.parse(fs.readFileSync(path.resolve(second), 'utf8'));
if (!registration.id || !registration.publicKey) throw new Error('Registration file needs at least id and publicKey');
if (registration.agent === undefined) throw new Error('Registration file declares no owner: the application would appear in no bot\'s sidebar');

const previous = (config.apps || []).find(app => app.id === registration.id);
const entry = {
  id: registration.id,
  title: registration.title ?? registration.id,
  // An update keeps the recorded first publisher (D2) and the ownership pair.
  // Rebuilding the entry from the registration file alone would drop both, and
  // dropping `visibility` is how a private application silently reopens.
  agent: previous?.agent ?? String(registration.agent),
  ownerUid: registration.ownerUid ?? previous?.ownerUid,
  visibility: registration.visibility ?? previous?.visibility,
  remotePort: Number(registration.remotePort),
  publicKey: String(registration.publicKey).trim(),
  // Same rule the API applies: a registration that does not declare a body
  // ceiling keeps the stored one, so re-running this to rotate a key cannot
  // silently shrink the uploads the application already accepts. Writing the
  // field is what makes the ceiling survive the next apply, which re-renders
  // the nginx include from this file.
  maxBody: registration.maxBody ?? previous?.maxBody,
  // Registration is not an operator approval to inject runtime code.
  annotations: previous?.annotations,
  webmcp: previous?.webmcp,
  // Same rule the API applies, for the same reason: without a stamp of its own
  // this entry answers with the config file's timestamp, so every later write
  // would appear to have updated it too.
  updatedAt: new Date().toISOString(),
};
const others = (config.apps || []).filter(app => app.id !== entry.id);
// The same refusal the API makes: private is enforced by comparing a session
// against an owner, so an entry that declares it without one would hide from the
// directory while staying open by URL.
if (entry.visibility === 'private' && !entry.ownerUid) {
  throw new Error('A private application needs an ownerUid: without one it cannot be enforced');
}
if (others.some(app => app.remotePort === entry.remotePort)) throw new Error(`Port ${entry.remotePort} is already registered`);
const entryKey = entry.publicKey.split(' ')[1];
if (others.some(app => app.publicKey.split(' ')[1] === entryKey)) throw new Error('This key is already registered to another application');

// An update through this script is held to the same lease rule as the API: a
// mapping that answers as another application is not kept.
//
// Unlike the API, the port here is typed by the operator, so this cannot pick a
// different one on its own. The outcome is a refusal that names what the port
// actually serves, not a silent move nobody asked for.
//
// Scope, stated because it is easy to assume more: this covers registrations
// made through this script. Editing gateway.json by hand bypasses it entirely —
// the file carries no enforcement of its own, and the API and this script are
// the only two writers that ask.
if (previous && previous.remotePort === entry.remotePort) {
  const lease = await inspectLease(entry.remotePort, { appId: entry.id });
  if (lease === LEASE.FOREIGN) {
    throw new Error(
      `Port ${entry.remotePort} currently answers as another application; refusing to keep it. `
      + 'Choose a different remotePort in the registration file.',
    );
  }
}

const replaced = Boolean(previous);
const next = { ...config, apps: [...others, entry] };
const candidate = previous && previous.remotePort !== entry.remotePort
  ? retireRemotePort(next, previous.remotePort) : next;
renderGateway(candidate);
if ((!previous || previous.remotePort !== entry.remotePort) && !await remotePortAvailable(entry.remotePort)) {
  throw new Error(`Port ${entry.remotePort} is already listening`);
}
write(candidate);
console.log(JSON.stringify({ status: replaced ? 'updated' : 'registered', id: entry.id, agent: entry.agent, owner: entry.ownerUid ?? null, visibility: entry.visibility ?? 'public', remotePort: entry.remotePort }, null, 2));

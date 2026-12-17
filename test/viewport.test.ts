import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPABILITIES } from '../src/capabilities.ts';
import { adminToken, NexusLink, NEXUS_METHODS, parseTargets } from '../src/nexusd/link.ts';
import { encodeJson, FrameDecoder, incompatibility } from '../src/nexusd/protocol.ts';
import { describeHost, Viewport, type Snapshot } from '../src/viewport.ts';
import { harness, serve, tmp } from './helpers.ts';
import { ADMIN, MockNexusd, session, TERMINAL } from './mock-nexusd.ts';

const FAKE_SSH = fileURLToPath(new URL('./fake-ssh.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OPTIONS = [
  { key: '1', label: 'Yes', kind: 'approve' as const, selected: true },
  { key: '3', label: 'No', kind: 'deny' as const },
];

async function nexusd(t: TestContext) {
  const n = new MockNexusd();
  await n.start();
  t.after(() => n.stop());
  return n;
}

function linkTo(n: MockNexusd, token?: string) {
  return new NexusLink({ kind: 'local', socket: n.socket, ...(token ? { token } : {}) }, {});
}

function viewportOf(t: TestContext, ...links: NexusLink[]) {
  const v = new Viewport(links, { first: 20, max: 50 });
  t.after(() => v.stop());
  return v;
}

async function until(v: Viewport, ok: (s: Snapshot) => boolean, what: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (ok(v.snapshot())) return v.snapshot();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}: ${JSON.stringify(v.snapshot().hosts, null, 1).slice(0, 1500)}`);
}

test('link: signs on with the admin token nexusd keeps next to its socket, as the app does', async (t) => {
  const n = await nexusd(t);
  n.sessions = [session('s1')];
  const link = linkTo(n);
  t.after(() => link.close());
  const hello = await link.open();
  assert.equal(hello.access, 'admin');
  assert.equal(hello.nexusVersion, '0.23.0');
  assert.deepEqual((await link.request<any[]>('list')).map((s) => s.id), ['s1']);
  assert.equal(adminToken(n.socket, {}), ADMIN);
});

test('link: a method outside its list is refused before it is sent', async (t) => {
  const n = await nexusd(t);
  const link = linkTo(n);
  t.after(() => link.close());
  await link.open();
  for (const method of ['kill', 'send', 'access.configure', 'integrations.apply', 'privacy.clear', 'history']) {
    assert.ok(!NEXUS_METHODS.has(method));
    await assert.rejects(link.request(method), /not_allowed/);
  }
  assert.deepEqual(n.requests, ['hello']);
});

test("link: a wrong token, a terminal's token and an incompatible nexusd are refused", async (t) => {
  const n = await nexusd(t);
  await assert.rejects(linkTo(n, 'wrong').open(), /unauthenticated/);
  await assert.rejects(linkTo(n, TERMINAL).open(), /not_admin/);
  n.version = '0.22.4';
  await assert.rejects(linkTo(n).open(), /version_mismatch: Nexus 0\.22\.4 is older/);
  n.version = '0.30.0';
  n.compatibleFrom = '0.29.0';
  // nexusd refuses a client older than it works with, and says so in its hello.
  await assert.rejects(linkTo(n).open(), /version_mismatch: Nexus 0\.23\.0 is too old/);
});

test("link: inside a Nexus terminal it doesn't take the user's token", async (t) => {
  const n = await nexusd(t);
  assert.throws(() => adminToken(n.socket, { NEXUS_SESSION_ID: 's9' }), /inside a Nexus terminal/);
  assert.equal(adminToken(n.socket, { NEXUS_SESSION_ID: 's9', NEXUS_ADMIN: '1' }), ADMIN);
  const link = new NexusLink({ kind: 'local', socket: n.socket }, { NEXUS_SESSION_ID: 's9' });
  await assert.rejects(link.open(), /inside a Nexus terminal/);
});

test('targets: local, a socket, or an ssh host; nothing else', () => {
  assert.deepEqual(parseTargets('local, ssh:harness,local:/tmp/n.sock'), [
    { kind: 'local' },
    { kind: 'ssh', host: 'harness' },
    { kind: 'local', socket: '/tmp/n.sock' },
  ]);
  assert.throws(() => parseTargets('ssh:-oProxyCommand=x'), /not local/);
  assert.throws(() => parseTargets('http://x'), /not local/);
});

test('viewport: every agent, what waits on a person, runs, and the capability list', async (t) => {
  const n = await nexusd(t);
  n.sessions = [
    session('s1', { name: 'api', agent: { id: 'claude', displayName: 'Claude Code', state: 'working', since: 10, activity: { tool: 'Edit', file: 'a.ts', at: 11 } } }),
    session('s2', { name: 'tests', parent: 's1', agent: { id: 'codex', displayName: 'Codex', state: 'needs-input', detail: 'Run npm test?', options: OPTIONS, since: 30 } }),
    session('s3', { name: 'shell', command: { line: 'npm run dev', running: true } }),
    session('s4', { name: 'old', exited: true, exitCode: 0 }),
  ];
  n.approvals = [{ id: 'c1', root: '/work', name: 'deploy', line: 'npm run deploy', cwd: '/work', by: { session: 's1', name: 'api' }, at: 20 }];
  n.runs = [{ id: 'r1', name: 'refactor', root: '/work', createdAt: 1, state: 'running', counts: { total: 4, done: 1, working: 2, waiting: 1, asks: 0 }, mode: 'fleet', lead: 's1' }];
  const v = viewportOf(t, linkTo(n));
  await v.start();
  const [h] = v.snapshot().hosts;
  assert.equal(h!.online, true);
  assert.deepEqual(h!.counts, { terminals: 3, agents: 2, working: 1, needsInput: 1, runs: 1, waiting: 2 });
  assert.deepEqual(h!.agents.map((a) => [a.name, a.agent, a.state, a.repo, a.branch, a.startedBy]), [
    ['api', 'claude', 'working', '/work', 'main', undefined],
    ['tests', 'codex', 'needs-input', '/work', 'main', 's1'],
  ]);
  // Oldest first: the command has waited since 20, the agent's menu since 30.
  assert.deepEqual(h!.waiting, [
    { kind: 'command', id: 'c1', name: 'deploy', line: 'npm run deploy', cwd: '/work', by: 'api', since: 20 },
    { kind: 'agent_prompt', session: 's2', name: 'tests', agent: 'codex', question: 'Run npm test?', options: OPTIONS, since: 30 },
  ]);
  assert.deepEqual(h!.terminals.map((x) => [x.name, x.command, x.exited]), [['shell', 'npm run dev', false], ['old', undefined, true]]);
  assert.equal(h!.runs![0]!.name, 'refactor');
  assert.equal(v.snapshot().capabilities, CAPABILITIES);
  // It only looked.
  assert.deepEqual(new Set(n.requests), new Set(['hello', 'list', 'workspace.approvals', 'run.list']));
  assert.match(describeHost(h!), /local: Nexus 0\.23\.0, 3 terminals, 2 agents \(1 working, 1 need input\), 1 active run$/m);
  assert.match(describeHost(h!), /tests asks: Run npm test\?  \[1 Yes \| 3 No\]/);
});

test('viewport: follows nexusd events without asking again', async (t) => {
  const n = await nexusd(t);
  n.sessions = [session('s1', { name: 'api', agent: { id: 'claude', displayName: 'Claude Code', state: 'working', since: 10 } })];
  const v = viewportOf(t, linkTo(n));
  await v.start();
  const before = n.requests.length;

  n.emit('agent.state', { sessionId: 's1', name: 'api', agent: 'claude', from: 'working', to: 'needs-input', detail: 'Edit a.ts?', at: 40 });
  await until(v, (s) => s.hosts[0]!.waiting.length === 1, 'the prompt');
  n.emit('session.updated', session('s1', { name: 'api', agent: { id: 'claude', displayName: 'Claude Code', state: 'needs-input', detail: 'Edit a.ts?', options: OPTIONS, since: 40 } }));
  await until(v, (s) => (s.hosts[0]!.waiting[0] as any)?.options?.length === 2, 'its options');
  n.emit('agent.state', { sessionId: 's1', name: 'api', agent: 'claude', from: 'needs-input', to: 'working', at: 41 });
  await until(v, (s) => s.hosts[0]!.waiting.length === 0 && s.hosts[0]!.agents[0]!.options === undefined, 'the menu answered');

  n.emit('session.created', session('s2', { name: 'helper', agent: { id: 'codex', displayName: 'Codex', state: 'idle', since: 50 } }));
  n.emit('workspace.approvals', { approvals: [{ id: 'c2', root: '/work', name: 'serve', line: 'npm start', cwd: '/work', at: 51 }] });
  n.emit('resource.alert', { sessionId: 's2', name: 'helper', kind: 'memory', value: 9e9, limit: 4e9 });
  n.emit('mcp.call', { sessionId: 's1', tool: 'agent', target: 's2', ok: true, at: 52 });
  await until(v, (s) => s.hosts[0]!.agents.length === 2 && s.hosts[0]!.waiting.length === 1 && s.hosts[0]!.alerts.length === 1 && s.hosts[0]!.mcpCalls.length === 1, 'the new terminal');

  n.emit('session.exited', { sessionId: 's2', exitCode: 0 });
  await until(v, (s) => s.hosts[0]!.agents.length === 1 && s.hosts[0]!.terminals.some((x) => x.session === 's2' && x.exited), 'the exit');
  n.emit('session.removed', { sessionId: 's2' });
  await until(v, (s) => s.hosts[0]!.terminals.length === 0, 'the removal');
  assert.equal(n.requests.length, before, 'no reads for any of that');

  // A run's change is read again, once a burst settles.
  n.runs = [{ id: 'r2', name: 'docs', root: '/work', createdAt: 2, state: 'running', counts: { total: 1, done: 0, working: 1, waiting: 0, asks: 0 }, mode: 'fleet' }];
  for (let i = 0; i < 5; i++) n.emit('run.changed', { run: 'r2' });
  await until(v, (s) => s.hosts[0]!.runs?.[0]?.id === 'r2', 'the run');
  assert.equal(n.requests.filter((m) => m === 'run.list').length, 2);
});

test('viewport: runs show why when orchestration is off', async (t) => {
  const n = await nexusd(t);
  n.orchestration = false;
  const v = viewportOf(t, linkTo(n));
  await v.start();
  const [h] = v.snapshot().hosts;
  assert.equal(h!.online, true);
  assert.equal(h!.runs, null);
  assert.match(h!.runsNote!, /orchestration_off/);
});

test('viewport: runs appear once orchestration is turned on, with no event to say so', { timeout: 5_000 }, async (t) => {
  const n = await nexusd(t);
  n.orchestration = false;
  const link = linkTo(n);
  const v = new Viewport([link], { first: 20, max: 50 }, 30);
  t.after(() => v.stop());
  await v.start();
  assert.equal(v.snapshot().hosts[0]!.runs, null);
  n.orchestration = true;
  await new Promise<void>((resolve) => v.on('change', () => v.snapshot().hosts[0]!.runs && resolve()));
  assert.deepEqual(v.snapshot().hosts[0]!.runs, []);
});

test('viewport: a lost nexusd shows offline with its last picture, then comes back', async (t) => {
  const n = await nexusd(t);
  n.sessions = [session('s1', { agent: { id: 'claude', displayName: 'Claude Code', state: 'idle', since: 1 } })];
  const v = viewportOf(t, linkTo(n));
  await v.start();
  n.sessions.push(session('s2', { agent: { id: 'codex', displayName: 'Codex', state: 'working', since: 2 } }));
  n.dropAll();
  const down = await until(v, (s) => !s.hosts[0]!.online, 'offline');
  assert.equal(down.hosts[0]!.agents.length, 1, 'the last picture, marked offline');
  assert.match(down.hosts[0]!.error!, /connection closed/);
  await until(v, (s) => s.hosts[0]!.online && s.hosts[0]!.agents.length === 2, 'back, read afresh');
});

test('viewport: one host down does not hide another; a host never reached says why', async (t) => {
  const n = await nexusd(t);
  n.sessions = [session('s1', { agent: { id: 'claude', displayName: 'Claude Code', state: 'idle', since: 1 } })];
  const missing = new NexusLink({ kind: 'local', socket: join(tmp('cp-none-'), 'nexus.sock'), token: 'x' }, {});
  const v = viewportOf(t, linkTo(n), missing);
  await v.start();
  const [a, b] = v.snapshot().hosts;
  assert.equal(a!.online, true);
  assert.equal(b!.online, false);
  assert.match(b!.error!, /nexusd is not running/);
  assert.match(describeHost(b!), /offline \(nexusd is not running/);
});

function viewportCli(t: TestContext, n: MockNexusd, ...args: string[]) {
  const env: NodeJS.ProcessEnv = { ...process.env, CONTROLPLANE_NEXUS: 'local', NEXUS_SOCKET: n.socket };
  delete env.NEXUS_SESSION_ID;
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/viewport-cli.ts', ...args], { env, cwd: ROOT });
  t.after(() => child.kill());
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, exited, out: () => out };
}

test('cli: one picture exits 0 when every Nexus is online', async (t) => {
  const n = await nexusd(t);
  const cli = viewportCli(t, n);
  assert.equal(await cli.exited, 0);
  assert.match(cli.out(), /local: Nexus 0\.23\.0/);
});

test('cli: --watch stays up while nexusd restarts, and shows it back online', async (t) => {
  const n = await nexusd(t);
  const cli = viewportCli(t, n, '--watch', '--json');
  const until = async (ok: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 50)))
      if (Date.now() > end) throw new Error('timed out; output so far: ' + cli.out().slice(-300));
  };
  await until(() => cli.out().includes('"online": true'), 10_000);
  const seen = cli.out().length;
  n.dropAll();
  await until(() => cli.out().slice(seen).includes('"online": false'), 5_000);
  const offline = cli.out().length;
  await until(() => cli.out().slice(offline).includes('"online": true'), 8_000);
  assert.equal(cli.child.exitCode, null);
});

test('link: a Nexus server over ssh, through its bridge', async (t) => {
  const n = await nexusd(t);
  n.sessions = [session('far', { agent: { id: 'claude', displayName: 'Claude Code', state: 'done', since: 5 } })];
  const argsFile = join(tmp('cp-ssh-'), 'args.json');
  process.env.FAKE_NEXUS_SOCKET = n.socket;
  process.env.FAKE_NEXUS_TOKEN = ADMIN;
  process.env.FAKE_SSH_ARGS = argsFile;
  t.after(() => {
    delete process.env.FAKE_NEXUS_SOCKET;
    delete process.env.FAKE_NEXUS_TOKEN;
    delete process.env.FAKE_SSH_ARGS;
    delete process.env.FAKE_SSH_FAIL;
  });
  const v = viewportOf(t, new NexusLink({ kind: 'ssh', host: 'harness', ssh: [process.execPath, FAKE_SSH] }));
  await v.start();
  const [h] = v.snapshot().hosts;
  assert.equal(h!.host, 'harness');
  assert.equal(h!.online, true);
  assert.equal(h!.agents[0]!.session, 'far');
  assert.deepEqual(JSON.parse(readFileSync(argsFile, 'utf8')), ['-o', 'BatchMode=yes', '--', 'harness', 'nexus', 'bridge']);

  process.env.FAKE_SSH_FAIL = '1';
  const failing = viewportOf(t, new NexusLink({ kind: 'ssh', host: 'harness', ssh: [process.execPath, FAKE_SSH] }));
  await failing.start();
  assert.match(failing.snapshot().hosts[0]!.error!, /Host key verification failed|connection closed/);
});

test('api: GET /api/viewport serves the snapshot, or says how to link a Nexus', async (t) => {
  const h = await harness(t);
  const without = await serve(t, h);
  const none = await fetch(`${without.base}/api/viewport`);
  assert.equal(none.status, 503);
  assert.match((await none.json()).error, /CONTROLPLANE_NEXUS/);

  const n = await nexusd(t);
  n.sessions = [session('s1', { agent: { id: 'claude', displayName: 'Claude Code', state: 'idle', since: 1 } })];
  const v = viewportOf(t, linkTo(n));
  await v.start();
  const { base } = await serve(t, h, undefined, { viewport: v });
  const snap = await (await fetch(`${base}/api/viewport`)).json();
  assert.equal(snap.hosts[0].agents[0].session, 's1');
  assert.ok(snap.capabilities.some((c: any) => c.id === 'agents.start' && c.via === 'planned'));
});

test('protocol: frames split across reads, terminal data skipped, versions checked on this side too', () => {
  const got: unknown[] = [];
  const d = new FrameDecoder((m) => got.push(m));
  const a = encodeJson({ t: 'evt', event: 'run.changed', params: { run: 'r1' } });
  const data = Buffer.from([0, 0, 0, 6, 1, 2, 0x73, 0x31, 0x68, 0x69]); // DATA frame for s1: "hi"
  const b = encodeJson({ t: 'res', id: 7, result: [] });
  const all = Buffer.concat([a, data, b]);
  for (let i = 0; i < all.length; i += 3) d.push(all.subarray(i, i + 3));
  assert.deepEqual(got, [{ t: 'evt', event: 'run.changed', params: { run: 'r1' } }, { t: 'res', id: 7, result: [] }]);
  assert.throws(() => new FrameDecoder(() => {}).push(Buffer.from([0, 0, 0, 0])), /invalid frame length/);
  // An older nexusd doesn't check clients: the control plane does.
  assert.equal(incompatibility({ nexusVersion: '0.23.0', compatibleFrom: '0.15.0' }), undefined);
  assert.match(incompatibility({ nexusVersion: '0.22.9' })!, /older than the control plane needs/);
  assert.match(incompatibility({ nexusVersion: '0.31.0', compatibleFrom: '0.30.0' })!, /update the control plane/);
  assert.match(incompatibility({})!, /says no version/);
});

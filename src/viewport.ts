/**
 * The viewport: one live picture of every Nexus the control plane is linked to. Each host is read in full once
 * (`list`, `workspace.approvals`, `run.list`) and then kept current from the events nexusd sends every admin
 * connection, so nothing polls. A lost link is retried with backoff; while it is down its host shows the last
 * picture marked offline, never as if it were current.
 */
import { EventEmitter } from 'node:events';
import { CAPABILITIES } from './capabilities.ts';
import { NexusLink, type Target } from './nexusd/link.ts';
import type { CommandApproval, Events, HelloResult, PromptOption, RunSummary, SessionInfo } from './nexusd/protocol.ts';

const KEEP_RECENT = 50;

export interface AgentView {
  session: string;
  name: string;
  agent: string;
  state: string;
  detail?: string;
  options?: PromptOption[];
  since: number;
  activity?: { tool: string; file?: string; at: number };
  cwd: string;
  repo?: string;
  branch?: string;
  startedBy?: string;
  /** The user let this terminal control others. */
  granted?: string;
}

export type Waiting =
  | { kind: 'agent_prompt'; session: string; name: string; agent: string; question?: string; options: PromptOption[]; since: number }
  | { kind: 'command'; id: string; name: string; line: string; cwd: string; by?: string; since: number };

export interface HostView {
  host: string;
  online: boolean;
  error?: string;
  nexus?: { version: string; pid: number; startedAt: number };
  counts: { terminals: number; agents: number; working: number; needsInput: number; runs: number; waiting: number };
  agents: AgentView[];
  terminals: Array<{ session: string; name: string; cwd: string; command?: string; exited: boolean }>;
  /** Everything waiting on a person: agents' approval menus and command approvals, oldest first. */
  waiting: Waiting[];
  /** null when the host's runs can't be read (orchestration off); `runsNote` says why. */
  runs: RunSummary[] | null;
  runsNote?: string;
  alerts: Events['resource.alert'][];
  mcpCalls: Events['mcp.call'][];
}

export interface Snapshot {
  at: number;
  hosts: HostView[];
  capabilities: typeof CAPABILITIES;
}

class Host {
  sessions = new Map<string, SessionInfo>();
  approvals: CommandApproval[] = [];
  runs: RunSummary[] | null = null;
  runsNote?: string;
  alerts: Events['resource.alert'][] = [];
  mcpCalls: Events['mcp.call'][] = [];
  hello?: HelloResult;
  retry?: NodeJS.Timeout;
  backoff = 0;
  runsTimer?: NodeJS.Timeout;

  constructor(readonly link: NexusLink) {}
}

export class Viewport extends EventEmitter<{ change: [host: string] }> {
  private hosts: Host[];
  private stopped = false;

  constructor(
    targets: Target[] | NexusLink[],
    private retryMs = { first: 2_000, max: 60_000 },
    private runsRecheckMs = 30_000,
  ) {
    super();
    this.hosts = targets.map((t) => new Host(t instanceof NexusLink ? t : new NexusLink(t)));
  }

  /** Connect every host; resolves once each has answered or failed its first try. */
  async start(): Promise<void> {
    await Promise.all(this.hosts.map((h) => this.connect(h)));
  }

  stop() {
    this.stopped = true;
    for (const h of this.hosts) {
      clearTimeout(h.retry);
      clearTimeout(h.runsTimer);
      h.link.removeAllListeners();
      h.link.close();
    }
  }

  snapshot(): Snapshot {
    return { at: Date.now(), hosts: this.hosts.map((h) => view(h)), capabilities: CAPABILITIES };
  }

  private async connect(h: Host): Promise<void> {
    if (this.stopped) return;
    const link = h.link;
    link.removeAllListeners();
    link.on('event', (name, params) => this.apply(h, name, params));
    link.on('down', () => {
      this.changed(h);
      this.later(h);
    });
    try {
      h.hello = await link.open();
      const [sessions, approvals] = await Promise.all([
        link.request<SessionInfo[]>('list'),
        link.request<CommandApproval[]>('workspace.approvals'),
      ]);
      h.sessions = new Map(sessions.map((s) => [s.id, s]));
      h.approvals = approvals;
      await this.readRuns(h);
      h.backoff = 0;
      this.changed(h);
    } catch (e) {
      link.lastError = (e as Error).message;
      link.close();
      this.changed(h);
      this.later(h);
    }
  }

  private later(h: Host) {
    if (this.stopped) return;
    clearTimeout(h.retry);
    h.backoff = Math.min(h.backoff ? h.backoff * 2 : this.retryMs.first, this.retryMs.max);
    // Not unref'd: in `npm run viewport --watch` this timer is all that keeps the process up while nexusd restarts.
    // stop() clears it.
    h.retry = setTimeout(() => void this.connect(h), h.backoff);
  }

  private async readRuns(h: Host) {
    try {
      h.runs = await h.link.request<RunSummary[]>('run.list');
      h.runsNote = undefined;
    } catch (e) {
      h.runs = null;
      h.runsNote = (e as Error).message;
      // Turning orchestration on sends no event, so ask again now and then until runs can be read.
      if (h.link.online && !this.stopped) {
        clearTimeout(h.runsTimer);
        h.runsTimer = setTimeout(() => void this.readRuns(h).then(() => this.changed(h)), this.runsRecheckMs);
        h.runsTimer.unref();
      }
    }
  }

  private apply(h: Host, name: string, params: unknown) {
    switch (name) {
      case 'session.created':
      case 'session.updated': {
        const s = params as SessionInfo;
        h.sessions.set(s.id, s);
        break;
      }
      case 'session.exited': {
        const p = params as Events['session.exited'];
        const s = h.sessions.get(p.sessionId);
        if (s) h.sessions.set(s.id, { ...s, exited: true, exitCode: p.exitCode });
        break;
      }
      case 'session.removed':
        h.sessions.delete((params as Events['session.removed']).sessionId);
        break;
      case 'agent.state': {
        // session.updated brings the whole agent (its menu's options too); this keeps the state current meanwhile.
        const p = params as Events['agent.state'];
        const s = h.sessions.get(p.sessionId);
        if (s?.agent) {
          const leftMenu = p.to !== 'needs-input';
          s.agent = { ...s.agent, state: p.to, detail: p.detail, since: p.at, ...(leftMenu ? { options: undefined } : {}) };
        }
        break;
      }
      case 'workspace.approvals':
        h.approvals = (params as Events['workspace.approvals']).approvals;
        break;
      case 'run.changed':
        // Runs change in bursts (every task's step): read them again once it settles.
        clearTimeout(h.runsTimer);
        h.runsTimer = setTimeout(() => void this.readRuns(h).then(() => this.changed(h)), 250);
        h.runsTimer.unref();
        return;
      case 'resource.alert':
        h.alerts = [params as Events['resource.alert'], ...h.alerts].slice(0, KEEP_RECENT);
        break;
      case 'mcp.call':
        h.mcpCalls = [params as Events['mcp.call'], ...h.mcpCalls].slice(0, KEEP_RECENT);
        break;
      default:
        return;
    }
    this.changed(h);
  }

  private changed(h: Host) {
    this.emit('change', h.link.name);
  }
}

function view(h: Host): HostView {
  const all = [...h.sessions.values()];
  const live = all.filter((s) => !s.exited);
  const agents: AgentView[] = live
    .filter((s) => s.agent && s.agent.state !== 'none')
    .map((s) => ({
      session: s.id,
      name: s.name,
      agent: s.agent!.id,
      state: s.agent!.state,
      ...(s.agent!.detail ? { detail: s.agent!.detail } : {}),
      ...(s.agent!.options?.length ? { options: s.agent!.options } : {}),
      since: s.agent!.since,
      ...(s.agent!.activity ? { activity: s.agent!.activity } : {}),
      cwd: s.cwd,
      ...(s.context?.gitRoot ? { repo: s.context.gitRoot } : {}),
      ...(s.context?.gitBranch ? { branch: s.context.gitBranch } : {}),
      ...(s.parent ? { startedBy: s.parent } : {}),
      ...(s.granted ? { granted: s.granted } : {}),
    }));
  const agentIds = new Set(agents.map((a) => a.session));
  const waiting: Waiting[] = [
    ...agents
      .filter((a) => a.state === 'needs-input')
      .map((a): Waiting => ({ kind: 'agent_prompt', session: a.session, name: a.name, agent: a.agent, ...(a.detail ? { question: a.detail } : {}), options: a.options ?? [], since: a.since })),
    ...h.approvals.map((c): Waiting => ({ kind: 'command', id: c.id, name: c.name, line: c.line, cwd: c.cwd, ...(c.by ? { by: c.by.name } : {}), since: c.at })),
  ].sort((a, b) => a.since - b.since);
  const online = h.link.online;
  return {
    host: h.link.name,
    online,
    ...(!online && h.link.lastError ? { error: h.link.lastError } : {}),
    ...(h.hello ? { nexus: { version: h.hello.nexusVersion, pid: h.hello.pid, startedAt: h.hello.startedAt } } : {}),
    counts: {
      terminals: live.length,
      agents: agents.length,
      working: agents.filter((a) => a.state === 'working').length,
      needsInput: agents.filter((a) => a.state === 'needs-input').length,
      runs: h.runs?.filter((r) => r.state === 'running' || r.state === 'paused').length ?? 0,
      waiting: waiting.length,
    },
    agents,
    terminals: all
      .filter((s) => !agentIds.has(s.id))
      .map((s) => ({ session: s.id, name: s.name, cwd: s.cwd, ...(s.command?.running && s.command.line ? { command: s.command.line } : {}), exited: s.exited })),
    waiting,
    runs: h.runs,
    ...(h.runsNote ? { runsNote: h.runsNote } : {}),
    alerts: h.alerts,
    mcpCalls: h.mcpCalls,
  };
}

/** A host as a few lines of text (the CLI's output). */
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function describeHost(h: HostView): string {
  if (!h.online) return `${h.host}: offline${h.error ? ` (${h.error})` : ''}`;
  const c = h.counts;
  const lines = [
    `${h.host}: Nexus ${h.nexus?.version}, ${count(c.terminals, 'terminal')}, ${count(c.agents, 'agent')} (${c.working} working, ${c.needsInput} need input), ${count(c.runs, 'active run')}`,
  ];
  for (const a of h.agents) lines.push(`  ${a.state.padEnd(11)} ${a.agent.padEnd(8)} ${a.name}${a.branch ? `  [${a.branch}]` : ''}  ${a.cwd}`);
  if (h.waiting.length) lines.push('  waiting on you:');
  for (const w of h.waiting)
    lines.push(
      w.kind === 'agent_prompt'
        ? `    ${w.name} asks: ${w.question ?? '(a menu)'}${w.options.length ? `  [${w.options.map((o) => `${o.key} ${o.label}`).join(' | ')}]` : ''}`
        : `    run command ${w.name}: ${w.line}${w.by ? ` (asked by ${w.by})` : ''}`,
    );
  if (h.runs === null) lines.push(`  runs: ${h.runsNote}`);
  for (const r of h.runs ?? []) if (r.state !== 'archived') lines.push(`  run ${r.name} (${r.mode}, ${r.state}): ${r.counts.done}/${r.counts.total} done`);
  return lines.join('\n');
}

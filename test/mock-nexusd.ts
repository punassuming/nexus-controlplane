/**
 * A stand-in for nexusd's socket, as punassuming/nexus 0.23.0 serves it (daemon/src/server.ts): length-prefixed
 * frames, hello with the admin token (written to `<socket>.token`, as nexusd does) or a terminal's, the version
 * check, the methods the viewport reads, and events broadcast to every connection that said hello. Every request
 * is recorded, so a test can show what the control plane never sent.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeJson, FrameDecoder, type CommandApproval, type RunSummary, type SessionInfo } from '../src/nexusd/protocol.ts';

export const ADMIN = 'admin-token-0123456789abcdef';
export const TERMINAL = 'terminal-token';

export function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    name: id,
    cwd: `/work/${id}`,
    pid: 100,
    createdAt: 1,
    agent: null,
    command: null,
    exited: false,
    exitCode: null,
    context: { gitRoot: '/work', gitBranch: 'main' },
    ...over,
  };
}

export class MockNexusd {
  readonly dir = mkdtempSync(join(tmpdir(), 'cp-nexusd-'));
  readonly socket = join(this.dir, 'nexus.sock');
  version = '0.23.0';
  compatibleFrom = '0.15.0';
  orchestration = true;
  sessions: SessionInfo[] = [];
  approvals: CommandApproval[] = [];
  runs: RunSummary[] = [];
  requests: string[] = [];
  private server?: Server;
  private conns = new Set<{ socket: Socket; access?: string }>();

  async start() {
    writeFileSync(`${this.socket}.token`, ADMIN + '\n', { mode: 0o600 });
    this.server = createServer((s) => this.accept(s));
    await new Promise<void>((r) => this.server!.listen(this.socket, r));
  }

  async stop() {
    this.dropAll();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  /** Every connection lost at once, as when nexusd restarts. */
  dropAll() {
    for (const c of this.conns) c.socket.destroy();
    this.conns.clear();
  }

  emit(event: string, params: unknown) {
    for (const c of this.conns) if (c.access) c.socket.write(encodeJson({ t: 'evt', event, params }));
  }

  private accept(socket: Socket) {
    const conn: { socket: Socket; access?: string } = { socket };
    this.conns.add(conn);
    socket.on('close', () => this.conns.delete(conn));
    socket.on('error', () => {});
    const decoder = new FrameDecoder((m) => {
      if (m.t !== 'req') return;
      this.requests.push(m.method);
      let result: unknown;
      try {
        result = this.answer(conn, m.method, (m.params ?? {}) as Record<string, any>);
      } catch (e) {
        socket.write(encodeJson({ t: 'res', id: m.id, error: { message: (e as Error).message } }));
        return;
      }
      socket.write(encodeJson({ t: 'res', id: m.id, result }));
    });
    socket.on('data', (d) => decoder.push(d as Buffer));
  }

  private answer(conn: { access?: string }, method: string, p: Record<string, any>): unknown {
    if (method === 'hello') {
      if (p.token === ADMIN) conn.access = 'admin';
      else if (p.token === TERMINAL) conn.access = 'session';
      else if (!(p.token === undefined && conn.access)) throw new Error('unauthenticated: no valid token (run inside a Nexus terminal, or as the user who runs nexusd)');
      const tooOld = p.nexusVersion && cmp(p.nexusVersion, this.compatibleFrom) < 0;
      return {
        version: 1,
        pid: 4242,
        startedAt: 1000,
        access: conn.access,
        ...(conn.access === 'session' ? { sessionId: 't1' } : {}),
        nexusVersion: this.version,
        compatibleFrom: this.compatibleFrom,
        ...(tooOld ? { mismatch: `Nexus ${p.nexusVersion} is too old` } : {}),
      };
    }
    if (!conn.access) throw new Error('unauthenticated: send hello with a token first');
    switch (method) {
      case 'daemon.info':
        return { nexusVersion: this.version, compatibleFrom: this.compatibleFrom, protocol: 1, pid: 4242, startedAt: 1000, platform: 'linux' };
      case 'list':
        return this.sessions;
      case 'workspace.approvals':
        return this.approvals;
      case 'run.list':
        if (!this.orchestration) throw new Error('orchestration_off: orchestration is off in Nexus settings (orchestration.enabled)');
        return this.runs;
      default:
        throw new Error(`unknown method ${method}`);
    }
  }
}

function cmp(a: string, b: string) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return Math.sign((pa[i] ?? 0) - (pb[i] ?? 0));
  return 0;
}

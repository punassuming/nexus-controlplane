/**
 * A connection to one nexusd, the way the Nexus app makes one: its socket with the admin token on this machine, or
 * `ssh <host> nexus bridge` for a Nexus server elsewhere (the app's Connect to Server). Nexus's MCP server answers
 * only a terminal's own token, and a terminal's token works only inside that terminal, so this is the one way a
 * program outside Nexus sees every terminal, agent, run and approval.
 *
 * That access is the user's own, so the link holds itself to a fixed list of methods (NEXUS_METHODS) and refuses
 * any other before it is sent: a bug or a request elsewhere in the control plane can't reach settings,
 * integrations, privacy or history through it. Adding a method is a deliberate change to that list.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import {
  COMPATIBLE_FROM,
  encodeJson,
  FrameDecoder,
  incompatibility,
  PROTOCOL_VERSION,
  TESTED_WITH,
  type ControlMessage,
  type Events,
  type HelloResult,
} from './protocol.ts';

/**
 * Every nexusd method the control plane may call. Today: looking only (the viewport). Starting, prompting,
 * typing, pausing and stopping come with the approval-gated control in a later phase (docs/DESIGN.md).
 */
export const NEXUS_METHODS = new Set(['daemon.info', 'list', 'workspace.approvals', 'run.list', 'resources']);

const HANDSHAKE_MS = 10_000;
const REQUEST_MS = 30_000;

export type Target = { kind: 'local'; socket?: string; token?: string } | { kind: 'ssh'; host: string; ssh?: string[]; nexus?: string };

/** `local`, `local:<socket path>` or `ssh:<host>`, as CONTROLPLANE_NEXUS lists them (comma-separated). */
export function parseTargets(spec: string): Target[] {
  return spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s): Target => {
      if (s === 'local') return { kind: 'local' };
      if (s.startsWith('local:')) return { kind: 'local', socket: s.slice(6) };
      if (s.startsWith('ssh:') && /^[A-Za-z0-9_.@-]{1,253}$/.test(s.slice(4))) return { kind: 'ssh', host: s.slice(4) };
      throw new Error(`CONTROLPLANE_NEXUS: ${JSON.stringify(s)} is not local, local:<socket> or ssh:<host>`);
    });
}

export const targetName = (t: Target) => (t.kind === 'ssh' ? t.host : 'local');

/** Where nexusd listens on this machine, as Nexus's own paths.ts works it out. */
export function defaultSocket(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NEXUS_SOCKET) return env.NEXUS_SOCKET;
  const user = safeName(userName(env));
  if (process.platform === 'win32') return `\\\\.\\pipe\\nexus-${user}-${readFileSync(join(stateDir(env), 'pipe-id'), 'utf8').trim()}`;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, `nexus-${user}.sock`);
  return join(tmpdir(), `nexus-${process.getuid?.() ?? user}`, 'nexus.sock');
}

/** The admin token nexusd writes for the app and the `nexus` command: next to the socket, or in the state folder on Windows. */
export function adminToken(socket: string, env: NodeJS.ProcessEnv = process.env): string {
  // In a Nexus terminal, a program gets that terminal's rights, never the user's: Nexus's own rule (clientToken).
  if (env.NEXUS_SESSION_ID && env.NEXUS_ADMIN !== '1')
    throw new Error('the control plane is running inside a Nexus terminal: run it outside Nexus, or set NEXUS_ADMIN=1 if that is deliberate');
  const file =
    process.platform !== 'win32' && !socket.startsWith('\\\\')
      ? `${socket}.token`
      : join(stateDir(env), `token-${createHash('sha256').update(socket).digest('hex').slice(0, 12)}`);
  let token: string;
  try {
    token = readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(`no Nexus here: nexusd keeps its token at ${file}, and there is none (start Nexus, or link to it with ssh:<host>)`);
  }
  if (!token) throw new Error(`${file} is empty: start Nexus once so nexusd writes its token`);
  return token;
}

export interface LinkEvents {
  event: [name: keyof Events | string, params: unknown];
  up: [hello: HelloResult];
  down: [reason: string];
}

/**
 * One nexusd. `open()` connects and says hello; `request()` calls an allowed method; `event` carries everything
 * nexusd broadcasts. On a lost connection it says `down` and fails what was pending; it does not reconnect by
 * itself (the viewport decides when to try again).
 */
export class NexusLink extends EventEmitter<LinkEvents> {
  private stream?: Duplex;
  private child?: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  hello?: HelloResult;
  lastError?: string;

  constructor(readonly target: Target, private env: NodeJS.ProcessEnv = process.env) {
    super();
  }

  get name() {
    return targetName(this.target);
  }

  get online() {
    return !!this.stream && !!this.hello;
  }

  async open(): Promise<HelloResult> {
    this.close();
    const { stream, token } = await this.connect();
    this.stream = stream;
    const decoder = new FrameDecoder((m) => this.receive(m));
    stream.on('data', (chunk: Buffer) => {
      try {
        decoder.push(chunk);
      } catch (e) {
        this.fail(`bad data from nexusd: ${(e as Error).message}`);
      }
    });
    stream.on('error', (e) => this.fail(e.message));
    stream.on('close', () => this.fail('connection closed'));
    const hello = (await this.call(
      'hello',
      {
        client: 'nexus-controlplane',
        version: PROTOCOL_VERSION,
        ...(token ? { token } : {}),
        nexusVersion: TESTED_WITH,
        compatibleFrom: COMPATIBLE_FROM,
      },
      HANDSHAKE_MS,
    )) as HelloResult;
    const why = hello.mismatch ?? incompatibility(hello);
    if (why) {
      this.fail(`version_mismatch: ${why}`);
      throw new Error(`version_mismatch: ${why}`);
    }
    // The viewport needs everything; a terminal's token would show one terminal's corner as if it were all of Nexus.
    if (hello.access !== 'admin') {
      this.fail('not_admin: nexusd granted a terminal\'s access, not the user\'s');
      throw new Error("not_admin: nexusd granted a terminal's access, not the user's");
    }
    this.hello = hello;
    this.lastError = undefined;
    this.emit('up', hello);
    return hello;
  }

  /** An allowed method; anything else is refused here, never sent. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (!NEXUS_METHODS.has(method)) return Promise.reject(new Error(`not_allowed: the control plane does not call ${method}`));
    if (!this.online) return Promise.reject(new Error(`offline: ${this.name}: ${this.lastError ?? 'not connected'}`));
    return this.call(method, params, REQUEST_MS) as Promise<T>;
  }

  close() {
    const stream = this.stream;
    this.stream = undefined;
    this.hello = undefined;
    stream?.destroy();
    this.child?.kill();
    this.child = undefined;
  }

  private async connect(): Promise<{ stream: Duplex; token?: string }> {
    const t = this.target;
    if (t.kind === 'local') {
      const socket = t.socket ?? defaultSocket(this.env);
      // Never talk to a socket another user put there (Nexus's foreignSocket).
      if (process.platform !== 'win32' && process.getuid) {
        const owner = (() => {
          try {
            return lstatSync(socket).uid;
          } catch {
            return undefined;
          }
        })();
        if (owner !== undefined && owner !== process.getuid()) throw new Error(`${socket} belongs to another user; refusing to connect`);
      }
      const token = t.token ?? adminToken(socket, this.env);
      const stream = await new Promise<Duplex>((resolve, reject) => {
        const s = createConnection(socket);
        s.once('error', (e) => reject(new Error(`nexusd is not running at ${socket} (${e.message})`)));
        s.once('connect', () => {
          s.removeAllListeners('error');
          resolve(s);
        });
      });
      return { stream, token };
    }
    // The bridge authenticates with that machine's admin token itself; our hello carries none (DaemonClient.over).
    // BatchMode: a host that wants a password or a new host key fails with a message, never a hidden prompt.
    const [cmd, ...pre] = t.ssh ?? ['ssh'];
    const child = spawn(cmd!, [...pre, '-o', 'BatchMode=yes', '--', t.host, t.nexus ?? 'nexus', 'bridge'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let stderr = '';
    child.stderr!.on('data', (d) => (stderr = (stderr + String(d)).slice(-2000)));
    child.on('exit', (code) => this.fail(`ssh ${t.host} exited (${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
    // Duplex.from pairs a Readable and a Writable at run time; its types only list the web-stream pair.
    return { stream: Duplex.from({ readable: child.stdout!, writable: child.stdin! } as unknown as Parameters<typeof Duplex.from>[0]) };
  }

  private call(method: string, params: unknown, ms: number): Promise<unknown> {
    const stream = this.stream;
    if (!stream) return Promise.reject(new Error(`offline: ${this.name}`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout: ${method} took over ${ms / 1000} s`));
      }, ms);
      this.pending.set(id, { resolve, reject, timer });
      stream.write(encodeJson({ t: 'req', id, method, params }));
    });
  }

  private receive(m: ControlMessage) {
    if (m.t === 'res') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error.message));
      else p.resolve(m.result);
    } else if (m.t === 'evt') this.emit('event', m.event, m.params);
  }

  private fail(reason: string) {
    if (!this.stream && !this.pending.size) return;
    this.lastError = reason;
    const was = this.online;
    this.stream?.destroy();
    this.stream = undefined;
    this.hello = undefined;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(`offline: ${reason}`));
    }
    this.pending.clear();
    if (was) this.emit('down', reason);
  }
}

function userName(env: NodeJS.ProcessEnv): string {
  try {
    return userInfo().username;
  } catch {
    return env.USERNAME || env.USER || env.LOGNAME || 'user';
  }
}

function stateDir(env: NodeJS.ProcessEnv): string {
  if (env.NEXUS_STATE_DIR) return env.NEXUS_STATE_DIR;
  if (process.platform === 'win32') return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'nexus');
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'nexus');
}

const safeName = (name: string) => name.replace(/[^A-Za-z0-9_.-]/g, '_') || 'user';

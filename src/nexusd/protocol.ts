/**
 * nexusd's own protocol, the one the Nexus app and the `nexus` command speak (punassuming/nexus
 * packages/protocol: framing.ts, messages.ts, versions.ts, at 0.23.0). Only the part the control plane uses is
 * copied here: frames, hello, and the shapes of the methods and events in NEXUS_METHODS / the viewport.
 *
 * Wire format (integers big-endian): u32 length (kind + body), u8 kind, body. A JSON body is one ControlMessage;
 * a DATA body (terminal bytes) is u8 idLength, id, payload. The control plane never attaches to a terminal, so it
 * only ever reads DATA frames to skip them.
 */

/** The Nexus version these shapes were copied from, and the oldest nexusd the control plane works with. */
export const TESTED_WITH = '0.23.0';
export const COMPATIBLE_FROM = '0.23.0';
export const PROTOCOL_VERSION = 1;

export const FrameKind = { Json: 0, Data: 1 } as const;
/** nexusd's own cap: a longer frame means a corrupt stream. */
export const MAX_FRAME_SIZE = 64 * 1024 * 1024;

export type ControlMessage =
  | { t: 'req'; id: number; method: string; params?: unknown }
  | { t: 'res'; id: number; result?: unknown; error?: { message: string } }
  | { t: 'evt'; event: string; params: unknown };

export function encodeJson(message: ControlMessage): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const out = Buffer.allocUnsafe(5 + body.length);
  out.writeUInt32BE(1 + body.length, 0);
  out.writeUInt8(FrameKind.Json, 4);
  body.copy(out, 5);
  return out;
}

/** Feed it chunks as they arrive; it calls back once per whole JSON frame and skips terminal data. */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly onMessage: (message: ControlMessage) => void) {}

  push(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    let offset = 0;
    while (this.buffer.length - offset >= 4) {
      const length = this.buffer.readUInt32BE(offset);
      if (length < 1 || length > MAX_FRAME_SIZE) throw new Error(`invalid frame length ${length}`);
      if (this.buffer.length - offset - 4 < length) break;
      const kind = this.buffer.readUInt8(offset + 4);
      const body = this.buffer.subarray(offset + 5, offset + 4 + length);
      offset += 4 + length;
      if (kind === FrameKind.Json) this.onMessage(JSON.parse(body.toString('utf8')) as ControlMessage);
      else if (kind !== FrameKind.Data) throw new Error(`unknown frame kind ${kind}`);
    }
    this.buffer = offset === this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(offset);
  }
}

/** Why two versions can't work together, as nexusd's versions.ts decides it; undefined when they can. */
export function incompatibility(peer: { nexusVersion?: string; compatibleFrom?: string }): string | undefined {
  const theirs = peer.nexusVersion;
  if (!theirs) return `nexusd says no version: it is older than ${COMPATIBLE_FROM}, update Nexus`;
  if (compareVersions(theirs, COMPATIBLE_FROM) < 0) return `Nexus ${theirs} is older than the control plane needs (${COMPATIBLE_FROM}): update Nexus`;
  if (peer.compatibleFrom && compareVersions(TESTED_WITH, peer.compatibleFrom) < 0)
    return `Nexus ${theirs} no longer works with clients from ${TESTED_WITH} (it needs ${peer.compatibleFrom}): update the control plane`;
  return undefined;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

// Shapes, as messages.ts / runs.ts / workspace.ts have them at 0.23.0 (fields the control plane doesn't read left out).

export type AgentState = 'none' | 'idle' | 'working' | 'needs-input' | 'done' | 'error';

export interface PromptOption {
  key: string;
  label: string;
  kind: 'approve' | 'deny' | 'other';
  selected?: boolean;
}

export interface AgentInfo {
  id: string;
  displayName: string;
  state: AgentState;
  detail?: string;
  options?: PromptOption[];
  since: number;
  activity?: { tool: string; file?: string; at: number };
}

export interface SessionInfo {
  id: string;
  name: string;
  cwd: string;
  pid: number;
  createdAt: number;
  agent: AgentInfo | null;
  command: { line: string | null; running: boolean; exitCode?: number | null } | null;
  exited: boolean;
  exitCode: number | null;
  parent?: string;
  granted?: 'terminal' | 'agents';
  context?: { gitRoot?: string; gitBranch?: string; host?: string } | null;
  [key: string]: unknown;
}

export interface CommandApproval {
  id: string;
  root: string;
  name: string;
  line: string;
  cwd: string;
  by?: { session: string; name: string; agent?: string };
  at: number;
}

export interface RunSummary {
  id: string;
  name: string;
  root: string;
  lead?: string;
  leadName?: string;
  createdAt: number;
  state: 'draft' | 'running' | 'paused' | 'done' | 'archived';
  counts: { total: number; done: number; working: number; waiting: number; asks: number };
  mode: string;
  endedAt?: number;
  outcome?: string;
}

export interface HelloResult {
  version: number;
  pid: number;
  startedAt: number;
  access: 'admin' | 'session';
  sessionId?: string;
  nexusVersion: string;
  compatibleFrom: string;
  mismatch?: string;
}

/** The events the viewport follows (an admin connection gets every event nexusd sends). */
export interface Events {
  'session.created': SessionInfo;
  'session.updated': SessionInfo;
  'session.exited': { sessionId: string; exitCode: number | null };
  'session.removed': { sessionId: string };
  'agent.state': { sessionId: string; name: string; agent: string; from: AgentState; to: AgentState; detail?: string; at: number };
  'workspace.approvals': { approvals: CommandApproval[] };
  'run.changed': { run: string };
  'resource.alert': { sessionId: string; name: string; agent?: string; kind: 'cpu' | 'memory'; value: number; limit: number };
  'mcp.call': { sessionId?: string; name?: string; agent?: string; tool: string; target?: string; ok: boolean; error?: string; at: number };
  'app.quit': Record<string, never>;
}

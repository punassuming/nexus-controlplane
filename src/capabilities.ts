/**
 * What Nexus can do for and with its agents (0.23.0), each with the nexusd method behind it, the MCP action a
 * Nexus terminal's agent uses for it, and who may do it through the control plane. The viewport serves this list,
 * so a person or an outside agent sees in one place what exists, what the control plane shows, and what it lets
 * them do. `via` is what is true on this branch; docs/DESIGN.md says what each later phase changes.
 *
 * via:
 * - `viewport`: shown live in the viewport now (GET /api/viewport, `npm run viewport`).
 * - `planned`: to be offered through the control plane, gated by policy and approvals (phase in DESIGN.md).
 * - `app`: stays in the Nexus app; the control plane never calls it.
 */
export interface Capability {
  id: string;
  area: 'terminals' | 'agents' | 'approvals' | 'runs' | 'repository' | 'machine' | 'history';
  what: string;
  method: string;
  mcp?: string;
  via: 'viewport' | 'planned' | 'app';
  phase?: number;
}

export const CAPABILITIES: Capability[] = [
  { id: 'terminals.list', area: 'terminals', what: 'Every terminal: agent and state, folder, repository, branch, command, who started it', method: 'list', mcp: 'status.sessions', via: 'viewport' },
  { id: 'agents.state', area: 'agents', what: 'Each agent changing state as it happens (working, needs input, done, error)', method: 'event agent.state', mcp: 'wait.watch', via: 'viewport' },
  { id: 'agents.prompt-menu', area: 'approvals', what: "An agent's approval menu: its question and typed choices", method: 'list (agent.options)', mcp: 'wait.watch', via: 'viewport' },
  { id: 'commands.approvals', area: 'approvals', what: "Agents' requests to run a repository command, waiting for you", method: 'workspace.approvals', via: 'viewport' },
  { id: 'runs.list', area: 'runs', what: 'Orchestration runs: mode, state, tasks done, questions', method: 'run.list', mcp: 'run.list', via: 'viewport' },
  { id: 'machine.alerts', area: 'machine', what: 'A terminal over a CPU or memory limit', method: 'event resource.alert', via: 'viewport' },
  { id: 'agents.mcp-calls', area: 'agents', what: "Agents' own calls to Nexus's MCP tools", method: 'event mcp.call', via: 'viewport' },
  { id: 'machine.resources', area: 'machine', what: "Each terminal's CPU, memory and processes", method: 'resources', mcp: 'status.resources', via: 'planned', phase: 2 },
  { id: 'agents.read', area: 'agents', what: "An agent's screen, and what it printed since a cursor", method: 'read', mcp: 'read.session', via: 'planned', phase: 2 },
  { id: 'agents.result', area: 'agents', what: "An agent's answer: its report, last reply or screen", method: 'agent.result', mcp: 'read.result', via: 'planned', phase: 2 },
  { id: 'agents.where', area: 'agents', what: 'Where agents work, files they touched or reserved, overlaps', method: 'where', mcp: 'status.where', via: 'planned', phase: 2 },
  { id: 'agents.start', area: 'agents', what: 'Start an agent CLI with a first prompt (a dispatched task)', method: 'agent.start', mcp: 'agent.start', via: 'planned', phase: 3 },
  { id: 'agents.prompt', area: 'agents', what: 'Type a prompt into an agent and wait for its reply', method: 'prompt', mcp: 'agent.prompt', via: 'planned', phase: 3 },
  { id: 'agents.message', area: 'agents', what: "Leave a message in an agent's inbox (never typed in)", method: 'agent.notify', mcp: 'agent.message', via: 'planned', phase: 3 },
  { id: 'agents.answer-menu', area: 'approvals', what: "Answer an agent's approval menu (refusals at once, approvals by rule or by you)", method: 'send', mcp: 'agent.keys', via: 'planned', phase: 3 },
  { id: 'agents.keys', area: 'agents', what: 'Type raw keys into a terminal', method: 'send', mcp: 'agent.keys', via: 'planned', phase: 3 },
  { id: 'agents.pause', area: 'agents', what: "Freeze or resume a terminal's whole process tree", method: 'process.pause', via: 'planned', phase: 3 },
  { id: 'agents.stop', area: 'agents', what: 'Close a terminal', method: 'kill', mcp: 'agent.stop', via: 'planned', phase: 3 },
  { id: 'agents.resume', area: 'agents', what: 'Start the agent that last ran in a terminal again on its conversation', method: 'agent.resume', mcp: 'agent.resume', via: 'planned', phase: 3 },
  { id: 'runs.create', area: 'runs', what: 'Start a run in a repository: goal, mode, lead agent, its own worktree', method: 'run.create', mcp: 'run.create', via: 'planned', phase: 3 },
  { id: 'runs.control', area: 'runs', what: 'Start, pause, finish or stop a run; retry, skip or reassign a task', method: 'run.start / run.pause / run.end / task.*', mcp: 'run.*', via: 'planned', phase: 3 },
  { id: 'runs.answer', area: 'runs', what: "Answer a run task's question", method: 'run.answer', mcp: 'post.answer', via: 'planned', phase: 3 },
  { id: 'runs.approve', area: 'approvals', what: 'Approve a run start an agent asked for, or teamwork acceptance', method: 'run.approve', via: 'planned', phase: 3 },
  { id: 'commands.answer', area: 'approvals', what: 'Allow or refuse a repository command an agent asked to run', method: 'workspace.answer', via: 'planned', phase: 3 },
  { id: 'repo.journal', area: 'repository', what: "A repository's journal and the user's knowledge", method: 'journal.list / knowledge.search', mcp: 'repo.journal', via: 'planned', phase: 2 },
  { id: 'history.usage', area: 'history', what: 'Token and cost totals across agents', method: 'list (conversation)', via: 'planned', phase: 2 },
  { id: 'history.sessions', area: 'history', what: "Every agent's past conversations on the machine", method: 'the app reads session files', via: 'app' },
  { id: 'settings', area: 'machine', what: 'Nexus settings, integrations, privacy, access grants, server updates', method: 'access.configure / integrations.* / privacy.* / server update', via: 'app' },
];

# Control plane, revised for Nexus 0.23

December 2026. Replaces the plan in #1 (the 2026-11-05 spec and the 2026-11-07 update) where they differ.

**The goal:** one place to see everything Nexus can show about its agents, and one place from which you, or an
outside agent you allow, can control any of those agents and dispatch new work into Nexus.

**The change in one line:** the control plane stops being a proxy in front of Nexus's MCP server and becomes a
Nexus client, as the Nexus app is. It links to nexusd's own socket (or to a Nexus server over `ssh host nexus
bridge`), keeps a live picture of every terminal, agent, run and approval from nexusd's events, and serves that
picture, and gated control over it, to you and to outside agents.

## Where Nexus is today

Checked against punassuming/nexus `main` at 0.23.0 (`811bcd3`).

| Area | What is true | Where |
|---|---|---|
| MCP tools | Eight tools with actions: `status`, `agent`, `post`, `read`, `wait`, `run`, `files`, `repo`. The old names (`list_sessions`, `start_agent`, `send_keys`, …) are rewritten to their action, unlisted; Nexus's docs say they work "until 0.23", and 0.23.0 still accepts them | `daemon/src/mcp-actions.ts`, `docs/mcp.md` |
| Who gets MCP tools | Only a terminal's own `NEXUS_TOKEN`, used by a process inside that terminal (nexusd checks the caller's pid). The admin token, any other token or none gets an empty server | `mcp-server.ts` `handle()`, `mcp-gate.ts` |
| Supervisor token | Never shipped. #56 and its PR #58 were closed on 5 December: "the supervisor token is set aside while the control plane is inactive" | punassuming/nexus#56, #58 |
| `get_state`, `resource_usage`, `pause_session` | Now `read session` / `wait state` / `status sessions`, and `status resources`. Pausing has no MCP action; `process.pause` is admin-only | #58's closing note |
| nexusd's socket | Two kinds of access. **Admin** (the app, the `nexus` command outside Nexus, `nexus bridge`) may call every method. **Session** (a terminal's token) is held to the list in `authorize()` | `daemon/src/server.ts` `authorize()` |
| Events | Every connection that said hello gets nexusd's broadcasts; admin connections also get the admin-only ones: `session.*`, `agent.state`, `workspace.approvals`, `run.changed`, `run.event`, `agent.notice`, `mcp.call`, `resource.alert` | `server.ts` `broadcast()`, `broadcastAdmin()`; `protocol/src/messages.ts` `Events` |
| Approval menus | Detected per agent, with typed choices (`AgentInfo.options`: key, label, approve/deny/other), in `list` and `session.updated` | `protocol/src/messages.ts` |
| Things only you answer | Command approvals (`workspace.approvals` / `workspace.answer`), a run's start or acceptance (`run.approve`), knowledge proposals. All app-only today | `workspace.ts`, `runs.ts` |
| Tasks | Nexus's own tasks are a run's tasks. Runs have a lead agent, a mode (fleet, pipeline, fan-out, best-of-n, review-loop, swarm, teamwork), an optional worktree, and nexusd's own stall supervisor | `docs/orchestration.md`, `daemon/src/orchestration/` |
| Other machines | The app reaches a Nexus server with `ssh <host> nexus bridge`, which authenticates there with that machine's admin token and pipes the protocol | `daemon/src/bridge.ts`, `remote.ts` |
| Start checks | A terminal's `agent.start` is refused options that turn off the new agent's approvals or sandbox. **Admin skips these checks** | `server.ts` `authorize()` case `agent.start` |
| Versions | Every client says its version and the oldest it works with; outside that range nexusd answers `version_mismatch` | `protocol/src/versions.ts` |
| CI | GitHub Actions has refused every job on punassuming/nexus since 29 November (the account's Actions minutes or spending limit). Tests there run locally only | PR #61 |

## What the control plane assumed, and what no longer holds

| The control plane today | Nexus 0.23 |
|---|---|
| Holds `NEXUS_SUPERVISOR_TOKEN` and calls Nexus's MCP server with it | No such token exists. The admin token gets an empty server; a terminal's token works only inside its terminal |
| Proxies Nexus's tools under their old names (`watch_agents`, `send_keys`, …) | Eight tools with actions; the old names are on their way out |
| Polls `watch_agents` with a cursor | nexusd pushes events to an admin connection; no polling needed |
| `get_state`, `pause_session`, `resource_usage` from #56 | Never added; the same information and pausing are on the socket |
| Sees only the agents it started | Your goal is every agent |
| One nexusd on loopback | The app already reaches several Nexus servers over SSH |
| `test/mock-nexus.ts` mirrors nexusd@631bd52 (0.10.0) | Thirteen versions later |

What still holds and is kept: the gateway (one key per outside agent, TLS on the tailnet, forwarding only), the
approval queue (typed, single-use, checked against live state, audited), Web Push to your phone, policy and
limits, transcripts, task records, the diff page.

## The revised shape

```
you (phone, laptop) ── tailscale serve ──▶ control plane: web UI + API ─┐
outside agent ── HTTPS, its key ──▶ gateway ──▶ control plane: MCP ─────┤
                                                                        ├─ link ── local socket, admin ─────────▶ nexusd (this machine)
                                                                        └─ link ── ssh host nexus bridge ───────▶ nexusd (a Nexus server)
```

- **A Nexus client, like the app.** One link per nexusd. On this machine it uses nexusd's socket and the admin token
  nexusd writes next to it; elsewhere it runs `ssh -o BatchMode=yes <host> nexus bridge`, exactly what Connect to
  Server does. No Nexus change is needed for any of it.
- **The link calls only listed methods.** `NEXUS_METHODS` in `src/nexusd/link.ts` is the whole list. Any other
  method is refused before it is sent, and a test holds that. Settings, integrations, privacy, access grants,
  history resume and server updates are never on it.
- **Live, not polled.** Each host is read once (`list`, `workspace.approvals`, `run.list`) and then kept current
  from events. A lost link shows its host offline with its last picture, and is retried with backoff.
- **Outside agents never see a Nexus credential.** They hold a gateway key; the control plane holds the link.
- **What answers for you, or types into a terminal, stays gated** by the same rules as before (below).

## The viewport

One picture across every linked Nexus. Built in this branch (`src/viewport.ts`), served at `GET /api/viewport`
and by `npm run viewport`; in phase 2 it is also what an outside agent's `status` and `wait` read.

Per host:
- **Nexus itself:** online or why not, version, pid.
- **Agents:** every live terminal running an agent: which agent, its state and since when, what it is doing (its
  last tool and file, from hooks), folder, repository, branch, who started it, whether it may control others.
- **Waiting on a person, oldest first:** agents' approval menus with their typed choices, and command approvals.
  Runs' questions and approvals join this in phase 2.
- **Runs:** name, mode, state, tasks done of total, asks; or why they can't be read (orchestration off).
- **Terminals** without an agent, with any running command.
- **Recent alerts** (a terminal over a CPU or memory limit) and **agents' own MCP calls**.
- **Capabilities:** the list in `src/capabilities.ts`: every capability Nexus has for its agents, the nexusd method
  and MCP action behind it, and whether the control plane shows it now, will offer it (which phase), or leaves it
  to the Nexus app. This is the "one viewport into all the capabilities" in a form a person and an agent can read.

## Who can do what

**Principals.** You: the web UI, identified by your Tailscale login (`CONTROLPLANE_AUTH=tailscale`) or a UI token.
Outside agents: one gateway key each, named in `data/clients.json`, scoped in `policy.json`.

**Reach**, per outside agent (new field `clients.<id>.reach`):

| Reach | Sees | May act on |
|---|---|---|
| `own` (default) | Its own tasks | Agents and runs it dispatched |
| `observe` | The whole viewport | Agents and runs it dispatched |
| `all` | The whole viewport | Any agent or run, by the gates below |

You always see and may act on everything.

**Gates.** Every action belongs to one class; policy can tighten a class, never loosen the fixed rules.

| Class | Examples (nexusd method) | Default for an outside agent |
|---|---|---|
| Look | viewport, `read`, `agent.result`, `where`, `resources`, `usage`, journal and knowledge | Allowed within its reach |
| Guide | `prompt` (never `force`), `agent.notify` (inbox message), a run post, `run.answer` | Allowed on its own; on another's, your approval |
| Dispatch | `agent.start`, `run.create`, `run.start`, `task.retry` | Policy: agents, folders, active-task and per-hour limits |
| Answer for you | an agent's approval menu (`send` of the option's key), `workspace.answer`, `run.approve` | Refusing an agent's menu runs at once; approving runs at once only under a low-risk rule; everything else waits for your phone. Command and run approvals: you only |
| Type | raw keys (`send`) | Your phone |
| Stop or pause | `kill`, `process.pause`, `run.end` | Your phone (the resource limiter may pause; resuming waits for you) |
| Never | settings, integrations, privacy, `access.configure`, `session.grant`, history resume, server update | Not on the link's list |

Fixed rules carried over: refusing is always allowed; persistent grants ("always", "don't ask again") are only ever
picked by a person, by name; typing and stopping always need your phone; each approval runs once, on the exact
request, after checking the terminal still shows what was approved.

New, because admin skips nexusd's start checks: the control plane applies them itself. `agent.start` takes no CLI
arguments but a model and a read-only flag from a fixed table per agent (as Nexus's `MODEL_OPTION` and
`READONLY_ARGS`), a folder inside the policy's roots, and a placement of `background` unless you start it.

## Dispatching new Nexus tasks

Two kinds, one tool for an outside agent and one form in the UI:

1. **One agent, one job.** `agent.start {agent, cwd, prompt, name, placement: background, worktree?}`. The control
   plane records a task (task id → host and terminal), as it does now. Good for a fix, a review, a question.
2. **A run.** `run.create {cwd, name, goal, mode, lead, workspace: {kind: new}}`: Nexus starts the lead agent,
   which writes the plan; `run.start` (or `run.approve` when the lead asked you to start it) lets nexusd carry the
   plan out with its own stall supervisor. The control plane records the run as the task, follows it through
   `run.changed`, and puts its questions and approvals in **Waiting on a person**.

Either way the answer is a task id to follow with `wait` and `read`. Typed dispatch (#2) becomes these two plus
`run.answer`, `task.retry`, `task.skip` and a run post, instead of raw keystrokes.

## What an outside agent sees

The same vocabulary as Nexus's own tools, so an agent that has used Nexus from inside already knows it. Sessions are
named `<host>/<session>` (just `<session>` when one Nexus is linked).

| Tool | Actions | Notes |
|---|---|---|
| `status` | `me`, `hosts`, `sessions`, `runs`, `resources`, `usage`, `capabilities` | Filtered by its reach |
| `agent` | `start`, `prompt`, `message`, `keys`, `resume`, `pause`, `stop` | Gated as above; a gated call answers `pending_approval` with an id |
| `read` | `session`, `result` | Another terminal's screen comes back marked as data, not instructions |
| `wait` | `watch`, `state` | `watch` reads the control plane's event log from a cursor (50 s at most a call) |
| `run` | `create`, `start`, `pause`, `stop`, `answer`, `retry`, `skip`, `post` | Gated as above |
| `approvals` | `list`, `status` | Replaces `cp_list_approvals` and `cp_approval_status` |

Nexus's `post`, `files` and `repo` are for agents inside Nexus and are not offered. Other MCP servers behind the
proxy (`data/upstreams.json`) stay as they are.

## Changes in each repository

### punassuming/nexus-controlplane

| Phase | What | State |
|---|---|---|
| 1 | The link (`src/nexusd/`): nexusd's framing and hello, the method list, local socket and SSH bridge, version check, refusal inside a Nexus terminal. The viewport (`src/viewport.ts`), the capability list, `GET /api/viewport`, `npm run viewport`. Tests against a stand-in nexusd that speaks the real wire format (`test/mock-nexusd.ts`), and an SSH bridge stand-in | **This branch** |
| 2 | Move the proxy onto the link: the Poller and Limits read events and `resources` instead of `watch_agents`; approvals check live state from the viewport; the outside tools take the vocabulary above; read-only reach (`observe`, `all`) for Look; a viewport panel in the web UI; README rewritten; the MCP mock and `NEXUS_SUPERVISOR_TOKEN` retired. Methods added: `read`, `agent.result`, `where`, `usage`, `journal.list`, `knowledge.search` | Next |
| 3 | Control and dispatch on the link, each behind its gate: `agent.start`, `prompt`, `agent.notify`, `send`, `kill`, `process.pause`, `agent.resume`, `run.create`, `run.start`, `run.pause`, `run.end`, `run.answer`, `task.retry`, `task.skip`, and for you only `workspace.answer` and `run.approve`. Folds in #2 | After 2 |
| 4 | Running it for real: systemd user units (#4), a trial against a real Nexus on the Hermes box, the wakes and tokens check from #1 | After 3 |

### punassuming/nexus

Nothing is required for phases 1 to 3. Recommended, each as its own pull request when you want it:

1. **A scoped control credential.** A third kind of access in nexusd, for a program outside Nexus: created and
   revoked with `nexus control token create|revoke` (admin only), stored as a hash, with an expiry, and held in
   `authorize()` to its own method list (the link's). It replaces holding the admin token, so a fault in the control
   plane can't reach the rest of your Nexus. This is #58's idea, rebuilt for reaching every terminal rather than
   one.
2. **A protocol contract test.** A fixture of the messages and events the control plane uses, checked in Nexus's
   own tests, so a change that would break it fails there first (or publish `@nexus/protocol`, now private).
3. Only if agents inside Nexus need it: an MCP `agent pause` action. The control plane pauses through
   `process.pause` and doesn't need it.

## Risks

- **The admin token is your whole Nexus.** Until the scoped credential exists, the control plane holds what the app
  holds. Mitigations in this design: it runs as you, outside any Nexus terminal (the link refuses otherwise), on the
  Nexus machine or reaching it by an SSH key only; the method list is fixed in code and tested; the gateway and
  outside agents never see the token; the UI requires a login off loopback.
- **An internal protocol.** nexusd's protocol is Nexus's own, not a published API. The link says which version it
  was built for and refuses an incompatible nexusd with a message, rather than half working. The contract test
  above would catch breaks earlier.
- **Admin skips Nexus's own start checks**, so the control plane must apply them (above), with tests in phase 3.
- **Typing while you type.** A prompt Nexus holds while you type (`agents.typingQuietSeconds`) answers `held`;
  raw keys are not held, which is one more reason they wait for your phone.
- **SSH reach is shell reach.** A key that runs `nexus bridge` on a host can run anything there as you; restrict it
  with a forced command in `authorized_keys` if the control plane runs elsewhere.

## Decisions that are yours

1. **The credential:** the admin token now (works today, no Nexus change), or the scoped control credential in
   Nexus first.
2. **Where it runs:** on the machine running nexusd (local socket), or elsewhere over `ssh host nexus bridge`.
3. **Outside agents' reach:** keep `own` as the default, or let a named agent `observe` or act on `all` agents
   ("control all agents" in your words suggests `all` for at least one).
4. **What runs without your phone:** guiding its own agents and dispatching within policy (proposed), which
   low-risk rules may approve agents' menus, and whether command and run approvals stay yours only (proposed: yes).
5. **Dispatch defaults:** single agents, runs, or both; the default agent, run mode and lead; a new worktree by
   default or not.
6. **Tool names:** Nexus's vocabulary as above (proposed), or keep the old names an existing orchestrator uses.

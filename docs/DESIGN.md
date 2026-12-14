# Control plane, revised for Nexus 0.23

December 2026. Replaces the plan in #1 (the 2026-11-05 spec and the 2026-11-07 update) where they differ.

**The goal:** one place to see everything Nexus can show about its agents, and one place from which you, or an
outside agent you allow, can control any of those agents and dispatch new work into Nexus.

**The change in one line:** the control plane stops being a proxy in front of Nexus's MCP server and becomes a
Nexus client, as the Nexus app is. It links to nexusd's own socket (or to a Nexus server over `ssh host nexus
bridge`), keeps a live picture of every terminal, agent, run and approval from nexusd's events, and serves that
picture, and gated control over it, to you and to outside agents.

**In Nexus it is a module, off unless you turn it on.** Everything Nexus needs for it sits behind one setting,
`modules.controlPlane`, off by default. With it off, Nexus runs exactly as it does today: see
[Nexus side: a module you can switch off](#nexus-side-a-module-you-can-switch-off). The Nexus changes wait until
the other open Nexus work (the hardening items, the Agent tab's decoders) has landed.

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

- **A Nexus client, like the app.** One link per nexusd. On this machine it uses nexusd's socket; elsewhere it runs
  `ssh -o BatchMode=yes <host> nexus bridge`, exactly what Connect to Server does. It authenticates with a control
  token that Nexus issues only while the module is on. Until that exists (phase 1, trials only), it can use the
  admin token nexusd writes next to its socket.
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
| Look | viewport, `read`, `agent.result`, `where`, `resources`, usage (from `list`), journal and knowledge | Allowed within its reach |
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
| 2 | The link uses Nexus's control token, and says "the control plane is off in Nexus (modules.controlPlane)" when nexusd refuses it; the admin token only with `CONTROLPLANE_NEXUS_ADMIN=1`, for trials. Move the proxy onto the link: the Poller and Limits read events and `resources` instead of `watch_agents`; approvals check live state from the viewport; the outside tools take the vocabulary above; read-only reach (`observe`, `all`) for Look; a viewport panel in the web UI; README rewritten; the MCP mock and `NEXUS_SUPERVISOR_TOKEN` retired. Methods added: `read`, `agent.result`, `where`, `journal.list`, `knowledge.search` | After N1 and N2 below |
| 3 | Control and dispatch on the link, each behind its gate and within the ceiling Nexus sets (`controlPlane.allow`): `agent.start`, `prompt`, `agent.notify`, `send`, `kill`, `process.pause`, `agent.resume`, `run.create`, `run.start`, `run.pause`, `run.end`, `run.answer`, `task.retry`, `task.skip`, and for you only `workspace.answer` and `run.approve`. Folds in #2 | After 2 |
| 4 | Running it for real: systemd user units (#4), a trial against a real Nexus on the Hermes box, the wakes and tokens check from #1 | After 3 |

### punassuming/nexus

The changes in [Nexus side: a module you can switch off](#nexus-side-a-module-you-can-switch-off), as three pull
requests, after the other open Nexus work has landed:

| Step | Pull request | Changes (numbered below) |
|---|---|---|
| N1 | nexusd, protocol and the `nexus` command: the switch, the control credential, its method ceiling, events and start checks | 1 to 6 |
| N2 | The app: the setting, the Control Plane module (page, status bar item, Guide chapter), and sending the switch to every nexusd | 7 to 9 |
| N3 | A protocol contract test: the messages and events the control plane uses, checked in Nexus's own tests | 10 |

Not needed: an MCP `agent pause` action. The control plane pauses through `process.pause`.

## Nexus side: a module you can switch off

Nexus's own rule for modules (`docs/modules.md`): a module lives in its own folder, reaches core only through the
kit, and a `modules.<id>` setting switches it off without changing anything about terminals or agents. The control
plane is a separate program, so in Nexus the module is three things: a switch nexusd obeys, the credential the
control plane links with, and a page in the app where you see and revoke it. All of it is off until you turn it on.

**Why the admin token can't stay.** A setting can't switch off a program that holds the admin token: that token is
the app's own and may call everything. So the module needs its own credential, which nexusd issues and honours only
while the switch is on. Phase 1's admin-token link stays for trials on your own machine, and nothing else.

### The settings

| Setting | Default | What it does |
|---|---|---|
| `modules.controlPlane` | `false` | The switch. Off: nexusd refuses control tokens, issues none, and sends control connections nothing; the app has no Control Plane page or status item. Turning it off closes every control connection at once |
| `controlPlane.allow` | `look` | The most a control token may do, enforced by nexusd whatever the control plane's own policy says. `look`: read only (the viewport, screens, results, resources, journal). `act`: also start, prompt, message, type, pause, stop and resume agents, and create and steer runs. `answer`: also answer command approvals and approve runs |

Like orchestration, the app sends these to this machine's nexusd and to every Nexus server's (`remote-policy.ts`),
and a nexusd starts with the module off until the app tells it otherwise.

### The changes

Each row says what the change does with the module on, and what it does with it off.

| # | Change | Where | With the module off |
|---|---|---|---|
| 1 | **The switch in nexusd.** `control.configure {enabled, allow}`, admin only, like `orchestration.configure`; nexusd's default is `{enabled: false, allow: 'look'}` | `daemon/src/server.ts`, a new `daemon/src/control.ts` | nexusd holds `enabled: false` and nothing reads it but the checks below |
| 2 | **A third kind of access, `control`.** A hello with a control token gets `access: 'control'`. Tokens are created and revoked by the admin (`control.token.create {name, days}`, `control.token.revoke`, `control.token.list`), stored as a hash with a name and an expiry in nexusd's state folder, shown once on creation. Over `ssh host nexus bridge` the control plane says hello again with its control token, which replaces the bridge's admin access with control access (nexusd already takes a repeated hello's token this way) | `server.ts` hello, `control.ts`; `protocol/src/messages.ts` (`access: 'admin' \| 'session' \| 'control'`) | `control.token.create` answers `control_off`; a hello with a control token answers `control_off` and the connection closes. No token file is written until the first token is made |
| 3 | **The method ceiling.** `authorize()` gets one new branch for `control` access: the method must be on the list for `controlPlane.allow` (`look`: `daemon.info`, `list`, `workspace.approvals`, `run.list`, `resources`, `read`, `agent.result`, `where`, `journal.list`, `knowledge.search`; `act` adds `agent.start`, `prompt`, `agent.notify`, `send`, `kill`, `process.pause`, `agent.resume`, `run.create`, `run.start`, `run.pause`, `run.end`, `run.answer`, `task.retry`, `task.skip`; `answer` adds `workspace.answer` and `run.approve`). Never on any list: settings, integrations, privacy, `access.configure`, `control.*`, `session.grant`, history, server updates | `server.ts` `authorize()` | No connection has `control` access, so the branch never runs. The `admin` and `session` branches are untouched |
| 4 | **Events for control connections.** They get the events the viewport needs (`session.*`, `agent.state`, `workspace.approvals`, `run.changed`, `resource.alert`, `mcp.call`), and not the rest of the admin-only ones | `server.ts` `broadcastAdmin()` | No control connections, so nothing is sent; admin connections get exactly what they get today |
| 5 | **Start checks apply.** A control token's `agent.start` gets a terminal's refusals (no option that turns off the new agent's approvals or sandbox), not the admin's skip | `server.ts` `authorize()` case `agent.start` | Not reached |
| 6 | **The command.** `nexus control on\|off`, `nexus control token create <name> [--days N]\|revoke <name>\|list`, `nexus control status` (who is linked, since when, their last calls). Admin only, refused inside a Nexus terminal | `daemon/src/cli-main.ts` | `nexus control token create` says "The control plane is off in Nexus settings (modules.controlPlane)"; `status` says it is off. Nothing else in the CLI changes |
| 7 | **The settings** `modules.controlPlane` and `controlPlane.allow`, sent with the rest of the remote policy | `app/src/shared/settings.ts`, `app/src/main/remote-policy.ts` | Sent as `{enabled: false}`, which is nexusd's default anyway |
| 8 | **The Control Plane module**, in `renderer/src/modules/controlplane`: a page listing tokens (make, revoke) and who is linked with each, with their recent calls and a Disconnect; a status bar item while a control connection is live, so you can always see that something outside Nexus holds a link | `modules/controlplane/`, `modules/index.tsx`, `modules/kit.ts` (`ModuleId`), `shared/api.ts` (page kind), `preload`, `main`, `harness/fake-nexus.ts` | Not registered: no page, command, leader key or status item. The module boundary test holds it to its folder |
| 9 | **Its Guide chapter**: what the control plane is, the switch, the ceiling, making and revoking a token | `modules/controlplane/guide.tsx` | The chapter shows and offers to turn the module on, as every module's does |
| 10 | **The contract test**: a fixture of the hello, the methods and the events the control plane uses, with their shapes, checked against `protocol` | `packages/protocol/test/` | A test only: nothing runs in Nexus |

Nothing changes in Nexus's MCP server: agents inside Nexus see the same eight tools either way.

### Showing that off means today's Nexus

Each pull request carries the tests that fail if the module changes anything while it is off:

- **Access unchanged.** A table test runs `authorize()` for every method in `Methods`, as admin and as a terminal,
  with the module off and on, and checks the answers are the same as before the change. Only `control` access
  differs between off and on.
- **Control refused when off.** A hello with a valid control token answers `control_off`; `control.token.create`
  answers `control_off`; turning the module off closes a live control connection; no file is written to nexusd's
  state folder.
- **Events unchanged.** An admin connection receives the same events with the module off as before; with no control
  connection, the control path sends nothing.
- **The app unchanged.** A UI test with `modules.controlPlane` off finds no Control Plane page, command or status
  item, and the existing UI tests pass untouched; the module boundary test covers the new folder.
- **Starts checked.** With the module on and `allow: act`, a control token's `agent.start` with an option that turns
  off approvals is refused, as a terminal's is.

## Risks

- **The switch governs the control plane, not your account.** Anything running as you can read the admin token or
  run `nexus bridge`, as the Nexus app does. The control token keeps a fault in the control plane, or an outside
  agent it serves, inside the ceiling you set; it does not fence off a program that already has your shell.
- **The admin token during phase 1.** Until N1 lands, a trial of the viewport holds what the app holds.
  Mitigations: it runs as you, outside any Nexus terminal (the link refuses otherwise); the method list is fixed in
  code and tested; the gateway and outside agents never see the token; from phase 2 it needs
  `CONTROLPLANE_NEXUS_ADMIN=1`.
- **Off after a restart.** As with orchestration, a nexusd takes the switch from the app, so after nexusd restarts
  without the app the control plane waits until the app connects. Keeping the last setting in nexusd is a small
  follow-up if that gets in the way on a server.
- **An internal protocol.** nexusd's protocol is Nexus's own, not a published API. The link says which version it
  was built for and refuses an incompatible nexusd with a message, rather than half working. The contract test
  above would catch breaks earlier.
- **Admin skips Nexus's own start checks.** Change 5 makes nexusd apply them to control tokens; the control plane
  applies them too, with tests in phase 3.
- **Typing while you type.** A prompt Nexus holds while you type (`agents.typingQuietSeconds`) answers `held`;
  raw keys are not held, which is one more reason they wait for your phone.
- **SSH reach is shell reach.** A key that runs `nexus bridge` on a host can run anything there as you; restrict it
  with a forced command in `authorized_keys` if the control plane runs elsewhere.

## Decisions that are yours

1. **The ceiling:** `controlPlane.allow` starts at `look` (read only) when you turn the module on (proposed), so
   the first weeks are the viewport alone; or start at `act`. (The credential question is settled by your ask for a
   module: the control token, with the admin token for trials only.)
2. **Where it runs:** on the machine running nexusd (local socket), or elsewhere over `ssh host nexus bridge`.
3. **Outside agents' reach:** keep `own` as the default, or let a named agent `observe` or act on `all` agents
   ("control all agents" in your words suggests `all` for at least one).
4. **What runs without your phone:** guiding its own agents and dispatching within policy (proposed), which
   low-risk rules may approve agents' menus, and whether command and run approvals stay yours only (proposed: yes).
5. **Dispatch defaults:** single agents, runs, or both; the default agent, run mode and lead; a new worktree by
   default or not.
6. **Tool names:** Nexus's vocabulary as above (proposed), or keep the old names an existing orchestrator uses.

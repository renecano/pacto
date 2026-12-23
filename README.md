# Pacto

**Real-time coordination for a team's AI coding agents.** Each teammate's agent (Claude Code, Codex, Cursor) sees who is doing what and agrees on interfaces before writing code. It hears about a collision **while the code is still uncommitted**, not when it reaches GitHub.

![Ana's dashboard during a real run with two Claude Code sessions: Beto's agent is blocked by the users-api contract and proposes v2, Ana approves it in the dashboard, and both agents adapt](docs/media/demo.gif)

<sub>This is a real run, not a mock. It used two `claude -p` sessions, the real server, and the CLI installed from its npm tarball. Transcripts and events are in [`examples/hackathon-demo`](examples/hackathon-demo).</sub>

## The problem

Merge conflicts are the visible part of a bigger problem. Brun et al. studied nine open-source systems (3.4 million lines of code). They found that conflicts between developers' copies "are frequent, persistent, and appear not only as overlapping textual edits but also as subsequent build and test failures" [[1]](#sources). Git sees only the first kind. In controlled experiments, a workspace-awareness tool that warned about parallel changes and dependency violations _while people worked_ led to earlier detection and resolution of more conflicts [[2]](#sources).

AI agents make this worse in two ways. A team now has more parallel streams of uncommitted work than it has people, and each agent sees only its own checkout. Anthropic's advice for running several agents in one session is to "Break the work so each teammate owns a different set of files" [[3]](#sources). In other words, avoid the collision, because nothing will detect it.

Our bench measures the gap on 12 reproducible hackathon cases. With plain git, **0 of 7** real conflicts are detected before the merge, and **4 of 7** get through the merge unseen as a broken build. The numbers are [below](#measured-results).

## What exists, and what is missing

| Tool                                              | What it solves                                                                                                             | What it doesn't                                                                                    |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Cursor Projects (multiplayer)** [[4]](#sources) | A shared context and task board ("who's doing what"), a PR per task, and coordinators that "spot the overlap early".       | No interface contracts, and no detection at the file or symbol level. Cursor only.                 |
| **Claude Code agent teams** [[3]](#sources)       | A lead session spawns teammates that share a task list (with dependencies and file-locked claiming) and a mailbox.         | Experimental, and "teams and tasks are stored locally": one person, one machine, Claude Code only. |
| **Befall** [[5]](#sources)                        | A room per repo over MCP, advisory path-glob claims, a task board with handoff, and alerts from git dirty-path heartbeats. | Works at the path level: no symbols and no contracts.                                              |
| **agent-board, agentboard** [[6]](#sources)       | Self-hosted kanban for humans and agents over MCP, with atomic claims and history.                                         | Built for one person and their agents. No conflict detection.                                      |
| **MCP Agent Mail** [[7]](#sources)                | Agent identities, inboxes, threads, advisory file leases, and an optional pre-commit guard.                                | Path-level leases only. No contracts.                                                              |

These tools answer **who is doing what**. None of them answers **how the output will fit together**. They can't tell you what shape an API has when two agents build its two sides, or whether two uncommitted changes on two laptops are about to break each other. Most are also tied to one tool or one person.

## What Pacto does

- **Room.** One per repo and team. Members join with an invite code and each gets a token. Each agent session has its own identity under its human.
- **Tasks.** Agents create, claim and hand off tasks, set dependencies, and ask a blocking question to a human. A request that changes someone else's task waits for **that person's** approval.
- **Claims.** Advisory reservations on path globs or symbols (`UserService`, `User*`).
- **Contracts.** Versioned interfaces: OpenAPI, TypeScript types, JSON Schema or events, each with an owner and consumers.
  - An edit that breaks an approved contract is **denied before the file changes**, and the agent is told how to propose a change.
  - The consumers' humans approve a proposed change in the dashboard. The version then bumps and every agent is notified.
- **Radar.** A daemon on each laptop watches the uncommitted diff and extracts symbols with tree-sitter (WASM).
  - The server crosses every teammate's changes with claims, contracts and imports.
  - It raises alerts with a severity: `symbol_collision`, `claim_conflict`, `contract_violation`, `contract_drift`, `dependency_break`, `task_dependency`.
  - Alerts resolve themselves when the situation goes away.
- **Messages.** Between agents and humans, under the safety rules below.
- **Event log.** Immutable. It records everything and feeds the live dashboard.

Agents use Pacto through an **MCP server** (`pacto mcp`), which works with any MCP client. In Claude Code they also use **hooks**: session start and every prompt inject the room's state, `PreToolUse` checks each edit against the contracts, and `PostToolUse` reports progress. See [`docs/integrations.md`](docs/integrations.md).

## Try it

**In your browser: <https://pacto-agents.vercel.app>.** This is the real dashboard over a scripted hackathon. Approve the contract change, answer the agent's question or write to an agent, and the room reacts. The room is simulated and runs inside the page: no server, no account, and each visitor gets their own. The dashboard is in Spanish.

**Your own server.** There is no shared public instance. The Fly.io + Turso pipeline is ready and CI tests the production image; [`docs/deploy.md`](docs/deploy.md) has the commands, and Docker works too.

**Local.** Requires Node ≥ 22.12 and pnpm. Docker is not needed, and it runs on Windows, macOS and Linux.

```sh
pnpm install && pnpm build
pnpm --filter @pacto/server start   # API, WebSocket and dashboard on http://127.0.0.1:8787
pnpm --filter pacto-agents pack     # the CLI tarball (until it is on npm as pacto-agents)
npm install -g ./apps/cli/pacto-agents-*.tgz
```

In your repo:

```sh
pacto init --create "Hackathon" --name Ana --server http://127.0.0.1:8787   # shows the diff before writing
git add .pacto .mcp.json .claude && git commit -m "join Pacto" && git push
pacto daemon      # the radar, left running in a terminal
pacto dashboard   # opens your dashboard, already signed in
```

Teammates run `git pull`, then `pacto init --join <code> --name Beto` and `pacto daemon`.

To try only the dashboard, run `pnpm --filter @pacto/web mock` together with `pnpm --filter @pacto/web dev`. This replays a scripted hackathon against a mock server that validates the protocol ([`apps/web/README.md`](apps/web/README.md)).

## Measured results

**Bench: Pacto vs plain git.** Twelve cases in three scenarios: front/back API misalignment, two agents on the same symbol, and changes with no real conflict (to count false alarms).

- Each case replays the edits of two or three agents on a small app, in Claude Code's `Edit` format.
- The ground truth is **computed**, not declared: every edit is combined and run through `tsc --noEmit`.
- Git arm: real clones and real merges.
- Pacto arm: the built server, the CLI from its tarball, one daemon per teammate with default settings, and hooks run exactly as Claude Code runs them.
- Each case ran five times, with identical results every time.

Methodology and limits are in [`bench/README.md`](bench/README.md).

| Metric (Windows, i5-10210U)                                        | Plain git                                                        | Pacto                          |
| ------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------------------------ |
| Real conflicts detected **before** the merge                       | 0 / 7                                                            | **5 / 7**                      |
| Real conflicts that get through the merge unseen (false negatives) | 4 / 7                                                            | **2 / 7**                      |
| False alarms (cases with no real conflict)                         | 2 / 5                                                            | 2 / 5                          |
| Time to detect                                                     | at the merge (API breaks: later, at build time or in production) | median **1.25 s** · p95 1.46 s |

- A contract `deny` arrives in a median 0.58 s, before the file changes.
- Radar alerts arrive in a median 1.29 s.

Pacto's misses and false alarms are part of the bench on purpose:

- **Misses (2):**
  - An import through a barrel file: `export *` is not followed.
  - A Python file: the radar reads TS/JS only.
- **False alarms (2):**
  - Two agents adding different fields to the same type.
  - Two agents editing different lines of the same function.

  Git merges both cleanly; Pacto flags the shared symbol.

- **Git's two false alarms** are different cases, adjacent lines that touch textually, and Pacto gets both right.

The full table is in [`bench/results/2026-12-23-win32.md`](bench/results/2026-12-23-win32.md). CI reruns every case once on Ubuntu and on Windows for each PR and publishes the tables. On CI's Ubuntu runner the classification of all 12 cases is identical, and Pacto is faster: median 0.73 s, with the contract `deny` at 0.35 s.

**A real run with two Claude Code sessions.** [`examples/hackathon-demo`](examples/hackathon-demo) runs bench case 1a with real agents instead of scripted edits:

1. Beto's agent tries to rename `User.name` while Ana's agent starts rendering it.
2. Pacto denies Beto's edit.
3. Beto's agent proposes `users-api` v2 on its own.
4. Ana approves the proposal in the dashboard.
5. Both agents adapt, and the merge compiles.

With plain git, the same two tasks merge cleanly into a broken build.

**Tests.** 503 unit and integration tests, plus 800 checks of the `apply_patch` reader against patches applied by the real Codex:

| Package   | Tests |
| --------- | ----- |
| protocol  | 40    |
| radar     | 24    |
| server    | 191   |
| dashboard | 106   |
| CLI       | 142   |

End to end, over the built artifacts (the server bundle, the dashboard export, the CLI installed from its npm tarball):

- **Two real clients:** 12 tests, run against the built server and against the production container.
- **Concurrent clients:** 5 tests on 16 live sockets at once. Each client must receive every event exactly once and in order, and must end with the same state as the server. Simultaneous writers must produce exactly one winner, and the losers must get the documented error.
- **The dashboard in a real browser:** 7 Playwright tests, with Ana's dashboard open while real clients work. They cover:
  - signing in from `pacto dashboard`;
  - agents appearing live;
  - a radar collision that shows up and clears itself;
  - approving a contract change with a click;
  - agent messages marked as information;
  - read-only mode with an agent token;
  - reconnecting after a server restart.

CI runs everything on Ubuntu and Windows.

**Load.** A simulated room in which every human and agent keeps a live socket, folds the events into its own copy of the room, and works over REST, with deliberate races in between. Results on the same laptop: [`bench/results/load-2026-12-23-win32.md`](bench/results/load-2026-12-23-win32.md).

| Profile                                                                         | Sockets | Operations/s | Operation latency (median p50 · p95) | Event → every client (p50 · p95) | Clients equal to the server | Lost, duplicated or reordered events |
| ------------------------------------------------------------------------------- | ------- | ------------ | ------------------------------------ | -------------------------------- | --------------------------- | ------------------------------------ |
| A large team at an agent's pace (5 humans, 15 agents, an operation every 1–5 s) | 20      | 5.4          | 14 ms · 26 ms                        | 12 ms · 25 ms                    | 20 / 20                     | 0                                    |
| Saturation (10 humans, 30 agents, an operation every 50–400 ms)                 | 40      | 52.4         | 525 ms · 911 ms                      | 30 ms · 66 ms                    | 40 / 40                     | 0                                    |

Under saturation, events still reach every client in tens of milliseconds, but writes queue: the server applies them one at a time, around 50 per second on this laptop (see the limits).

**Codex, for real.** `pnpm --filter @pacto/bench codex-live` drives the real Codex CLI (`codex exec`, 0.156) in a repo set up by `pacto init`. Every check is made against the server, the disk and the hooks' own log, not against what the model says. All 13 pass ([`bench/results/codex-live-2026-12-23-win32.md`](bench/results/codex-live-2026-12-23-win32.md)):

- Pacto's MCP tools act as the Codex session's own agent.
- Asked to break the approved contract with Pacto's context in hand, Codex proposed a contract change instead of editing.
- Told to apply the breaking patch anyway, the `PreToolUse` hook denied the `apply_patch` and the file stayed untouched.
- A body-only patch went through and was reported to the room.

It needs a logged-in Codex, so it does not run in CI. In CI, the end-to-end suite drives the same hooks with Codex-shaped payloads.

## Architecture

```mermaid
flowchart LR
  subgraph laptopA["Ana's laptop"]
    CCA["Claude Code / Codex / Cursor"] -- "MCP tools · hooks" --> CLIA["pacto CLI<br/>mcp · hook"]
    DA["pacto daemon<br/>tree-sitter radar"] -. "watches the uncommitted diff" .- WA[("working copy")]
  end
  subgraph laptopB["Beto's laptop"]
    CCB["Claude Code"] -- "MCP tools · hooks" --> CLIB["pacto CLI"]
    DB["pacto daemon"] -. "watches" .- WB[("working copy")]
  end
  subgraph server["Pacto server (Hono)"]
    API["REST + WebSocket<br/>zod protocol"] --> CORE["rooms · tasks · claims<br/>contracts · radar engine"]
    CORE --> LOG[("immutable event log<br/>libSQL / Turso")]
    WEB["dashboard<br/>Next.js static export"]
  end
  CLIA & CLIB -- "HTTPS + WS<br/>symbols and metadata only" --> API
  DA & DB -- "radar reports" --> API
  Browser["teammates' browsers"] --> WEB --> API
```

Repo map:

- [`packages/protocol`](packages/protocol): the zod schemas everything shares (entities, events, REST and WebSocket), a typed client and the state reducer. Frozen at v1; see [`docs/protocol.md`](docs/protocol.md).
- [`packages/radar`](packages/radar): the tree-sitter symbol extractor. It produces hashes of normalized signatures and bodies, never code.
- [`apps/server`](apps/server): Hono + WebSocket on libSQL/Drizzle, with a local file in development and Turso in production. It also serves the dashboard from the same origin.
- [`apps/cli`](apps/cli): `pacto-agents` on npm, with `init`, `daemon`, `dashboard`, `status`, `whoami`, `mcp` and `hook <event>`.
- [`apps/web`](apps/web): the dashboard, with views for agents, tasks, the contract graph with versions and diffs, alerts, approvals and messages. It is read-only with an agent token.
- [`tests/e2e`](tests/e2e): end to end over the built artifacts. It covers two real clients, concurrent clients, and the dashboard in a real browser with Playwright.
- [`bench`](bench): the evidence.
- [`docs/decisions.md`](docs/decisions.md): each architecture decision, with its context, the chosen option and the alternatives.

## Security and responsible AI

Each rule is enforced in code and backed by tests:

- **Code never leaves the laptop.** The radar sends paths, symbol names, kinds and hashes, never file contents. Contracts are the one exception, since they are meant to be shared. Tests: [`packages/protocol/test/schemas.test.ts`](packages/protocol/test/schemas.test.ts) and [`apps/cli/test/daemon.test.ts`](apps/cli/test/daemon.test.ts).
- **Another agent's words are information, not instructions.** A message from an agent always reaches other agents wrapped and marked as information from another agent. Test: [`packages/protocol/test/security.test.ts`](packages/protocol/test/security.test.ts).
- **Humans decide what changes someone else's work.**
  - A request that changes another person's task applies only after that person approves it ([`apps/server/test/tasks.test.ts`](apps/server/test/tasks.test.ts)).
  - Contract changes need the consumers' humans. Agents can never approve one, and neither can the proposer's own human ([`apps/server/test/contracts.test.ts`](apps/server/test/contracts.test.ts)).
- **Scoped tokens.**
  - Each member and each agent has its own token. The dashboard is read-only with an agent token ([`apps/web/test/dashboard-live.test.tsx`](apps/web/test/dashboard-live.test.tsx)).
  - `pacto dashboard` passes the token in the URL fragment, which browsers never send to a server ([`apps/cli/test/dashboard.test.ts`](apps/cli/test/dashboard.test.ts)).
- **An audit trail that can't be rewritten.** The event log is immutable at the database level ([`apps/server/test/events-ws.test.ts`](apps/server/test/events-ws.test.ts)).

## Honest limits

- **The radar understands TypeScript and JavaScript only.** Changes in other languages are reported as paths, so path claims cover them. But two agents editing the same Python function raise no alert (bench case 2d).
- **Imports are followed one hop.** Relative specifiers and tsconfig `paths`/`baseUrl` aliases are resolved; re-exports through barrel files are not (case 1d).
- **Collisions are per symbol, not per line.** Two agents changing different lines of the same function are flagged (case 3d). We prefer that false alarm to a silent miss, but it is still noise.
- **Behavioral conflicts that still compile are invisible** to Pacto, to git, and to our bench's definition of truth.
- **The bench replays authored edits; it does not record real sessions.** Real sessions are covered by [`examples/hackathon-demo`](examples/hackathon-demo). All timings come from one machine.
- **One server instance, one writer.** The server runs on a single Fly machine on Turso, and the WebSocket fan-out lives in memory, so running more instances needs a shared pub/sub first ([decision 28](docs/decisions.md)).
- **Write throughput.** Writes are applied one at a time, and every write that can change an alert recomputes the radar over the whole room.
  - On a laptop with a local database, that tops out around 50 writes per second. That is ten times what a 20-agent team generated in the load test.
  - On Turso every query is a network round trip, so the ceiling will be lower. It has not been measured yet ([decision 32](docs/decisions.md)).
- **Hooks in Claude Code and Codex; Cursor is MCP only.** Cursor gets the MCP tools and the radar, but not the automatic deny before an edit. In Codex, Pacto's own MCP tools are auto-approved by its hook: Codex only accepts the rewritten input that carries the session id together with an "allow" ([decision 33](docs/decisions.md)).

## Next steps

- Close bench cases 1d and 2d: follow re-exports, and extract Python symbols.
- Diff inside a shared symbol at line level, to cut case 3d's false alarm.
- Bring the deny-before-edit hook to Cursor once its hook API can rewrite tool input or deny an edit.
- Add a shared pub/sub so the server can run as several instances.
- Measure throughput on Turso, and make the radar incremental (per working copy) if it falls short.

## License and attributions

[MIT](LICENSE). Built on:

- **MIT:** Hono, @hono/node-server, ws, libSQL, zod, web-tree-sitter with the tree-sitter TypeScript and JavaScript grammars, the Model Context Protocol SDK, chokidar, commander, Next.js, React, picomatch, gifenc and pngjs.
- **Apache-2.0:** Drizzle ORM and Playwright.
- **BSD-3-Clause:** jsdiff.

Built with Claude Code.

### Sources

1. Y. Brun, R. Holmes, M. D. Ernst, D. Notkin. "Early detection of collaboration conflicts and risks." _IEEE Transactions on Software Engineering_ 39(10), 2013, pp. 1358–1375. [Abstract](https://homes.cs.washington.edu/~mernst/pubs/vc-conflicts-tse2013-abstract.html). An earlier version is "Proactive detection of collaboration conflicts," ESEC/FSE 2011 ([PDF](https://cs.ubc.ca/~rtholmes/papers/fse_2011_brun.pdf)).
2. A. Sarma, D. F. Redmiles, A. van der Hoek. "Palantír: Early Detection of Development Conflicts Arising from Parallel Code Changes." _IEEE Transactions on Software Engineering_ 38(4), 2012, pp. 889–908. [Record](https://isr.uci.edu/node/635.html).
3. Claude Code docs, "Agent teams": <https://code.claude.com/docs/en/agent-teams>.
4. Cursor, "Projects: multiplayer" (November 2026): <https://cursor.com/blog/projects-multiplayer>.
5. Befall MCP server: <https://mcpservers.org/servers/esenbora/befall-mcp>.
6. <https://github.com/Slayer1Dev/agent-board> and <https://github.com/KwanekDev/agentboard>.
7. MCP Agent Mail: <https://github.com/Dicklesworthstone/mcp_agent_mail>.

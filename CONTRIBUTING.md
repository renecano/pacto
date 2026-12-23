# Contributing to Pacto

Thanks for helping. This page covers how to set up the repository, the checks a change has to pass, and the conventions the code follows.

## Setup

You need Node.js 22.12 or newer, pnpm (the version in `package.json`'s `packageManager`; `corepack enable` picks it up) and git. Docker is optional. Everything runs on Windows, macOS and Linux, on a laptop with 8 GB of RAM.

```sh
pnpm install
pnpm build
```

## Checks

CI runs all of these on Ubuntu and Windows for every pull request. Run the relevant ones before you push:

| Command                            | What it checks                                                                                                                                                    |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm lint`                        | ESLint and Prettier.                                                                                                                                              |
| `pnpm typecheck`                   | Strict TypeScript in every package.                                                                                                                               |
| `pnpm test`                        | Unit and integration tests (vitest).                                                                                                                              |
| `pnpm e2e`                         | End to end over the built artifacts: two real clients with the CLI installed from its npm tarball, plus concurrent clients on one room. Needs `pnpm build` first. |
| `pnpm e2e:dashboard`               | The dashboard in a real browser (Playwright). The first time, run `pnpm --filter @pacto/e2e exec playwright install --only-shell chromium`.                       |
| `pnpm --filter @pacto/bench bench` | Pacto against plain git on the conflict cases ([`bench/`](bench)).                                                                                                |
| `pnpm --filter @pacto/bench load`  | Load with simulated clients.                                                                                                                                      |

## Conventions

- **Language.** Identifiers, code comments and API error messages are in English. Text that people or agents read is in Spanish: the dashboard, CLI output, text injected into agents, and the docs under `docs/`. The exceptions are the root README and these community files ([decision 10](docs/decisions.md)).
- **The protocol is frozen.** `packages/protocol` (v1.0.0) is the contract between the server, the CLI and the dashboard. A change to it goes in its own commit that explains why it is needed and what it breaks.
- **Decisions are written down.** A choice with real alternatives gets an entry in [`docs/decisions.md`](docs/decisions.md), with its context, the option chosen, and the alternatives.
- **No simulations where something real is possible.** Tests drive the real server, the real CLI and, where it matters, a real browser.
- **Honest limits.** If a change has a limit, the README's "Honest limits" section says so, with numbers if there are any.
- **Privacy.** Nothing a client sends may contain file contents, except contracts. If you touch what leaves the laptop, extend the tests that assert it.

## Pull requests

Keep each pull request to one topic, with commits that each make sense on their own. CI has to be green. Describe what changed, what you measured (if anything), and what is left.

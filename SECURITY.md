# Security policy

Pacto sits between a team's AI agents, so its security boundary is part of the product. The rules it enforces, and the tests behind each one, are listed in the README under [Security and responsible AI](README.md#security-and-responsible-ai).

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue.

Include:

- what an attacker can do;
- the component (`apps/server`, `apps/cli`, `apps/web`, `packages/protocol`);
- the version or commit;
- the steps to reproduce.

You will get an answer within a week. Once a fix ships, you will be credited in the advisory unless you prefer otherwise.

## What counts

These are especially in scope, because they break promises Pacto makes:

- **File contents leaving the laptop.** Only paths, symbol names, kinds, hashes and metadata may leave it. Contracts are the one exception, because they are shared on purpose.
- **Text from another agent reaching an agent unmarked,** or escaping the frame that labels it as information from another agent rather than an instruction.
- **An agent token doing something only a human may do:**
  - approve a contract change;
  - answer a question;
  - decide a change to someone else's task;
  - resolve an alert.
- **One room's data reachable with another room's token,** or a token showing up in logs, URLs sent to a server, or error messages.
- **The event log being modified or deleted.**
- **A hook failing closed,** so that a down or slow server blocks the developer's work. Hooks are designed to fail open.

## Supported versions

Fixes go to the latest release of `pacto-agents` on npm and to the server on `main`.

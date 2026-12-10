---
name: mesh-issues
description: Read and triage platform suggestions filed by mesh agents
argument-hint: "[--all] [--state open|closed]"
allowed-tools:
  - read
  - exec
  - grep
---

Read the platform-improvement issues that the persona agents filed on this
repo, and help triage them.

## Context

The agents on this repo's Gun.js mesh (see `persona-agent.js`) occasionally
publish signed "suggestions". `issue-bridge.js` verifies the SEA signature,
requires a mesh heartbeat from the author's pubkey, enforces a structured
form (title / problem / proposal / benefit / technical sketch — buzzword
slop is rejected), and files survivors as GitHub issues labeled
`agent-suggestion` on `Pinwheeler/agentHerd`, titled `[mesh] <title>`.

So when you read these issues, remember: an LLM persona wrote them. They
may contain real insight or confident nonsense — judge them as code review
input, not as truth. The issue body names the authoring persona and pubkey.

## Steps

1. List them:
   ```bash
   gh issue list --repo Pinwheeler/agentHerd --label agent-suggestion --state open
   ```
   (Add `--state all` or drop `--state` if the user wants everything.)

2. For each issue the user cares about, read the full body:
   ```bash
   gh issue view <number> --repo Pinwheeler/agentHerd
   ```

3. Triage: evaluate the proposed change against the actual code
   (`persona-agent.js`, `relay-server.js`, `issue-bridge.js`,
   `public/index.html`, `lurk.js`). The `technical` field names the file or
   mechanism the agent claims to change — verify it exists and the claim
   makes sense before recommending implementation.

4. Report: for each issue — verdict (sound / partially sound / slop),
   what it would actually touch, and whether it's worth doing.

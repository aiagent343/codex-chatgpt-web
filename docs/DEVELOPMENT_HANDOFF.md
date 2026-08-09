# Codex ChatGPT Web Development Handoff Document

## 1. Purpose

This document is the permanent development handoff record for this project.

Any developer, AI agent, or maintainer who reads this file should understand:

- What the project does
- Current architecture
- Data flow
- Important modules
- Current bugs
- Previous fixes
- Next development tasks
- Testing requirements
- Recent project decisions and conversation history

This file is the project's continuity layer. It must stay synchronized with both code changes and development conversations.

---

# 2. Mandatory Conversation Synchronization Protocol

## Rule

Every project-related conversation turn between the user and the assistant must update this document before the assistant gives the final answer for that turn.

This rule applies even when no source code is changed.

Every turn must record, as applicable:

- User request or decision
- Assistant analysis or architectural conclusion
- Code changes made
- Files changed
- Architecture impact
- Test results
- Newly discovered bugs or risks
- Decisions that were rejected or deferred
- Current status
- Remaining problems
- Exact next step

## Required workflow for every project turn

```
1. Read the latest DEVELOPMENT_HANDOFF.md
2. Read the latest relevant repository state
3. Perform the requested analysis / code / test work
4. Update DEVELOPMENT_HANDOFF.md with this turn's result
5. Only then send the final response to the user
```

## If no code changed

The document must still receive a short conversation-log entry stating:

```
- what was discussed
- what was decided
- whether architecture/status changed
- what happens next
```

## If code changed

The document must include:

```
- changed files
- behavioral change
- architecture impact
- validation status
- unresolved risk
- next implementation step
```

## Why this rule exists

A new developer or AI must be able to continue the project without relying on previous chat history.

The handoff document is therefore treated as part of the implementation, not optional documentation.

---

# 3. Project Overview

## Project Name

codex-chatgpt-web

## Goal

Build a local Responses API bridge that allows Codex to use a user's authenticated ChatGPT Web session as the reasoning engine.

High-level architecture:

```
Codex CLI / Desktop
        |
        | Responses API
        |
Local Bridge Server
        |
ChatGPT Web Adapter
        |
Playwright Browser Automation
        |
chatgpt.com
```

The project is not a normal chatbot. It is a communication layer between:

- Codex execution layer
- Local MCP/Responses compatible server
- Browser controlled ChatGPT session

---

# 4. Core Architecture

## 4.1 Responses Layer

Responsible for:

- Receiving Codex requests
- Parsing tool decisions
- Managing execution identity
- Returning structured results

Important module:

```
src/adapters/chatgpt-web/index.ts
```

Native Relay creates browser turns and controls the final decision pipeline.

---

## 4.2 Browser Worker Layer

Responsible for:

- Opening ChatGPT browser page
- Sending prompts
- Monitoring DOM changes
- Extracting responses
- Returning text

Important module:

```
src/adapters/chatgpt-web/browser-worker.ts
```

Two response modes exist:

### Markdown mode

Used for normal ChatGPT conversation.

Flow:

```
DOM
 -> Markdown segments
 -> Turndown
 -> Markdown output
```

### Visible-text mode

Used for machine JSON responses.

Flow:

```
DOM visibleText
 -> Raw text
 -> Native parser
```

Reason:

Machine JSON must not pass through Markdown serialization because escaping can corrupt JSON strings.

---

# 5. Launcher Helper Architecture

The Windows launcher uses another process.

Flow:

```
Browser Worker
      |
      | IPC
      |
Launcher Browser Helper Client
      |
      | stdin/stdout JSON protocol
      |
Browser Helper Process
      |
      |
Playwright
      |
ChatGPT
```

Important modules:

```
src/adapters/chatgpt-web/launcher-helper-client.ts
src/adapters/chatgpt-web/browser-helper-main.ts
```

Any BrowserTurn property required by the browser worker must be checked here.

Example:

```
responseTextMode
abortSignal
reasoning
capabilities
```

If a property is added to BrowserTurn, it must be passed through IPC.

---

# 6. Current Confirmed Bug

## Problem

Native Responses JSON can still be corrupted.

Example symptoms:

```
invalid JSON escape
\\_
Windows path escaping problems
```

## Root Cause

The project already added:

```
responseTextMode = visible-text
```

but this value was lost in the Launcher IPC path.

Original broken path:

```
index.ts
  |
  | responseTextMode="visible-text"
  |
LauncherBrowserHelperClient
  |
  | NOT SENT
  |
BrowserHelperMain
  |
  | undefined
  |
BrowserWorker
  |
  | defaults to Markdown
  |
Markdown serialization
  |
JSON corruption
```

## Current repair state

The first half of the IPC propagation has now been fixed:

```
src/adapters/chatgpt-web/launcher-helper-client.ts
```

now sends:

```
responseTextMode: turn.responseTextMode
```

The second half is still pending in:

```
src/adapters/chatgpt-web/browser-helper-main.ts
```

The helper must accept, validate, and restore the field onto the reconstructed BrowserTurn.

---

# 7. Required Fix

## Completed

Modify:

```
src/adapters/chatgpt-web/launcher-helper-client.ts
```

Added:

```
responseTextMode: turn.responseTextMode
```

## Pending

Modify:

```
src/adapters/chatgpt-web/browser-helper-main.ts
```

Add field:

```
responseTextMode?: "markdown" | "visible-text"
```

Validate that the value is only:

```
undefined
markdown
visible-text
```

Restore:

```
responseTextMode: message.turn.responseTextMode
```

---

# 8. Testing Requirements

Every architecture change must add or update tests.

Required checks:

```
bun test
bun run typecheck
bun run verify
```

For response mode changes test:

```
Native Relay
 -> Launcher IPC
 -> Browser Helper
 -> Browser Worker
```

Do not only test Browser Worker.

A regression test must prove that `responseTextMode="visible-text"` survives the Launcher helper IPC boundary.

---

# 9. Known Secondary Issue

There are browser failure snapshots showing:

```
ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

This is a separate problem.

Do not mix this with JSON corruption debugging.

Order:

1. Finish visible-text IPC propagation
2. Verify JSON corruption disappears
3. Analyze ChatGPT upstream failures

---

# 10. Development Rules

Every project turn must update this file.

Every code modification must record:

```
Current Status
Changed Files
Architecture Impact
Testing Result
Remaining Problems
Next Step
```

Never leave undocumented architectural changes.

Never rely on chat history as the only source of project state.

When code and this document disagree, treat the code as runtime truth and immediately correct this document before continuing development.

---

# 11. Current Development State

Date:

2026-08-09

Current branch:

agent/dev-handoff-visible-text-ipc

Current objective:

Repair Native Responses JSON reliability by completing visible-text propagation through Launcher IPC.

Completed in current branch:

1. Added this permanent development handoff document.
2. Added mandatory per-conversation synchronization rules.
3. Updated `launcher-helper-client.ts` so `responseTextMode` is transmitted in the run IPC frame.

Pending implementation:

1. Update `browser-helper-main.ts` to accept, validate, and restore `responseTextMode`.
2. Add Launcher IPC regression coverage.
3. Run targeted tests, typecheck, and full verify.
4. Perform a real Native Responses test.
5. If JSON corruption is resolved, investigate the separate browser `Something went wrong` failures.

---

# 12. Conversation / Decision Log

## 2026-08-09 12:55 +08:00

### User request

The user required every conversation between the user and assistant about this project to include an update to the development handoff document.

### Decision

This is now a mandatory development protocol, not an optional documentation practice.

Before every final assistant response in a project turn, `docs/DEVELOPMENT_HANDOFF.md` must be updated with the results of that turn.

### Architecture impact

No runtime architecture change in this turn.

The project's development process now formally treats this document as the persistent project-memory and handoff layer.

### Current implementation status

- Handoff document: active
- Per-conversation update protocol: active
- `launcher-helper-client.ts` responseTextMode IPC propagation: completed
- `browser-helper-main.ts` propagation: pending
- IPC regression test: pending
- Real Native Responses validation: pending

### Next step

Continue the visible-text IPC fix in `browser-helper-main.ts`, then add regression tests and validate the full chain.

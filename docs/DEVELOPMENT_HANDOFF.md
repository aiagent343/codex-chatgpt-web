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

Before modifying code, update this document with the current status.

---

# 2. Project Overview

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

# 3. Core Architecture

## 3.1 Responses Layer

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

## 3.2 Browser Worker Layer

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

# 4. Launcher Helper Architecture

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

# 5. Current Confirmed Bug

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

but this value is lost in the Launcher IPC path.

Current broken path:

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

---

# 6. Required Fix

Modify:

```
src/adapters/chatgpt-web/launcher-helper-client.ts
```

Add:

```
responseTextMode: turn.responseTextMode
```

Modify:

```
src/adapters/chatgpt-web/browser-helper-main.ts
```

Add field:

```
responseTextMode?: "markdown" | "visible-text"
```

Restore:

```
responseTextMode: message.turn.responseTextMode
```

---

# 7. Testing Requirements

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

---

# 8. Known Secondary Issue

There are browser failure snapshots showing:

```
ChatGPT ended the turn with 'Something went wrong'. Retry the turn.
```

This is a separate problem.

Do not mix this with JSON corruption debugging.

Order:

1. Fix visible-text IPC propagation
2. Verify JSON corruption disappears
3. Analyze ChatGPT upstream failures

---

# 9. Development Rules

Before every code modification update:

```
Current Status
Changed Files
Architecture Impact
Testing Result
Remaining Problems
Next Step
```

Never leave undocumented architectural changes.

---

# 10. Current Development State

Date:

2026-08-09

Current branch:

agent/dev-handoff-visible-text-ipc

Current objective:

Repair Native Responses JSON reliability by completing visible-text propagation through Launcher IPC.

Next developer action:

Implement the two-file IPC fix and add regression tests.

import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createAcceptanceContract } from "../src/workbench/mission/acceptance";
import {
  CANONICAL_EVENT_KINDS,
  createCanonicalEvent,
} from "../src/workbench/runtime/canonical-event";

describe("TP-03 minimal CanonicalEvent contract", () => {
  test("admits only the authoritative thread, turn, item, tool, and final lifecycle", () => {
    expect(CANONICAL_EVENT_KINDS).toEqual([
      "THREAD_STARTED",
      "TURN_STARTED",
      "ITEM_STARTED",
      "ITEM_COMPLETED",
      "TOOL_CALL_STARTED",
      "TOOL_RESULT_COMPLETED",
      "FINAL_COMPLETED",
      "TURN_COMPLETED",
    ]);

    expect(() => createCanonicalEvent({
      kind: "ITEM_DELTA",
      authority: "source_lifecycle",
      source: "app_server",
      sourceEventType: "item/agentMessage/delta",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { delta: "not authoritative" },
    } as never)).toThrow(/unsupported canonical event kind/i);
  });

  test("rejects a non-authoritative raw source event even when mislabeled as a completed kind", () => {
    expect(() => createCanonicalEvent({
      kind: "ITEM_COMPLETED",
      authority: "source_lifecycle",
      source: "app_server",
      sourceEventType: "item/agentMessage/delta",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { item: { id: "item-1", type: "agentMessage", text: "delta fragment" } },
    })).toThrow(/source event type/i);
  });

  test("fails closed when a lifecycle identity required by its scope is absent", () => {
    expect(() => createCanonicalEvent({
      kind: "TURN_COMPLETED",
      authority: "source_lifecycle",
      source: "exec_json",
      sourceEventType: "turn.completed",
      threadId: "thread-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: {},
    })).toThrow(/turnId/i);

    expect(() => createCanonicalEvent({
      kind: "TOOL_RESULT_COMPLETED",
      authority: "source_lifecycle",
      source: "app_server",
      sourceEventType: "item/completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "item-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { exitCode: 0 },
    })).toThrow(/toolCallId/i);
  });

  test("does not promote plausible model text to final without an explicit output contract", () => {
    expect(() => createCanonicalEvent({
      kind: "FINAL_COMPLETED",
      authority: "source_lifecycle",
      source: "exec_json",
      sourceEventType: "item.completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "message-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { item: { id: "message-1", type: "agent_message", text: "This looks final." } },
    })).toThrow(/explicit output contract/i);

    const missionId = randomUUID();
    const acceptanceContract = createAcceptanceContract({
      missionId,
      cwd: process.cwd(),
      originalUserRequest: "最终回复必须逐条包含以下验收标记，每项各占一行：\nFALSE_SUCCESS=0",
      createdAt: "2026-08-31T12:00:00.000Z",
    });

    expect(() => createCanonicalEvent({
      kind: "FINAL_COMPLETED",
      authority: "explicit_output_contract",
      source: "exec_json",
      sourceEventType: "item.completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "tool-1",
      missionId,
      acceptanceContract,
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { item: { id: "tool-1", type: "command_execution", exit_code: 0, status: "completed" } },
    } as never)).toThrow(/agent message/i);

    expect(() => createCanonicalEvent({
      kind: "FINAL_COMPLETED",
      authority: "explicit_output_contract",
      source: "exec_json",
      sourceEventType: "item.completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "message-1",
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { item: { id: "message-1", type: "agent_message", text: "FALSE_SUCCESS=0" } },
    })).toThrow(/contract identity/i);

    expect(createCanonicalEvent({
      kind: "FINAL_COMPLETED",
      authority: "explicit_output_contract",
      source: "exec_json",
      sourceEventType: "item.completed",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "message-1",
      missionId,
      acceptanceContract,
      observedAt: "2026-08-31T12:00:00.000Z",
      payload: { item: { id: "message-1", type: "agent_message", text: "FALSE_SUCCESS=0" } },
    })).toMatchObject({
      kind: "FINAL_COMPLETED",
      authority: "explicit_output_contract",
      threadId: "thread-1",
      turnId: "turn-1",
      itemId: "message-1",
      missionId,
      outputContract: {
        contractId: acceptanceContract.contractId,
        contractVersion: acceptanceContract.contractVersion,
        missionId,
      },
    });
  });
});

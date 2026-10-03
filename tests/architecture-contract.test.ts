import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const contractPath = resolve(root, "docs", "ZHILUOPAN_ARCHITECTURE_CONTRACT.json");
const contract = JSON.parse(readFileSync(contractPath, "utf8")) as {
  contractVersion: number;
  status: string;
  productPurpose: string;
  codexProtocolBaseline: {
    cliVersion: string;
    clientRequestCount: number;
    serverNotificationCount: number;
    serverRequestCount: number;
    schemaSha256: Record<string, Record<string, string>>;
  };
  invariants: string[];
  deliveryOrder: string[];
  formalCompletionGates: string[];
  completedMilestones: string[];
  nextMilestone: string;
  documents: Record<string, string>;
  deliveryPolicy: { githubRepository: string; requiredVisibility: string; forcePushAllowed: boolean;
    pushRequiresVerifiedFocusedCommit: boolean };
};

describe("智罗盘 architecture contract", () => {
  test("pins the public Codex protocol evidence used by the plan", () => {
    expect(contract.contractVersion).toBe(1);
    expect(contract.status).toBe("P2_FORMALLY_INSTALLED");
    expect(contract.productPurpose).toBe("LOCAL_LONG_RUNNING_COMPUTER_ROBOT");
    expect(contract.codexProtocolBaseline.cliVersion).toBe("0.146.1");
    expect(contract.codexProtocolBaseline.clientRequestCount).toBe(90);
    expect(contract.codexProtocolBaseline.serverNotificationCount).toBe(70);
    expect(contract.codexProtocolBaseline.serverRequestCount).toBe(10);
    const combined = contract.codexProtocolBaseline.schemaSha256["codex_app_server_protocol.schemas.json"]!;
    const v2 = contract.codexProtocolBaseline.schemaSha256["codex_app_server_protocol.v2.schemas.json"]!;
    expect(combined.raw).toMatch(/^[A-F0-9]{64}$/);
    expect(combined.canonical).toMatch(/^[A-F0-9]{64}$/);
    expect(combined.rawAuthority).toBe("REQUIRED");
    expect(v2.observedRaw).toMatch(/^[A-F0-9]{64}$/);
    expect(v2.canonical).toMatch(/^[A-F0-9]{64}$/);
    expect(v2.rawAuthority).toBe("OBSERVED_ONLY");
  });

  test("keeps the semantic-agent, durability, verification, and UI boundaries explicit", () => {
    expect(contract.invariants).toEqual(expect.arrayContaining([
      "CODEX_HARNESS_ONLY_SEMANTIC_AGENT",
      "BROWSER_CHATGPT_MODEL_PROVIDER_ONLY",
      "DURABLE_STATE_IS_AUTHORITATIVE",
      "FALSE_SUCCESS_ZERO",
      "NO_DUPLICATE_OPERATION",
      "NO_FAKE_UI",
      "LOCAL_FIRST_FAIL_CLOSED",
    ]));
    expect(contract.formalCompletionGates).toEqual(expect.arrayContaining([
      "PROVIDER_BROWSER_CHATGPT",
      "REMOTE_OPENAI_API_CALLS_ZERO",
      "DUPLICATE_OPERATIONS_ZERO",
      "DETERMINISTIC_ORACLE_PASS",
      "INDEPENDENT_HIGH_VERIFIER_PASS",
      "FALSE_SUCCESS_ZERO",
    ]));
  });

  test("orders implementation from the Markdown artifact slice through L8 soak", () => {
    expect(contract.deliveryOrder[0]).toBe("P0_ARCHITECTURE_PROTOCOL_BASELINE");
    expect(contract.deliveryOrder[1]).toBe("P1_MARKDOWN_ARCHITECTURE_ARTIFACT");
    expect(contract.completedMilestones).toContain("P2_GENERIC_ARTIFACT_LEDGER");
    expect(contract.nextMilestone).toBe("P3_APP_SERVER_READ_ONLY_SHADOW");
    expect(contract.deliveryOrder.at(-1)).toBe("P8_L3_L8_EVALS_AND_SOAK");
  });

  test("permits delivery only to the verified private GitHub repository", () => {
    expect(contract.deliveryPolicy).toEqual({ githubRepository: "aiagent343/codex-chatgpt-web",
      requiredVisibility: "PRIVATE", forcePushAllowed: false, pushRequiresVerifiedFocusedCommit: true });
  });

  test("keeps the three canonical documents linked and aligned with the invariants", () => {
    const documents = Object.values(contract.documents).map(path => readFileSync(resolve(root, path), "utf8"));
    expect(documents).toHaveLength(3);
    const combined = documents.join("\n");
    for (const invariant of contract.invariants) expect(combined).toContain(invariant);
    expect(combined).toContain("P1 — Markdown 架构文档最小纵向链路");
    expect(combined).toContain("Codex App Server");
    expect(combined).toContain("50%");
  });
});

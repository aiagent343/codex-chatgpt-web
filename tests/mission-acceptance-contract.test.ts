import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { acceptanceContractFromJson, createAcceptanceContract } from "../src/workbench/mission/acceptance";

describe("TP-01 MissionAcceptanceContract", () => {
  test("compiles every explicit required final marker into a deterministic requirement", () => {
    const contract = createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: [
        "最终回复必须逐条包含以下验收标记，每项各占一行：",
        "EXTERNAL_HUMAN_SUBMIT_COUNT=1",
        "duplicate_operation=0",
        "FALSE_SUCCESS=0",
      ].join("\n"),
    });
    const requiredMarkers = contract.requirements
      .filter(requirement => (requirement.type as string) === "FINAL_CONTAINS")
      .map(requirement => requirement.expected?.content);

    expect(requiredMarkers).toEqual([
      "EXTERNAL_HUMAN_SUBMIT_COUNT=1",
      "duplicate_operation=0",
      "FALSE_SUCCESS=0",
    ]);
    expect(contract.requirements
      .filter(requirement => (requirement.type as string) === "FINAL_CONTAINS")
      .every(requirement => requirement.verificationMode === "DETERMINISTIC"))
      .toBe(true);
  });

  test("supports an English explicit exact-line marker list without capturing trailing prose", () => {
    const contract = createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: [
        "The final response must include each of these acceptance markers, one per line:",
        "same_thread=true",
        "duplicate_turn_dispatch=0",
        "Then explain any remaining risk.",
      ].join("\n"),
    });

    expect(contract.requirements
      .filter(requirement => requirement.type === "FINAL_CONTAINS")
      .map(requirement => requirement.expected?.content))
      .toEqual(["same_thread=true", "duplicate_turn_dispatch=0"]);
  });

  test("rejects tampered authoritative bytes for a required final marker", () => {
    const contract = createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: "最终回复必须包含以下验收标记，每项各占一行：\nFALSE_SUCCESS=0",
    });
    const marker = contract.requirements.find(requirement => requirement.type === "FINAL_CONTAINS")!;
    marker.expected!.expectedBytesSha256 = "0".repeat(64);

    expect(() => acceptanceContractFromJson(JSON.stringify(contract)))
      .toThrow("authoritative expected bytes failed integrity validation");

    const missingBytes = createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: "最终回复必须包含以下验收标记，每项各占一行：\nFALSE_SUCCESS=0",
    });
    const missingMarker = missingBytes.requirements.find(requirement => requirement.type === "FINAL_CONTAINS")!;
    delete missingMarker.expected!.expectedBytesBase64;
    expect(() => acceptanceContractFromJson(JSON.stringify(missingBytes)))
      .toThrow("FINAL_CONTAINS requires authoritative exact-line bytes");
  });

  test("does not turn incidental key-value prose into an output contract", () => {
    const contract = createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: "分析日志中的 status=failed，并解释根因。",
    });

    expect(contract.requirements.some(requirement => requirement.type === "FINAL_CONTAINS")).toBe(false);
  });

  test("uses the canonical artifact resolver for the Mission acceptance contract", () => {
    const requirementsFor = (prompt: string) => createAcceptanceContract({
      missionId: randomUUID(),
      cwd: process.cwd(),
      originalUserRequest: prompt,
    }).requirements.filter(requirement => requirement.type === "ARTIFACT_READY")
      .map(requirement => requirement.expected?.artifactType);

    expect(requirementsFor(
      "历史失败示例：生成 PPTX。现在请生成一份 Markdown 架构文档并给我下载，本次不要 PPTX。",
    )).toEqual(["markdown"]);
    expect(requirementsFor(
      "Previous evidence mentioned: create a PPTX. This time, create an architecture document for download.",
    )).toEqual(["markdown"]);
    expect(requirementsFor([
      "Historical failure evidence once said ‘create a PPTX presentation’; that is only a historical counterexample.",
      "The current request explicitly requires Markdown and explicitly forbids PPTX, slides, and presentations.",
      "Your assistant final itself must be the complete Markdown architecture document.",
    ].join("\n\n"))).toEqual(["markdown"]);
    expect(requirementsFor("请生成一份 PPTX 演示文稿并给我下载")).toEqual(["pptx"]);
    expect(requirementsFor("请生成一份 DOCX 文档并给我下载")).toEqual(["docx"]);
    expect(requirementsFor("Please export a PDF document for download")).toEqual(["pdf"]);
    expect(requirementsFor("请同时生成 PPTX 和一份架构文档")).toEqual([]);
  });
});

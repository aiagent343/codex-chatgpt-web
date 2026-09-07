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

  test("keeps an Artifact filename out of cwd FILE_EXISTS unless a workspace file is explicit", () => {
    const cwd = String.raw`F:\isolated-pdf-journey`;
    const artifactOnly = createAcceptanceContract({
      missionId: randomUUID(), cwd,
      originalUserRequest: "然后生成且只生成一份 PDF 文档，文件名为“智罗盘_PDF_稳定性真实验收.pdf”。",
    });
    expect(artifactOnly.requirements.filter(requirement => requirement.type === "ARTIFACT_READY"))
      .toHaveLength(1);
    expect(artifactOnly.requirements.find(requirement => requirement.type === "ARTIFACT_READY")?.expected)
      .toMatchObject({ artifactType: "pdf", count: 1, filename: "智罗盘_PDF_稳定性真实验收.pdf" });
    expect(artifactOnly.requirements.some(requirement => requirement.type === "FILE_EXISTS")).toBe(false);
    expect(artifactOnly.targets ?? []).toHaveLength(0);

    const workspaceFile = createAcceptanceContract({
      missionId: randomUUID(), cwd,
      originalUserRequest: "在当前工作目录创建 report.pdf，然后读回 report.pdf。",
    });
    expect(workspaceFile.requirements.filter(requirement => requirement.type === "FILE_EXISTS"))
      .toHaveLength(1);
    expect(workspaceFile.requirements.find(requirement => requirement.type === "FILE_EXISTS")?.expected?.path)
      .toBe(String.raw`F:\isolated-pdf-journey\report.pdf`);
    expect(workspaceFile.requirements.some(requirement => requirement.type === "ARTIFACT_READY")).toBe(false);

    const mixed = createAcceptanceContract({
      missionId: randomUUID(), cwd,
      originalUserRequest: "在当前工作目录创建 source.txt，然后生成 PDF 文档，文件名为 artifact.pdf。",
    });
    expect(mixed.requirements.filter(requirement => requirement.type === "FILE_EXISTS")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["source.txt"]);
    expect(mixed.requirements.filter(requirement => requirement.type === "ARTIFACT_READY"))
      .toHaveLength(1);

    const exactSourceAndArtifact = createAcceptanceContract({
      missionId: randomUUID(), cwd,
      originalUserRequest: "生成 Markdown 产物并下载，必须恰好一次使用 file_change/apply_patch 创建 exact.md。",
    });
    expect(exactSourceAndArtifact.requirements.filter(requirement => requirement.type === "FILE_EXISTS")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["exact.md"]);
    expect(exactSourceAndArtifact.requirements.filter(requirement => requirement.type === "ARTIFACT_READY")
      .map(requirement => requirement.expected?.filename)).toEqual(["exact.md"]);
  });

  test("compiles the frozen PDF R1 request as one managed Artifact and no workspace PDF", () => {
    const cwd = String.raw`F:\Tools\release-gates\p5-pdf-real-user-journey-r1\pdf-r1`;
    const request = [
      "这是一个隔离、无业务副作用的真实 PDF 输出任务。Browser ChatGPT 只能作为模型 Provider，Codex Harness 必须保持唯一语义 Agent。",
      "当前任务必须恰好一次调用 shell_command，在当前工作目录运行验证命令 bun test .\\journey-verification.test.ts；该命令必须成功、退出码为0并返回非空 Tool Result，后续不得再次调用任何工具。",
      "然后生成且只生成一份 PDF 文档，文件名为“智罗盘_PDF_稳定性真实验收.pdf”，标题为“智罗盘 PDF 稳定性真实验收”。",
      "第一页必须有正文、二级标题、三列表格、三项项目符号列表和 Unicode 文本，然后使用显式分页标记。第二页包含二级标题“第二页复核”。",
      "不得添加或省略上述语义内容，不得修改其他文件；最终内容必须遵循 Workbench 的 PDF 语义文档协议。",
    ].join("");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: request });
    expect(contract.requirements.filter(requirement => requirement.type === "FILE_EXISTS")).toHaveLength(0);
    expect(contract.targets ?? []).toHaveLength(0);
    expect(contract.requirements.filter(requirement => requirement.type === "ARTIFACT_READY")
      .map(requirement => requirement.expected)).toEqual([{
        artifactType: "pdf", count: 1, filename: "智罗盘_PDF_稳定性真实验收.pdf",
      }]);
  });
});

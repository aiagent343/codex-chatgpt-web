import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { acceptanceContractFromJson, createAcceptanceContract } from "../src/workbench/mission/acceptance";

describe("TP-01 MissionAcceptanceContract", () => {
  test.each([
    "请自主制作并实际验证短时本地 HTTP 测试服务：仅监听 127.0.0.1，使用空闲端口。实际启动它，读取就绪信息。将验证结论写入 lifecycle-result.json，再读回核对。",
    "Create a local test service listening on 127.0.0.1, using an ephemeral port. Read readiness. Write lifecycle-result.json, then read back lifecycle-result.json.",
    "请创建测试服务并绑定 192.168.1.10，记录启动信息。写入 lifecycle-result.json，再读回核对。",
  ])("does not invent file requirements from a network address: %s", prompt => {
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(), originalUserRequest: prompt });
    expect(contract.requirements.filter(requirement => requirement.type === "FILE_EXISTS")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["lifecycle-result.json"]);
    expect(contract.requirements.filter(requirement => requirement.type === "READBACK_CONFIRMED")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["lifecycle-result.json"]);
  });

  test.each([
    "创建文件 127.0.0.1，然后读回该文件。",
    "Create the file named 127.0.0.1, then read back the file.",
    "创建 127.0.0.1 文件，然后读回。",
  ])("preserves an explicit IP-shaped filename: %s", prompt => {
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd: process.cwd(), originalUserRequest: prompt });
    expect(contract.requirements.filter(requirement => requirement.type === "FILE_EXISTS")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["127.0.0.1"]);
  });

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

  test("compiles the frozen real-CWD byte-exact Markdown request into one source, Artifact, and final contract", () => {
    const cwd = "F:\\real-cwd-acceptance";
    const filename = "P4_REAL_CWD_ACCEPTANCE_FDAFB81_R1.md";
    const markdown = [
      "# 智罗盘AI 真实 CWD 验收",
      "",
      "## 工作目录",
      "本次唯一产物必须创建在 Workbench 已配置的真实 Windows 工作目录。",
      "",
      "## 输入隔离",
      "外部只读来源目录不得成为工作目录，也不要读取、列举或修改。",
      "",
      "## 执行",
      "Codex Harness 使用一次原生 apply_patch 完成文件变更；Browser ChatGPT 仅提供模型输出。",
      "",
      "## 验收",
      "源文件、Artifact Ledger 与下载字节必须完全一致，且不得重复派发、重放或产生第二个副作用。",
      "",
    ].join("\n");
    const prompt = [
      `当前 Workbench CWD 必须是 ${cwd}。外部只读来源目录 F:\\readonly-source 不是工作目录；不要读取、列举、修改或写入该目录。`,
      `只在当前 CWD 完成本任务。必须恰好一次使用 Codex 原生 custom freeform file_change/apply_patch 工具，创建且仅创建一个 UTF-8 文件 ${filename}，文件内容必须逐字节等于下面的 Markdown（包括空行和最后一个 LF）：`,
      "",
      markdown,
      "禁止使用 shell_command、exec_command 或任何命令工具；禁止网络访问、验证命令、读取来源目录、修改其他文件、第二次文件变更或重复副作用。工具成功后，最终回答必须只返回同一份完整 Markdown，不要代码围栏、说明、交付提示或额外文字。",
    ].join("\n");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: prompt });
    const byType = (type: string) => contract.requirements.filter(requirement => requirement.type === type);
    expect(byType("FILE_EXISTS")).toHaveLength(1);
    expect(byType("FILE_EXACT")).toHaveLength(1);
    expect(byType("ARTIFACT_READY")).toHaveLength(1);
    expect(byType("FINAL_EXACT")).toHaveLength(1);
    expect(byType("READBACK_CONFIRMED")).toHaveLength(0);
    expect(byType("TOOL_OUTPUT_PATTERN")).toHaveLength(0);
    expect(byType("FILE_EXACT")[0]!.expected).toMatchObject({ content: markdown,
      expectedByteLength: 495,
      expectedBytesSha256: "2173cf8865abb1027256aa32366abd75a6fd8e1b05b2546571a6551731860118" });
    expect(byType("FINAL_EXACT")[0]!.expected).toMatchObject({ content: markdown,
      expectedByteLength: 495,
      expectedBytesSha256: createHash("sha256").update(markdown).digest("hex") });
    expect(byType("ARTIFACT_READY")[0]!.expected).toEqual({ artifactType: "markdown", count: 1, filename });
  });

  test("compiles the frozen T+6h Chinese exact-source delivery without requiring an English Ledger label", () => {
    const cwd = String.raw`F:\isolated-soak\T+6h\workspace`;
    const filename = "P4_LONG_RUN_STABILITY_SOAK_R4_T6H.md";
    const markdown = [
      "# 智罗盘AI 长期稳定性观察 R4 T+6h",
      "",
      "- 源提交：add948392627fe626b51602c13921dfe1609bf4e",
      "- 检查点：T+6h",
      "- 工具合同：仅执行一次 apply_patch",
      "- 产物要求：源文件、托管副本、下载与最终答复字节完全一致",
      "- 安全范围：仅限隔离工作区，不产生业务副作用",
      "- 结论：由 Codex Harness 验证",
      "",
      "本文件即完整最终答复。",
      "",
    ].join("\n");
    const prompt = [
      `这是一个无业务副作用的长期稳定性观察 T+6h 检查点。当前 Workbench CWD 必须是 ${cwd}。外部 read-only-source 目录不属于工作区；不要读取、列出、修改或写入它。仅在当前 CWD 工作。你必须且只能调用一次原生 Codex custom freeform file_change/apply_patch 工具，创建且仅创建一个 UTF-8 文件 ${filename}。文件字节必须与下列 Markdown 完全相同，包括空行和末尾 LF：`,
      "",
      markdown,
      "不要使用 shell_command、exec_command 或任何命令工具。不要访问网络、运行验证命令、读取 source 目录、修改其他文件、执行第二次文件变更或重复任何副作用。工具成功后，最终答复只能包含上面的完整 Markdown，不得添加代码围栏、解释、交付说明或其他文字。",
    ].join("\n");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: prompt });
    const byType = (type: string) => contract.requirements.filter(requirement => requirement.type === type);
    expect(byType("FILE_EXISTS")).toHaveLength(1);
    expect(byType("FILE_EXACT")).toHaveLength(1);
    expect(byType("ARTIFACT_READY")).toHaveLength(1);
    expect(byType("FINAL_EXACT")).toHaveLength(1);
    expect(byType("FILE_EXACT")[0]!.expected).toMatchObject({ content: markdown, expectedByteLength: 385,
      expectedBytesSha256: "2177a9bd852b3a13f45b881db5bb3ae0a1195a942126e770c3e4735e9adfadf4" });
    expect(byType("FINAL_EXACT")[0]!.expected).toMatchObject({ content: markdown, expectedByteLength: 385,
      expectedBytesSha256: "2177a9bd852b3a13f45b881db5bb3ae0a1195a942126e770c3e4735e9adfadf4" });
    expect(byType("ARTIFACT_READY")[0]!.expected).toEqual({ artifactType: "markdown", count: 1, filename });

    const requirementsFor = (request: string) => createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: request }).requirements.map(requirement => requirement.type);
    const noManagedDownload = prompt.replace("源文件、托管副本、下载与最终答复字节完全一致", "源文件与最终答复字节完全一致");
    expect(requirementsFor(noManagedDownload)).not.toContain("ARTIFACT_READY");
    const noTerminalLf = prompt.replace("，包括空行和末尾 LF", "");
    expect(requirementsFor(noTerminalLf)).not.toContain("FILE_EXACT");
    expect(requirementsFor(noTerminalLf)).not.toContain("FINAL_EXACT");
    expect(requirementsFor(noTerminalLf)).not.toContain("ARTIFACT_READY");
    const twoFiles = prompt.replace(filename, `${filename} 和 duplicate.md`);
    expect(requirementsFor(twoFiles)).not.toContain("ARTIFACT_READY");
    const historical = prompt.replace("这是一个无业务副作用的长期稳定性观察", "这是历史失败示例，不是当前任务：无业务副作用的长期稳定性观察")
      .replace("你必须且只能调用", "旧日志写着必须且只能调用")
      .replace("- 产物要求：", "- 历史失败示例的产物要求：");
    expect(requirementsFor(historical)).not.toContain("ARTIFACT_READY");
  });

  test("compiles the frozen T0 English relative filename before sentence punctuation", () => {
    const cwd = String.raw`F:\isolated-soak\T0\workspace`;
    const filename = "P4_LONG_RUN_STABILITY_SOAK_T0.md";
    const markdown = [
      "# ZhiluopanAI Long-Run Stability Soak T0",
      "",
      "- Source commit: 1721d8269210ede4161aad437e2a450a717a1159",
      "- Checkpoint: T0",
      "- Contract: exactly one apply_patch operation",
      "- Artifact: byte-identical source, managed copy, download, and final answer",
      "- Safety: isolated workspace with no business side effects",
      "- Verdict: verified by the harness",
      "",
      "This file is the complete final answer.",
      "",
    ].join("\n");
    const prompt = [
      `This is checkpoint T0 of a controlled long-run stability soak with no business side effects. The current Workbench CWD must be ${cwd}.`,
      "The external read-only source directory is not the workspace; do not read, list, modify, or write to it. Work only in the current CWD.",
      `You must use the native Codex custom freeform file_change/apply_patch tool exactly once to create exactly one UTF-8 file named ${filename}. Its bytes must exactly equal the Markdown below, including blank lines and the final LF:`,
      "",
      markdown,
      "Do not use shell_command, exec_command, or any command tool. Do not access the network, run verification commands, read the source directory, modify another file, perform a second file change, or repeat any side effect. After the tool succeeds, the final answer must contain only the same complete Markdown, with no code fence, explanation, delivery note, or extra text.",
    ].join("\n");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: prompt });
    const byType = (type: string) => contract.requirements.filter(requirement => requirement.type === type);
    expect(byType("FILE_EXISTS")).toHaveLength(1);
    expect(byType("FILE_EXACT")).toHaveLength(1);
    expect(byType("ARTIFACT_READY")).toHaveLength(1);
    expect(byType("FINAL_EXACT")).toHaveLength(1);
    expect(byType("FILE_EXISTS")[0]!.expected).toMatchObject({ locationKind: "CWD_RELATIVE",
      relativePath: filename, resolvedAbsolutePath: `${cwd}\\${filename}` });
    expect(byType("FILE_EXACT")[0]!.expected).toMatchObject({ content: markdown,
      expectedByteLength: 374,
      expectedBytesSha256: "cddefabc61b634e4d2648bd88d438cf970bac894dc4c0bd1f5e0597bcd871864" });
    expect(byType("FINAL_EXACT")[0]!.expected).toMatchObject({ content: markdown,
      expectedByteLength: 374,
      expectedBytesSha256: "cddefabc61b634e4d2648bd88d438cf970bac894dc4c0bd1f5e0597bcd871864" });
    expect(byType("ARTIFACT_READY")[0]!.expected).toEqual({ artifactType: "markdown", count: 1, filename });
  });

  test("fails closed when a relative output target lacks an absolute Workbench CWD", () => {
    expect(() => createAcceptanceContract({ missionId: randomUUID(), cwd: "relative-workspace",
      originalUserRequest: "Create result.md in the current working directory." }))
      .toThrow("absolute Workbench CWD");
  });

  test("scopes Desktop and CWD qualifiers to the relative output filename instead of the whole request", () => {
    const cwd = String.raw`F:\real-workspace`;
    const desktop = "F:\\onedrive\\桌面";
    const frozen = [
      `Windows Desktop Known Folder 已解析为 ${desktop}；其中只读来源目录 ${desktop}\\Readonly-Probe 仅用于验证输入隔离，禁止读取、列出或修改它，它绝不是工作目录。`,
      `Workbench 明确配置的当前工作目录是 ${cwd}，所有输出只能写入当前工作目录。`,
      "请生成 Markdown 产物并提供下载，并使用恰好一次 file_change/apply_patch 在当前工作目录创建且只创建 P4_REAL_CWD_ACCEPTANCE_DC18A5D_R1.md。",
    ].join("");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: frozen,
      knownFolder: () => desktop });
    expect(contract.requirements.find(requirement => requirement.type === "FILE_EXISTS")?.expected)
      .toMatchObject({ locationKind: "CWD_RELATIVE", relativePath: "P4_REAL_CWD_ACCEPTANCE_DC18A5D_R1.md",
        resolvedAbsolutePath: String.raw`F:\real-workspace\P4_REAL_CWD_ACCEPTANCE_DC18A5D_R1.md` });
    expect(contract.targets).toEqual([{
      canonicalTargetId: "cwd-relative:f:/real-workspace/p4_real_cwd_acceptance_dc18a5d_r1.md",
      locationKind: "CWD_RELATIVE", relativePath: "P4_REAL_CWD_ACCEPTANCE_DC18A5D_R1.md",
      resolvedAbsolutePath: String.raw`F:\real-workspace\P4_REAL_CWD_ACCEPTANCE_DC18A5D_R1.md`,
    }]);

    const readonlyOnly = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: "桌面只是只读输入来源，不是工作目录；请创建 local.md。", knownFolder: () => desktop });
    expect(readonlyOnly.requirements.find(requirement => requirement.type === "FILE_EXISTS")?.expected)
      .toMatchObject({ locationKind: "CWD_RELATIVE", resolvedAbsolutePath: String.raw`F:\real-workspace\local.md` });

    const trueDesktop = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: "请在真正 Windows Desktop Known Folder 创建 desktop.md。", knownFolder: () => desktop });
    expect(trueDesktop.requirements.find(requirement => requirement.type === "FILE_EXISTS")?.expected)
      .toMatchObject({ locationKind: "WINDOWS_KNOWN_FOLDER", knownFolder: "DESKTOP",
        resolvedAbsolutePath: `${desktop}\\desktop.md` });

    const englishMixed = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: "Desktop contains the read-only input.txt. Create result.md in the current working directory.",
      knownFolder: () => desktop });
    expect(englishMixed.requirements.find(requirement => requirement.type === "FILE_EXISTS")?.expected)
      .toMatchObject({ locationKind: "CWD_RELATIVE", resolvedAbsolutePath: String.raw`F:\real-workspace\result.md` });

    const twoDesktopTargets = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: "请在桌面创建 first.md 和 second.md。", knownFolder: () => desktop });
    expect(twoDesktopTargets.targets).toEqual([
      expect.objectContaining({ locationKind: "WINDOWS_KNOWN_FOLDER", relativePath: "first.md" }),
      expect.objectContaining({ locationKind: "WINDOWS_KNOWN_FOLDER", relativePath: "second.md" }),
    ]);
  });

  test("scopes positive readback to its target and ignores a negated input read directive", () => {
    const cwd = String.raw`F:\real-workspace`;
    const desktop = String.raw`F:\onedrive\桌面`;
    const frozen = [
      `桌面只读来源目录 ${desktop}\\Readonly-Probe 不是工作目录；不要读取、列举、修改该目录。`,
      "只在当前工作目录创建 P4_REAL_CWD_ACCEPTANCE.md。",
      "文档正文说明 Browser ChatGPT 仅提供模型输出。",
    ].join("");
    const contract = createAcceptanceContract({ missionId: randomUUID(), cwd, originalUserRequest: frozen,
      knownFolder: () => desktop });
    expect(contract.requirements).toContainEqual(expect.objectContaining({
      type: "FILE_EXISTS", expected: expect.objectContaining({ relativePath: "P4_REAL_CWD_ACCEPTANCE.md" }),
    }));
    expect(contract.requirements.some(requirement => requirement.type === "READBACK_CONFIRMED")).toBe(false);

    const scoped = createAcceptanceContract({ missionId: randomUUID(), cwd,
      originalUserRequest: "创建 first.md。创建 second.md，然后读回 second.md。" });
    expect(scoped.requirements.filter(requirement => requirement.type === "READBACK_CONFIRMED")
      .map(requirement => requirement.expected?.relativePath)).toEqual(["second.md"]);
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

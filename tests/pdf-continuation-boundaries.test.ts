import { expect, test } from "bun:test";
import { resolveDocumentFollowupGoal } from "../src/workbench/artifacts";
import { isCompletionVerifierControlText } from "../src/workbench/mission/acceptance";
import { artifactAwarePrompt } from "../src/workbench/codex-runner";

const original = "生成 PDF 文档，完整保留原始策略。";
test("only an adjacent same-type document goal can be inherited", () => {
  expect(resolveDocumentFollowupGoal("继续", [{ goal: "继续", documentOnly: false },
    { goal: original, documentOnly: true }])).toContain(original);
  for (const history of [[], [{ goal: "检查服务器", documentOnly: false }, { goal: original, documentOnly: true }],
    [{ goal: original, documentOnly: false }]]) expect(resolveDocumentFollowupGoal("继续", history)).toBe("继续");
  expect(resolveDocumentFollowupGoal("发给我DOCX文件", [{ goal: original, documentOnly: true }])).toBe("发给我DOCX文件");
  expect(resolveDocumentFollowupGoal("不要继续", [{ goal: original, documentOnly: true }])).toBe("不要继续");
  expect(resolveDocumentFollowupGoal("继续交易", [{ goal: original, documentOnly: true }])).toBe("继续交易");
});

test("verifier protocol is control data but its quoted documentation is not", () => {
  const frame = `<ZLP_VERIFY nonce="${"a".repeat(32)}"><RESULT>PASS</RESULT></ZLP_VERIFY nonce="${"a".repeat(32)}">`;
  for (const text of [frame, `[[[STRING_RAW_BEGIN:${"b".repeat(32)}]]]${frame}`, "```xml\n" + frame + "\n```"])
    expect(isCompletionVerifierControlText(text)).toBe(true);
  expect(isCompletionVerifierControlText("# 协议说明\n\n示例：\n" + frame)).toBe(false);
  expect(isCompletionVerifierControlText("正确的文档正文。")).toBe(false);
});

test("document repair receives original content contract and explicit execution role", () => {
  const prompt = artifactAwarePrompt({ conversationId: "fixture", cwd: ".", model: "chatgpt-web/high", effort: "high",
    prompt: "Repair the incomplete artifact", artifactNonce: "fixture", artifactType: "pdf", artifactContractPrompt: original });
  expect(prompt).toContain(original);
  expect(prompt).toContain("Repair the incomplete artifact");
  expect(prompt).toContain("不是验收回合");
  expect(prompt).toContain("Workbench 将从同一结构化语义模型确定性生成 PDF");
});

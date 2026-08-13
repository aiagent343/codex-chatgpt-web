import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { resolveWindowsKnownFolder, type KnownFolderResolver } from "../known-folders";

export const VERIFICATION_MODES = [
  "DETERMINISTIC", "TOOL_EVIDENCE", "ARTIFACT_EVIDENCE", "MODEL_ASSISTED", "USER_CONFIRMATION",
] as const;
export type VerificationMode = typeof VERIFICATION_MODES[number];
export type AcceptanceRequirementStatus = "PENDING" | "PASS" | "FAIL" | "WAITING_USER";

export interface AcceptanceRequirement {
  requirementId: string;
  description: string;
  type: string;
  required: boolean;
  verificationMode: VerificationMode;
  evidenceRefs: string[];
  status: AcceptanceRequirementStatus;
  expected?: Record<string, unknown>;
}

export interface MissionAcceptanceContract {
  schemaVersion: 1;
  contractVersion: number;
  missionId: string;
  originalUserRequest: string;
  normalizedGoal: string;
  requirements: AcceptanceRequirement[];
  createdAt: string;
}

export type VerificationStatus = "PASS" | "FAIL_RECOVERABLE" | "WAITING_USER" | "FAIL_TERMINAL";

export interface VerificationGap {
  gapId: string;
  requirementId: string;
  expected: string;
  actual: string;
  repairInstruction: string;
}

export interface VerificationEvidence {
  evidenceId: string;
  kind: string;
  sourceId?: string;
  summary: string;
  sha256?: string;
  requirementId?: string;
  path?: string;
  actualTextSha256?: string;
  exact?: boolean;
}

export interface VerificationRequirementResult extends AcceptanceRequirement {
  reason: string;
}

export interface VerificationResult {
  verificationId: string;
  missionId: string;
  checkedAt: string;
  contractVersion: number;
  status: VerificationStatus;
  requirements: VerificationRequirementResult[];
  evidence: VerificationEvidence[];
  gaps: VerificationGap[];
  reasonCode: string;
  recommendedNextAction: "COMPLETE" | "REPAIR_GAPS" | "ASK_USER" | "TERMINAL";
  candidateFinalHash: string;
  repairAttempt: number;
}

function normalized(value: string): string { return value.replace(/\s+/g, " ").trim(); }
function requirementId(seed: string): string {
  return `REQ_${createHash("sha256").update(seed).digest("hex").slice(0, 12).toUpperCase()}`;
}

function addRequirement(target: AcceptanceRequirement[], input: Omit<AcceptanceRequirement, "requirementId" | "status" | "evidenceRefs">): AcceptanceRequirement {
  const id = requirementId(`${input.type}:${input.description}:${JSON.stringify(input.expected ?? {})}`);
  const existing = target.find(value => value.requirementId === id);
  if (existing) return existing;
  const requirement = { ...input, requirementId: id, evidenceRefs: [], status: "PENDING" as const };
  target.push(requirement);
  return requirement;
}

function exactContent(goal: string): string | undefined {
  const match = /(?:文件(?:最终)?内容|内容)\s*(?:必须\s*)?(?:完全\s*)?(?:等于|为|是)\s*[：:\s“”"']*([^\r\n“”"'，。,;；]{1,500})/i.exec(goal)
    ?? /content\s*(?:must\s*)?(?:exactly\s*)?(?:equal|be|is)\s*[：:\s“”"']*([^\r\n“”"'，。,;；]{1,500})/i.exec(goal);
  return match?.[1]?.trim().replace(/[，。,;；]\s*$/, "") || undefined;
}

function desktopRequested(goal: string): boolean {
  return /(?:在|到|放到?|保存到?|创建到?)\s*[“”"']?(?:用户)?桌面[“”"']?|(?:on|to|in)\s+(?:the\s+)?(?:user\s+)?desktop\b/i.test(goal);
}

function explicitReadbackRequested(goal: string): boolean {
  return /(?:重新)?读取|读回|read\s*back|re-?read/i.test(goal);
}

function explicitFileRequirements(goal: string, cwd: string, target: AcceptanceRequirement[],
  knownFolder: KnownFolderResolver): void {
  const pathMatches = [...goal.matchAll(/(?:^|[\s“”"'`：:])([A-Za-z]:[\\/][^\r\n“”"'`]+?\.[A-Za-z0-9]{1,8}|[\w\-.\u4e00-\u9fff]+\.(?:txt|json|csv|md|pptx|zip))(?:[\s“”"'`，。,;；]|$)/g)];
  const exact = exactContent(goal);
  const useDesktop = desktopRequested(goal);
  for (const match of pathMatches) {
    const raw = match[1]!.trim();
    const semanticLocation = !isAbsolute(raw) && useDesktop ? "DESKTOP" : undefined;
    const path = isAbsolute(raw) ? resolve(raw)
      : semanticLocation === "DESKTOP" ? join(knownFolder("Desktop"), raw) : resolve(cwd, raw);
    const location = semanticLocation ? { semanticLocation, resolvedPath: path, relativePath: raw } : {};
    const existsRequirement = addRequirement(target, { description: `Required output exists: ${path}`, type: "FILE_EXISTS",
      required: true, verificationMode: "DETERMINISTIC", expected: { path, ...location } });
    if (exact) addRequirement(target, { description: `Required exact content for ${path}`, type: "FILE_EXACT", required: true,
      verificationMode: "DETERMINISTIC", expected: { path, content: exact, targetRef: existsRequirement.requirementId, ...location } });
    if (explicitReadbackRequested(goal)) addRequirement(target, { description: `Required readback confirmation for ${path}`,
      type: "READBACK_CONFIRMED", required: true, verificationMode: "DETERMINISTIC",
      expected: { path, ...(exact ? { content: exact } : {}), targetRef: existsRequirement.requirementId, ...location } });
  }
}

export function createAcceptanceContract(input: {
  missionId: string; originalUserRequest: string; cwd: string; createdAt?: string; knownFolder?: KnownFolderResolver;
}): MissionAcceptanceContract {
  const goal = normalized(input.originalUserRequest);
  const requirements: AcceptanceRequirement[] = [];
  addRequirement(requirements, { description: "No unresolved unsafe operation", type: "UNSAFE_OPERATION_GATE",
    required: true, verificationMode: "DETERMINISTIC" });
  addRequirement(requirements, { description: "All dispatched operations are durably resolved", type: "OPERATION_RESOLUTION",
    required: true, verificationMode: "TOOL_EVIDENCE" });
  explicitFileRequirements(input.originalUserRequest, input.cwd, requirements, input.knownFolder ?? resolveWindowsKnownFolder);
  if (/\b(pptx|powerpoint|slide deck)\b|PPT|幻灯片|演示文稿/i.test(goal)) {
    addRequirement(requirements, { description: "Requested presentation artifact is registered, present, and valid",
      type: "ARTIFACT_READY", required: true, verificationMode: "ARTIFACT_EVIDENCE" });
  }
  if (/分析|梳理|总结|识别|列出|analy[sz]e|review|summari[sz]e|identify|explain/i.test(goal)) {
    addRequirement(requirements, { description: `Semantic completeness of the requested analysis: ${goal}`,
      type: "SEMANTIC_COMPLETENESS", required: true, verificationMode: "MODEL_ASSISTED" });
  }
  if (/本人.{0,12}(确认|验收|看看)|用户确认|user confirmation|approve the ui|满意/i.test(goal)) {
    addRequirement(requirements, { description: "Explicit user confirmation is required", type: "USER_CONFIRMATION",
      required: true, verificationMode: "USER_CONFIRMATION" });
  }
  if (requirements.length === 2) {
    addRequirement(requirements, { description: `The final answer substantively satisfies the user request: ${goal}`,
      type: "SEMANTIC_COMPLETENESS", required: true, verificationMode: "MODEL_ASSISTED" });
  }
  return { schemaVersion: 1, contractVersion: 1, missionId: input.missionId,
    originalUserRequest: input.originalUserRequest, normalizedGoal: goal, requirements,
    createdAt: input.createdAt ?? new Date().toISOString() };
}

export function verifierNonce(): string { return randomBytes(16).toString("hex"); }

export interface ModelVerifierDecision { status: VerificationStatus; reasonCode: string; gaps: string[]; }

export function modelVerifierPrompt(input: { nonce: string; contract: MissionAcceptanceContract;
  candidateFinal: string; evidence: VerificationEvidence[]; requirements: AcceptanceRequirement[] }): string {
  return [
    "You are the independent completion verifier for the same Mission. Do not execute tools and do not trust the candidate's self-claim.",
    "Judge only the supplied original request, requirements, durable evidence, and candidate final.",
    "Return exactly one framed decision with the exact nonce; no Markdown or explanation outside it.",
    `<ZLP_VERIFY nonce="${input.nonce}">`,
    "<RESULT>PASS|FAIL_RECOVERABLE|WAITING_USER|FAIL_TERMINAL</RESULT>",
    "<REASON_CODE>short_machine_code</REASON_CODE>",
    "<GAPS>one concise gap per line, or NONE</GAPS>",
    `</ZLP_VERIFY nonce="${input.nonce}">`,
    `ORIGINAL_REQUEST:\n${input.contract.originalUserRequest}`,
    `REQUIREMENTS:\n${JSON.stringify(input.requirements)}`,
    `DURABLE_EVIDENCE:\n${JSON.stringify(input.evidence)}`,
    `CANDIDATE_FINAL_CLAIM:\n${input.candidateFinal}`,
  ].join("\n\n");
}

export function parseModelVerifierDecision(raw: string, nonce: string): ModelVerifierDecision {
  const escaped = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...raw.matchAll(new RegExp(`<ZLP_VERIFY nonce="${escaped}">([\\s\\S]*?)<\\/ZLP_VERIFY nonce="${escaped}">`, "g"))];
  if (matches.length !== 1) throw new Error("Verifier returned an invalid or non-unique framed decision");
  const body = matches[0]![1]!;
  const status = /<RESULT>(PASS|FAIL_RECOVERABLE|WAITING_USER|FAIL_TERMINAL)<\/RESULT>/.exec(body)?.[1] as VerificationStatus | undefined;
  const reasonCode = /<REASON_CODE>([A-Za-z0-9_.-]{1,120})<\/REASON_CODE>/.exec(body)?.[1];
  const gapText = /<GAPS>([\s\S]*?)<\/GAPS>/.exec(body)?.[1]?.trim();
  if (!status || !reasonCode || gapText === undefined) throw new Error("Verifier framed decision is incomplete");
  const gaps = /^NONE$/i.test(gapText) ? [] : gapText.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
  if (status === "PASS" && gaps.length) throw new Error("Verifier PASS decision cannot contain gaps");
  return { status, reasonCode, gaps };
}

export function acceptanceContractFromJson(raw: string): MissionAcceptanceContract {
  const value = JSON.parse(raw) as MissionAcceptanceContract;
  if (value?.schemaVersion !== 1 || value.contractVersion < 1 || !value.missionId
    || !value.originalUserRequest || !Array.isArray(value.requirements)) {
    throw new Error("Acceptance Contract JSON is invalid");
  }
  const seen = new Set<string>();
  for (const requirement of value.requirements) {
    if (!requirement.requirementId || seen.has(requirement.requirementId) || !requirement.description
      || typeof requirement.required !== "boolean" || !VERIFICATION_MODES.includes(requirement.verificationMode)) {
      throw new Error("Acceptance Contract contains an invalid requirement");
    }
    seen.add(requirement.requirementId);
  }
  return value;
}

export function modelAcceptanceContractPrompt(input: { nonce: string; missionId: string; originalUserRequest: string;
  cwd: string; deterministicRequirements: AcceptanceRequirement[] }): string {
  return [
    "Extract only acceptance requirements that are explicit in the original request and were not captured deterministically.",
    "Do not weaken, remove, or rewrite supplied deterministic requirements. Return no more than 12 requirements.",
    "Return exactly one nonce-framed UTF-8 JSON object and no text outside the frame.",
    `<ZLP_ACCEPTANCE nonce="${input.nonce}">`,
    '{"requirements":[{"description":"...","type":"SEMANTIC_COMPLETENESS","required":true,"verificationMode":"MODEL_ASSISTED"}]}',
    `</ZLP_ACCEPTANCE nonce="${input.nonce}">`,
    `MISSION_ID:${input.missionId}`,
    `CWD:${input.cwd}`,
    `ORIGINAL_REQUEST:\n${input.originalUserRequest}`,
    `DETERMINISTIC_REQUIREMENTS:\n${JSON.stringify(input.deterministicRequirements)}`,
  ].join("\n\n");
}

export function mergeModelAcceptanceContract(contract: MissionAcceptanceContract, raw: string, nonce: string): MissionAcceptanceContract {
  const escaped = nonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matches = [...raw.matchAll(new RegExp(`<ZLP_ACCEPTANCE nonce="${escaped}">([\\s\\S]*?)<\\/ZLP_ACCEPTANCE nonce="${escaped}">`, "g"))];
  if (matches.length !== 1) throw new Error("Acceptance extractor returned an invalid or non-unique frame");
  const parsed = JSON.parse(matches[0]![1]!.trim()) as { requirements?: Array<Partial<AcceptanceRequirement>> };
  if (!Array.isArray(parsed.requirements) || parsed.requirements.length > 12) throw new Error("Acceptance extractor requirements are invalid");
  const requirements = [...contract.requirements];
  for (const value of parsed.requirements) {
    if (!value.description || value.type !== "SEMANTIC_COMPLETENESS" || value.verificationMode !== "MODEL_ASSISTED"
      || value.required !== true) throw new Error("Acceptance extractor attempted an unsupported requirement");
    addRequirement(requirements, { description: value.description, type: value.type, required: true,
      verificationMode: "MODEL_ASSISTED" });
  }
  return acceptanceContractFromJson(JSON.stringify({ ...contract, requirements }));
}

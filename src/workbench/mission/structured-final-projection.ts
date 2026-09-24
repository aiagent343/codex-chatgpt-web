import { createHash } from "node:crypto";
import { structuredDocumentSemanticSourceSha256, structuredDocumentSemanticStructure,
  structuredDocumentSemanticStructureSha256 } from "../../artifacts/document-verifier";
import { parseStructuredDocument, structuredDocumentDecorationsFromRequest } from "../../artifacts/semantic-office-document";
import type { ArtifactRecord } from "../types";
import { authoritativeExpectedBytes, type MissionAcceptanceContract } from "./acceptance";
import { missionOperationTrustedForVerification, operationOutputText } from "./tool-evidence";
import type { MissionOperationRecord } from "./types";

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface StructuredFinalExactProjection {
  text: string;
  artifactId: string;
  requirementId: string;
  rawCandidateSha256: string;
  expectedSha256: string;
  semanticSourceSha256: string;
}

/**
 * Project Browser-rendered Markdown back to the user's exact bytes only when the completed,
 * byte-verified structured Artifact proves both forms describe the identical semantic source.
 * This is deliberately not a generic Markdown normalizer: any semantic, ordering, table,
 * page-break, Unicode, type, identity, or binding mismatch returns no projection.
 */
export function projectStructuredFinalExactSerialization(input: {
  contract: MissionAcceptanceContract;
  candidateFinal: string;
  artifact: ArtifactRecord;
  operations: readonly MissionOperationRecord[];
}): StructuredFinalExactProjection | null {
  const exact = input.contract.requirements.filter(requirement => requirement.required
    && requirement.type === "FINAL_EXACT");
  const requested = input.contract.requirements.filter(requirement => requirement.required
    && requirement.type === "ARTIFACT_READY" && requirement.expected?.count === 1);
  if (exact.length !== 1 || requested.length !== 1 || input.operations.length !== 1
    || input.operations[0]!.missionId !== input.contract.missionId
    || !missionOperationTrustedForVerification(input.operations[0]!)
    || !operationOutputText(input.operations[0]!.output).trim()
    || (input.artifact.type !== "pdf" && input.artifact.type !== "docx")) {
    return null;
  }
  const artifactRequirement = requested[0]!;
  const expectedType = artifactRequirement.expected?.artifactType;
  const expectedFilename = artifactRequirement.expected?.filename;
  const artifact = input.artifact;
  const structuredType = artifact.type === "docx" ? "docx" : "pdf";
  const binding = artifact.preview?.structureBinding;
  if (expectedType !== artifact.type
    || (typeof expectedFilename === "string" && expectedFilename !== artifact.filename)
    || artifact.status !== "ready" || artifact.verificationStatus !== "passed"
    || artifact.generator !== "structured-document" || artifact.generatorVersion !== "3"
    || artifact.lineage.artifactMissionId !== input.contract.missionId
    || !artifact.sha256 || artifact.sizeBytes === null
    || artifact.preview?.previewMode !== "structured-document"
    || artifact.preview.sourceFormat !== "semantic-document"
    || !binding || binding.schemaVersion !== 1 || binding.source !== "structured-document-spec"
    || binding.artifactId !== artifact.id || binding.filename !== artifact.filename
    || binding.generatorVersion !== artifact.generatorVersion
    || binding.documentSha256 !== artifact.sha256
    || !artifact.lineage.structuredDocumentSourceSha256
    || artifact.lineage.structuredDocumentSourceSha256 !== binding.semanticSourceSha256) {
    return null;
  }
  const expectedBytes = authoritativeExpectedBytes(exact[0]!);
  if (!expectedBytes) return null;
  const expectedText = expectedBytes.toString("utf8");
  if (!Buffer.from(expectedText, "utf8").equals(expectedBytes)) return null;
  try {
    const decorations = structuredDocumentDecorationsFromRequest(input.contract.originalUserRequest, structuredType);
    const expectedSpec = parseStructuredDocument(expectedText, decorations);
    const expectedSemanticSha256 = structuredDocumentSemanticSourceSha256(expectedSpec);
    const candidateSemanticSha256 = structuredDocumentSemanticSourceSha256(
      parseStructuredDocument(input.candidateFinal, decorations));
    const expectedStructure = structuredDocumentSemanticStructure(expectedSpec);
    if (expectedSemanticSha256 !== candidateSemanticSha256
      || expectedSemanticSha256 !== binding.semanticSourceSha256
      || structuredDocumentSemanticStructureSha256(expectedSpec) !== binding.semanticStructureSha256
      || Object.entries(expectedStructure).some(([key, value]) =>
        JSON.stringify(artifact.preview?.[key as keyof typeof artifact.preview]) !== JSON.stringify(value))) return null;
    return {
      text: expectedText,
      artifactId: artifact.id,
      requirementId: exact[0]!.requirementId,
      rawCandidateSha256: sha256(input.candidateFinal),
      expectedSha256: sha256(expectedBytes),
      semanticSourceSha256: expectedSemanticSha256,
    };
  } catch {
    return null;
  }
}

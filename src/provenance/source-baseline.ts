import { createHash } from "node:crypto";

export type RepositoryVisibility = "PRIVATE" | "PUBLIC" | "UNKNOWN";

export interface SourceBaselineContract {
  schemaVersion: 1;
  repository: {
    githubRepository: string;
    targetBranch: string;
    requiredVisibility: RepositoryVisibility;
  };
  requestedAuditCommit: string;
  auditSnapshot: {
    workingHead: string;
    cleanTree: boolean;
    trackedChanges: number;
    untrackedChanges: number;
  };
  construction: {
    baseCommit: string;
    branch: string;
    cleanTree: boolean;
  };
  package: {
    sourceCommit: string;
    buildId: string;
    manifestSha256: string;
    installerSha256: string;
    sourceTreeClean: boolean;
  };
  installed: {
    sourceCommit: string;
    buildId: string;
    manifestSha256: string;
    launcherSha256: string;
  };
  codex: {
    version: string;
    binarySha256: string;
  };
  protocol: {
    command: string;
    arguments: string[];
    experimental: boolean;
    canonicalization: "RECURSIVE_SORTED_KEYS_JSON_UTF8_V1";
    schemaArtifacts: Record<string, {
      path: string;
      bytes: number;
      rawSha256: string;
      rawAuthority: "REQUIRED" | "OBSERVED_ONLY";
      canonicalSha256: string;
    }>;
  };
}

export interface ObservedSourceIdentity {
  githubRepository: string;
  targetBranch: string;
  requiredVisibility: RepositoryVisibility;
  requestedAuditCommit: string;
  workingHead: string;
  workingTreeClean: boolean;
  constructionBaseCommit: string;
  constructionBranch: string;
  constructionEstablishedFromCleanTree: boolean;
  packagedSourceCommit: string;
  packagedBuildId: string;
  packageManifestSha256: string;
  installerSha256: string;
  packageSourceTreeClean: boolean;
  installedSourceCommit: string;
  installedBuildId: string;
  installedManifestSha256: string;
  installedLauncherSha256: string;
  codexVersion: string;
  codexBinarySha256: string;
  protocolCommand: string;
  protocolArguments: string[];
  protocolExperimental: boolean;
  protocolSchemaRawSha256: Record<string, string>;
  protocolSchemaCanonicalSha256: Record<string, string>;
}

export type SourceBaselineIssueCode =
  | "REPOSITORY_MISMATCH"
  | "TARGET_BRANCH_MISMATCH"
  | "REPOSITORY_VISIBILITY_MISMATCH"
  | "REQUESTED_AUDIT_COMMIT_MISMATCH"
  | "WORKING_HEAD_MISMATCH"
  | "WORKING_TREE_STATE_MISMATCH"
  | "CONSTRUCTION_BASE_MISMATCH"
  | "CONSTRUCTION_BRANCH_MISMATCH"
  | "CONSTRUCTION_SOURCE_TREE_NOT_CLEAN"
  | "PACKAGED_SOURCE_COMMIT_MISMATCH"
  | "PACKAGED_BUILD_ID_MISMATCH"
  | "PACKAGE_MANIFEST_DIGEST_MISMATCH"
  | "INSTALLER_DIGEST_MISMATCH"
  | "PACKAGE_SOURCE_TREE_NOT_CLEAN"
  | "INSTALLED_SOURCE_COMMIT_MISMATCH"
  | "INSTALLED_BUILD_ID_MISMATCH"
  | "INSTALLED_MANIFEST_DIGEST_MISMATCH"
  | "INSTALLED_LAUNCHER_DIGEST_MISMATCH"
  | "CODEX_VERSION_MISMATCH"
  | "CODEX_BINARY_DIGEST_MISMATCH"
  | "PROTOCOL_SCHEMA_GENERATION_OPTIONS_MISMATCH"
  | "PROTOCOL_SCHEMA_BYTES_MISMATCH"
  | "PROTOCOL_SCHEMA_FINGERPRINT_MISMATCH";

export interface SourceBaselineIssue {
  code: SourceBaselineIssueCode;
  message: string;
}

export interface SourceBaselineValidation {
  ok: boolean;
  issues: SourceBaselineIssue[];
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonicalize(record[key])]));
}

export function canonicalJsonSha256(json: string): string {
  const canonical = JSON.stringify(canonicalize(JSON.parse(json)));
  return createHash("sha256").update(canonical, "utf8").digest("hex").toUpperCase();
}

function sameRecord(expected: Record<string, string>, actual: Record<string, string>): boolean {
  const expectedEntries = Object.entries(expected).sort(([left], [right]) => left.localeCompare(right));
  const actualEntries = Object.entries(actual).sort(([left], [right]) => left.localeCompare(right));
  return JSON.stringify(expectedEntries) === JSON.stringify(actualEntries);
}

export function validateSourceBaseline(
  baseline: SourceBaselineContract,
  observed: ObservedSourceIdentity,
): SourceBaselineValidation {
  const issues: SourceBaselineIssue[] = [];
  const add = (condition: boolean, code: SourceBaselineIssueCode, message: string): void => {
    if (!condition) issues.push({ code, message });
  };

  add(observed.githubRepository === baseline.repository.githubRepository,
    "REPOSITORY_MISMATCH", "Observed GitHub repository does not match the source baseline");
  add(observed.targetBranch === baseline.repository.targetBranch,
    "TARGET_BRANCH_MISMATCH", "Observed target branch does not match the source baseline");
  add(observed.requiredVisibility === baseline.repository.requiredVisibility,
    "REPOSITORY_VISIBILITY_MISMATCH", "Observed repository visibility does not match the source baseline");
  add(observed.requestedAuditCommit === baseline.requestedAuditCommit,
    "REQUESTED_AUDIT_COMMIT_MISMATCH", "Requested audit commit does not match the source baseline");
  add(observed.workingHead === baseline.auditSnapshot.workingHead,
    "WORKING_HEAD_MISMATCH", "Observed working HEAD does not match the audited working HEAD");
  add(observed.workingTreeClean === baseline.auditSnapshot.cleanTree,
    "WORKING_TREE_STATE_MISMATCH", "Observed working-tree state does not match the audit snapshot");
  add(baseline.construction.baseCommit === baseline.requestedAuditCommit
      && observed.constructionBaseCommit === baseline.construction.baseCommit,
    "CONSTRUCTION_BASE_MISMATCH", "Construction base is not the requested audit commit");
  add(observed.constructionBranch === baseline.construction.branch,
    "CONSTRUCTION_BRANCH_MISMATCH", "Observed construction branch does not match the source baseline");
  add(baseline.construction.cleanTree === true && observed.constructionEstablishedFromCleanTree === true,
    "CONSTRUCTION_SOURCE_TREE_NOT_CLEAN", "Construction worktree was not established from a clean source tree");

  add(observed.packagedSourceCommit === baseline.package.sourceCommit,
    "PACKAGED_SOURCE_COMMIT_MISMATCH", "Packaged source commit does not match the source baseline");
  add(observed.packagedBuildId === baseline.package.buildId,
    "PACKAGED_BUILD_ID_MISMATCH", "Packaged build ID does not match the source baseline");
  add(observed.packageManifestSha256 === baseline.package.manifestSha256,
    "PACKAGE_MANIFEST_DIGEST_MISMATCH", "Package manifest bytes do not match the source baseline");
  add(observed.installerSha256 === baseline.package.installerSha256,
    "INSTALLER_DIGEST_MISMATCH", "Installer bytes do not match the source baseline");
  add(baseline.package.sourceTreeClean === true && observed.packageSourceTreeClean === true,
    "PACKAGE_SOURCE_TREE_NOT_CLEAN", "Package provenance does not prove a clean source tree");

  add(observed.installedSourceCommit === baseline.installed.sourceCommit,
    "INSTALLED_SOURCE_COMMIT_MISMATCH", "Installed source commit does not match the source baseline");
  add(observed.installedBuildId === baseline.installed.buildId,
    "INSTALLED_BUILD_ID_MISMATCH", "Installed build ID does not match the source baseline");
  add(observed.installedManifestSha256 === baseline.installed.manifestSha256,
    "INSTALLED_MANIFEST_DIGEST_MISMATCH", "Installed manifest bytes do not match the source baseline");
  add(observed.installedLauncherSha256 === baseline.installed.launcherSha256,
    "INSTALLED_LAUNCHER_DIGEST_MISMATCH", "Installed launcher bytes do not match the source baseline");

  add(observed.codexVersion === baseline.codex.version,
    "CODEX_VERSION_MISMATCH", "Codex version does not match the source baseline");
  add(observed.codexBinarySha256 === baseline.codex.binarySha256,
    "CODEX_BINARY_DIGEST_MISMATCH", "Codex executable bytes do not match the source baseline");
  add(observed.protocolCommand === baseline.protocol.command
      && observed.protocolExperimental === baseline.protocol.experimental
      && JSON.stringify(observed.protocolArguments) === JSON.stringify(baseline.protocol.arguments),
    "PROTOCOL_SCHEMA_GENERATION_OPTIONS_MISMATCH",
    "Protocol schema generation command or options do not match the source baseline");

  const expectedRaw = Object.fromEntries(Object.entries(baseline.protocol.schemaArtifacts)
    .filter(([, artifact]) => artifact.rawAuthority === "REQUIRED")
    .map(([name, artifact]) => [name, artifact.rawSha256]));
  const observedRequiredRaw = Object.fromEntries(Object.keys(expectedRaw)
    .map(name => [name, observed.protocolSchemaRawSha256[name] ?? ""]));
  const expectedCanonical = Object.fromEntries(Object.entries(baseline.protocol.schemaArtifacts)
    .map(([name, artifact]) => [name, artifact.canonicalSha256]));
  const observedRawDigestsValid = Object.values(observed.protocolSchemaRawSha256)
    .every(value => /^[0-9a-f]{64}$/i.test(value));
  add(observedRawDigestsValid && sameRecord(expectedRaw, observedRequiredRaw),
    "PROTOCOL_SCHEMA_BYTES_MISMATCH",
    "Protocol raw bytes do not match the required byte-stable baseline or an observation digest is invalid");
  add(sameRecord(expectedCanonical, observed.protocolSchemaCanonicalSha256),
    "PROTOCOL_SCHEMA_FINGERPRINT_MISMATCH", "Regenerated protocol schema fingerprint is not reproducible");

  return { ok: issues.length === 0, issues };
}

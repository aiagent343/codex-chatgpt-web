import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  canonicalJsonSha256,
  validateSourceBaseline,
  type ObservedSourceIdentity,
  type SourceBaselineContract,
} from "../src/provenance/source-baseline";

const sha = (value: string): string => value.repeat(64);

const baseline: SourceBaselineContract = {
  schemaVersion: 1,
  repository: {
    githubRepository: "aiagent343/codex-chatgpt-web",
    targetBranch: "feature/web-workbench-system-chrome",
    requiredVisibility: "PRIVATE",
  },
  requestedAuditCommit: "1".repeat(40),
  auditSnapshot: {
    workingHead: "2".repeat(40),
    cleanTree: true,
    trackedChanges: 0,
    untrackedChanges: 0,
  },
  construction: {
    baseCommit: "1".repeat(40),
    branch: "work/zhiluopan-tp00-3051fbe",
    cleanTree: true,
  },
  package: {
    sourceCommit: "2".repeat(40),
    buildId: sha("3"),
    manifestSha256: sha("4"),
    installerSha256: sha("5"),
    sourceTreeClean: true,
  },
  installed: {
    sourceCommit: "6".repeat(40),
    buildId: sha("7"),
    manifestSha256: sha("8"),
    launcherSha256: sha("9"),
  },
  codex: {
    version: "0.146.1",
    binarySha256: sha("A"),
  },
  protocol: {
    command: "codex app-server generate-json-schema",
    arguments: ["--out", "<isolated-output>"],
    experimental: false,
    canonicalization: "RECURSIVE_SORTED_KEYS_JSON_UTF8_V1",
    schemaArtifacts: {
      "codex_app_server_protocol.schemas.json": {
        path: "docs/protocol/codex-0.146.1/non-experimental/codex_app_server_protocol.schemas.json",
        bytes: 1,
        rawSha256: sha("B"),
        rawAuthority: "REQUIRED",
        canonicalSha256: sha("D"),
      },
      "codex_app_server_protocol.v2.schemas.json": {
        path: "docs/protocol/codex-0.146.1/non-experimental/codex_app_server_protocol.v2.schemas.json",
        bytes: 1,
        rawSha256: sha("C"),
        rawAuthority: "OBSERVED_ONLY",
        canonicalSha256: sha("E"),
      },
    },
  },
};

const observed: ObservedSourceIdentity = {
  githubRepository: baseline.repository.githubRepository,
  targetBranch: baseline.repository.targetBranch,
  requiredVisibility: baseline.repository.requiredVisibility,
  requestedAuditCommit: baseline.requestedAuditCommit,
  workingHead: baseline.auditSnapshot.workingHead,
  workingTreeClean: true,
  constructionBaseCommit: baseline.construction.baseCommit,
  constructionBranch: baseline.construction.branch,
  constructionEstablishedFromCleanTree: true,
  packagedSourceCommit: baseline.package.sourceCommit,
  packagedBuildId: baseline.package.buildId,
  packageManifestSha256: baseline.package.manifestSha256,
  installerSha256: baseline.package.installerSha256,
  packageSourceTreeClean: true,
  installedSourceCommit: baseline.installed.sourceCommit,
  installedBuildId: baseline.installed.buildId,
  installedManifestSha256: baseline.installed.manifestSha256,
  installedLauncherSha256: baseline.installed.launcherSha256,
  codexVersion: baseline.codex.version,
  codexBinarySha256: baseline.codex.binarySha256,
  protocolCommand: baseline.protocol.command,
  protocolArguments: baseline.protocol.arguments,
  protocolExperimental: baseline.protocol.experimental,
  protocolSchemaRawSha256: Object.fromEntries(Object.entries(baseline.protocol.schemaArtifacts)
    .map(([name, artifact]) => [name, artifact.rawSha256])),
  protocolSchemaCanonicalSha256: Object.fromEntries(Object.entries(baseline.protocol.schemaArtifacts)
    .map(([name, artifact]) => [name, artifact.canonicalSha256])),
};

function issueCodes(candidate: ObservedSourceIdentity): string[] {
  return validateSourceBaseline(baseline, candidate).issues.map(issue => issue.code);
}

describe("TP-00 source baseline provenance contract", () => {
  test("ships a machine-readable baseline with every required identity layer", () => {
    const path = resolve(import.meta.dir, "..", "docs", "SOURCE_BASELINE.json");
    const parsed = JSON.parse(readFileSync(path, "utf8")) as SourceBaselineContract;

    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.repository.githubRepository).toBe("aiagent343/codex-chatgpt-web");
    expect(parsed.repository.targetBranch).toBe("feature/web-workbench-system-chrome");
    expect(parsed.requestedAuditCommit).toBe("3051fbe20ecba2ca8a259c37d770aaf3c2fe5146");
    expect(parsed.construction.baseCommit).toBe(parsed.requestedAuditCommit);
    expect(parsed.codex.binarySha256).toMatch(/^[A-F0-9]{64}$/);
    expect(parsed.protocol.arguments.length).toBeGreaterThan(0);
    expect(parsed.protocol.canonicalization).toBe("RECURSIVE_SORTED_KEYS_JSON_UTF8_V1");
    expect(Object.values(parsed.protocol.schemaArtifacts)).toHaveLength(2);
    for (const artifact of Object.values(parsed.protocol.schemaArtifacts)) {
      const bytes = readFileSync(resolve(import.meta.dir, "..", artifact.path));
      expect(bytes.byteLength).toBe(artifact.bytes);
      expect(createHash("sha256").update(bytes).digest("hex").toUpperCase()).toBe(artifact.rawSha256);
      expect(["REQUIRED", "OBSERVED_ONLY"]).toContain(artifact.rawAuthority);
      expect(canonicalJsonSha256(bytes.toString("utf8"))).toBe(artifact.canonicalSha256);
    }
  });

  test("ships the human-readable drift report without collapsing identity layers", () => {
    const report = readFileSync(resolve(import.meta.dir, "..", "BASELINE_DRIFT_REPORT.md"), "utf8");
    expect(report).toContain("requestedAuditCommit");
    expect(report).toContain("workingHead");
    expect(report).toContain("packagedSourceCommit");
    expect(report).toContain("installedSourceCommit");
    expect(report).toContain("protocol/schema fingerprint");
    expect(report).toContain("**PENDING**");
  });

  test("accepts only an observation that exactly matches every bound identity", () => {
    expect(validateSourceBaseline(baseline, observed)).toEqual({ ok: true, issues: [] });
  });

  test("marks the currently recorded package provenance untrusted because its source tree was dirty", () => {
    const path = resolve(import.meta.dir, "..", "docs", "SOURCE_BASELINE.json");
    const actual = JSON.parse(readFileSync(path, "utf8")) as SourceBaselineContract;
    const actualObservation: ObservedSourceIdentity = {
      githubRepository: actual.repository.githubRepository,
      targetBranch: actual.repository.targetBranch,
      requiredVisibility: actual.repository.requiredVisibility,
      requestedAuditCommit: actual.requestedAuditCommit,
      workingHead: actual.auditSnapshot.workingHead,
      workingTreeClean: actual.auditSnapshot.cleanTree,
      constructionBaseCommit: actual.construction.baseCommit,
      constructionBranch: actual.construction.branch,
      constructionEstablishedFromCleanTree: actual.construction.cleanTree,
      packagedSourceCommit: actual.package.sourceCommit,
      packagedBuildId: actual.package.buildId,
      packageManifestSha256: actual.package.manifestSha256,
      installerSha256: actual.package.installerSha256,
      packageSourceTreeClean: actual.package.sourceTreeClean,
      installedSourceCommit: actual.installed.sourceCommit,
      installedBuildId: actual.installed.buildId,
      installedManifestSha256: actual.installed.manifestSha256,
      installedLauncherSha256: actual.installed.launcherSha256,
      codexVersion: actual.codex.version,
      codexBinarySha256: actual.codex.binarySha256,
      protocolCommand: actual.protocol.command,
      protocolArguments: actual.protocol.arguments,
      protocolExperimental: actual.protocol.experimental,
      protocolSchemaRawSha256: Object.fromEntries(Object.entries(actual.protocol.schemaArtifacts)
        .map(([name, artifact]) => [name, artifact.rawSha256])),
      protocolSchemaCanonicalSha256: Object.fromEntries(Object.entries(actual.protocol.schemaArtifacts)
        .map(([name, artifact]) => [name, artifact.canonicalSha256])),
    };

    const result = validateSourceBaseline(actual, actualObservation);
    expect(result.ok).toBe(false);
    expect(result.issues.map(issue => issue.code)).toEqual(["PACKAGE_SOURCE_TREE_NOT_CLEAN"]);
  });

  test.each([
    ["requested audit commit", "REQUESTED_AUDIT_COMMIT_MISMATCH", { requestedAuditCommit: "D".repeat(40) }],
    ["working head", "WORKING_HEAD_MISMATCH", { workingHead: "D".repeat(40) }],
    ["packaged source commit", "PACKAGED_SOURCE_COMMIT_MISMATCH", { packagedSourceCommit: "D".repeat(40) }],
    ["installed source commit", "INSTALLED_SOURCE_COMMIT_MISMATCH", { installedSourceCommit: "D".repeat(40) }],
  ])("fails closed for a mismatched %s", (_label, expectedCode, override) => {
    expect(issueCodes({ ...observed, ...override })).toContain(expectedCode);
  });

  test("rejects package provenance produced from a dirty source tree", () => {
    expect(issueCodes({ ...observed, packageSourceTreeClean: false }))
      .toContain("PACKAGE_SOURCE_TREE_NOT_CLEAN");
  });

  test("binds the isolated construction base, branch, and clean establishment", () => {
    expect(issueCodes({ ...observed, constructionBaseCommit: "D".repeat(40) }))
      .toContain("CONSTRUCTION_BASE_MISMATCH");
    expect(issueCodes({ ...observed, constructionBranch: "work/wrong-branch" }))
      .toContain("CONSTRUCTION_BRANCH_MISMATCH");
    expect(issueCodes({ ...observed, constructionEstablishedFromCleanTree: false }))
      .toContain("CONSTRUCTION_SOURCE_TREE_NOT_CLEAN");
  });

  test("binds the exact Codex binary and schema generation options", () => {
    expect(issueCodes({ ...observed, codexBinarySha256: sha("D") }))
      .toContain("CODEX_BINARY_DIGEST_MISMATCH");
    expect(issueCodes({ ...observed, protocolArguments: ["--out", "<isolated-output>", "--experimental"] }))
      .toContain("PROTOCOL_SCHEMA_GENERATION_OPTIONS_MISMATCH");
  });

  test("rejects an unreproducible aggregate protocol fingerprint", () => {
    expect(issueCodes({
      ...observed,
      protocolSchemaCanonicalSha256: {
        ...observed.protocolSchemaCanonicalSha256,
        "codex_app_server_protocol.v2.schemas.json": sha("D"),
      },
    })).toContain("PROTOCOL_SCHEMA_FINGERPRINT_MISMATCH");
  });

  test("canonical schema fingerprints ignore object-key emission order without weakening raw-byte binding", () => {
    const first = '{"alpha":{"one":1,"two":2},"beta":true}';
    const reordered = '{"beta":true,"alpha":{"two":2,"one":1}}';

    expect(createHash("sha256").update(first).digest("hex"))
      .not.toBe(createHash("sha256").update(reordered).digest("hex"));
    expect(canonicalJsonSha256(first)).toBe(canonicalJsonSha256(reordered));
  });

  test("treats v2 raw bytes as a bounded observation while keeping canonical semantics authoritative", () => {
    const changedV2Raw = {
      ...observed.protocolSchemaRawSha256,
      "codex_app_server_protocol.v2.schemas.json": sha("F"),
    };
    expect(validateSourceBaseline(baseline, { ...observed, protocolSchemaRawSha256: changedV2Raw }))
      .toEqual({ ok: true, issues: [] });
    expect(issueCodes({
      ...observed,
      protocolSchemaRawSha256: {
        ...observed.protocolSchemaRawSha256,
        "codex_app_server_protocol.schemas.json": sha("F"),
      },
    })).toContain("PROTOCOL_SCHEMA_BYTES_MISMATCH");
  });
});

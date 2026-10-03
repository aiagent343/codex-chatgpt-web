const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  activateStagedPayload,
  materializeStagedPayload,
} = require("../electron/windows-install-materialization.cjs");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zhiluopan-materialization-"));
  const payload = path.join(root, "payload");
  const installerOutput = path.join(root, "installer-output");
  const staged = path.join(root, "candidate-stage-r1");
  const displaced = path.join(root, "nsis-output-evidence-r1");
  for (const target of [payload, installerOutput]) fs.mkdirSync(path.join(target, "resources"), { recursive: true });
  for (const [name, bytes] of [
    ["Codex Web GPT.exe", "candidate-executable"],
    ["d3dcompiler_47.dll", "candidate-d3d"],
    [path.join("resources", "app.asar"), "candidate-runtime"],
  ]) fs.writeFileSync(path.join(payload, name), bytes);
  // Model the proved NSIS failure: it settles with every other file and an uninstaller,
  // but silently omits the executable and D3D compiler.
  fs.writeFileSync(path.join(installerOutput, "resources", "app.asar"), "candidate-runtime");
  fs.writeFileSync(path.join(installerOutput, "Uninstall Codex Web GPT.exe"), "nsis-uninstaller");
  return { root, payload, installerOutput, staged, displaced };
}

const options = value => ({
  payloadRoot: value.payload,
  installerOutputRoot: value.installerOutput,
  stagedRoot: value.staged,
  requiredRelativePaths: ["Codex Web GPT.exe", "d3dcompiler_47.dll"],
  allowedInstalledExtras: ["Uninstall Codex Web GPT.exe"],
  expectedInstalledExtraSha256: {
    "Uninstall Codex Web GPT.exe": crypto.createHash("sha256").update("nsis-uninstaller").digest("hex").toUpperCase(),
  },
});

test("staged materialization reconstructs exact candidate bytes instead of trusting NSIS exit zero", () => {
  const value = fixture();
  try {
    const report = materializeStagedPayload(options(value));
    assert.equal(report.ok, true);
    assert.equal(report.copiedPayloadFiles, 3);
    assert.equal(report.verification.allowedExtraFiles, 1);
    assert.equal(fs.readFileSync(path.join(value.staged, "Codex Web GPT.exe"), "utf8"), "candidate-executable");
    assert.equal(fs.readFileSync(path.join(value.staged, "d3dcompiler_47.dll"), "utf8"), "candidate-d3d");
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("a materialization stage identity is single-use", () => {
  const value = fixture();
  try {
    materializeStagedPayload(options(value));
    assert.throws(() => materializeStagedPayload(options(value)), error => {
      assert.equal(error.code, "materialization_stage_exists");
      return true;
    });
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("activation preserves raw NSIS output as evidence and atomically selects the exact stage", () => {
  const value = fixture();
  try {
    materializeStagedPayload(options(value));
    const report = activateStagedPayload({
      payloadRoot: value.payload,
      stagedRoot: value.staged,
      installedRoot: value.installerOutput,
      displacedRoot: value.displaced,
      requiredRelativePaths: ["Codex Web GPT.exe", "d3dcompiler_47.dll"],
      allowedInstalledExtras: ["Uninstall Codex Web GPT.exe"],
      expectedInstalledExtraSha256: options(value).expectedInstalledExtraSha256,
    });
    assert.equal(report.ok, true);
    assert.equal(fs.existsSync(path.join(value.installerOutput, "Codex Web GPT.exe")), true);
    assert.equal(fs.existsSync(path.join(value.displaced, "Codex Web GPT.exe")), false);
    assert.equal(fs.existsSync(path.join(value.displaced, "Uninstall Codex Web GPT.exe")), true);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("activation refuses to overwrite an existing evidence directory", () => {
  const value = fixture();
  try {
    materializeStagedPayload(options(value));
    fs.mkdirSync(value.displaced);
    assert.throws(() => activateStagedPayload({
      payloadRoot: value.payload,
      stagedRoot: value.staged,
      installedRoot: value.installerOutput,
      displacedRoot: value.displaced,
      requiredRelativePaths: ["Codex Web GPT.exe", "d3dcompiler_47.dll"],
      allowedInstalledExtras: ["Uninstall Codex Web GPT.exe"],
      expectedInstalledExtraSha256: options(value).expectedInstalledExtraSha256,
    }), error => {
      assert.equal(error.code, "materialization_displaced_exists");
      return true;
    });
    assert.equal(fs.existsSync(path.join(value.installerOutput, "resources", "app.asar")), true);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("materialization rejects traversal in allowed installer extras", () => {
  const value = fixture();
  try {
    assert.throws(() => materializeStagedPayload({
      ...options(value),
      allowedInstalledExtras: ["../outside.exe"],
    }), error => {
      assert.equal(error.code, "invalid_materialization_contract");
      return true;
    });
    assert.equal(fs.existsSync(path.join(value.root, "outside.exe")), false);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

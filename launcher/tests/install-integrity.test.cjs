const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { verifyInstalledPayload } = require("../electron/install-integrity.cjs");

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-install-integrity-"));
  const payload = path.join(root, "payload");
  const installed = path.join(root, "installed");
  for (const target of [payload, installed]) {
    fs.mkdirSync(path.join(target, "resources"), { recursive: true });
    fs.writeFileSync(path.join(target, "Codex Web GPT.exe"), "electron");
    fs.writeFileSync(path.join(target, "d3dcompiler_47.dll"), "d3d");
    fs.writeFileSync(path.join(target, "resources", "app.asar"), "candidate");
  }
  fs.writeFileSync(path.join(installed, "Uninstall Codex Web GPT.exe"), "uninstaller");
  return { root, payload, installed };
}

const options = value => ({
  payloadRoot: value.payload,
  installedRoot: value.installed,
  requiredRelativePaths: ["Codex Web GPT.exe", "d3dcompiler_47.dll"],
  allowedInstalledExtras: ["Uninstall Codex Web GPT.exe"],
  expectedInstalledExtraSha256: {
    "Uninstall Codex Web GPT.exe": crypto.createHash("sha256").update("uninstaller").digest("hex").toUpperCase(),
  },
});

test("formal install verifier accepts an exact payload plus the NSIS uninstaller", () => {
  const value = fixture();
  try {
    const report = verifyInstalledPayload(options(value));
    assert.deepEqual({ ...report, payloadEvidenceSha256: "<sha256>" }, {
      ok: true,
      payloadFiles: 3,
      installedFiles: 4,
      allowedExtraFiles: 1,
      payloadEvidenceSha256: "<sha256>",
    });
    assert.match(report.payloadEvidenceSha256, /^[0-9A-F]{64}$/);
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("formal install verifier fails closed for a missing mapped executable or DLL", () => {
  for (const missing of ["Codex Web GPT.exe", "d3dcompiler_47.dll"]) {
    const value = fixture();
    try {
      fs.rmSync(path.join(value.installed, missing));
      assert.throws(() => verifyInstalledPayload(options(value)), error => {
        assert.equal(error.code, "installed_payload_mismatch");
        assert.deepEqual(error.details.missing, [missing]);
        return true;
      });
    } finally {
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  }
});

test("formal install verifier rejects byte drift and unknown leftovers", () => {
  const value = fixture();
  try {
    fs.writeFileSync(path.join(value.installed, "resources", "app.asar"), "drift");
    fs.writeFileSync(path.join(value.installed, "stale.exe"), "stale");
    assert.throws(() => verifyInstalledPayload(options(value)), error => {
      assert.equal(error.code, "installed_payload_mismatch");
      assert.equal(error.details.mismatched[0].relativePath, "resources/app.asar");
      assert.deepEqual(error.details.unexpected, ["stale.exe"]);
      return true;
    });
  } finally {
    fs.rmSync(value.root, { recursive: true, force: true });
  }
});

test("formal install verifier rejects a missing or changed installer extra", () => {
  for (const mode of ["missing", "changed"]) {
    const value = fixture();
    try {
      const uninstaller = path.join(value.installed, "Uninstall Codex Web GPT.exe");
      if (mode === "missing") fs.rmSync(uninstaller);
      else fs.writeFileSync(uninstaller, "tampered-uninstaller");
      assert.throws(() => verifyInstalledPayload(options(value)), error => {
        assert.equal(error.code, "installed_payload_mismatch");
        assert.equal(error.details.missingExpectedExtras.length + error.details.mismatchedExpectedExtras.length, 1);
        return true;
      });
    } finally {
      fs.rmSync(value.root, { recursive: true, force: true });
    }
  }
});

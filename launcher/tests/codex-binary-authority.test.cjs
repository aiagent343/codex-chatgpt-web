const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const {
  managedCodexExecutablePath,
  verifyPinnedCodexExecutable,
} = require("../electron/codex-binary-authority.cjs");

test("managed Codex path is derived only from the product authority home", () => {
  assert.equal(
    managedCodexExecutablePath("C:\\Users\\Example\\.codex-chatgpt-web", "win32"),
    "C:\\Users\\Example\\.codex-chatgpt-web\\codex-cli\\.sandbox-bin\\codex.exe",
  );
});

test("managed Codex verifier binds regular-file bytes, version, and digest", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-binary-authority-"));
  const executable = path.join(root, process.platform === "win32" ? "codex.exe" : "codex");
  fs.writeFileSync(executable, "fixed-codex");
  const digest = createHash("sha256").update("fixed-codex").digest("hex").toUpperCase();
  const verified = verifyPinnedCodexExecutable(executable, {
    expectedSha256: digest,
    spawnSyncProcess(file, args, options) {
      assert.equal(file, fs.realpathSync(executable));
      assert.deepEqual(args, ["--version"]);
      assert.equal(options.shell, false);
      return { status: 0, stdout: "codex-cli 0.146.1\n", stderr: "" };
    },
  });
  assert.deepEqual(verified, { executable: fs.realpathSync(executable), version: "0.146.1", sha256: digest });
  assert.throws(() => verifyPinnedCodexExecutable(executable, {
    expectedSha256: "0".repeat(64), spawnSyncProcess() { throw new Error("must not execute"); },
  }), /digest mismatch/);
});

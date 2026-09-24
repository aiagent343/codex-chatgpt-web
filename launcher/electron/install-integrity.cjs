const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const descriptor = fs.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex").toUpperCase();
}

function buildFileIndex(root) {
  const resolvedRoot = path.resolve(root);
  if (!fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Install integrity root is not a directory: ${resolvedRoot}`);
  }
  const records = [];
  const visit = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Install integrity does not accept symlinks: ${fullPath}`);
      }
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!entry.isFile()) throw new Error(`Unsupported install entry: ${fullPath}`);
      const relativePath = path.relative(resolvedRoot, fullPath).split(path.sep).join("/");
      records.push(Object.freeze({
        relativePath,
        key: relativePath.toLocaleLowerCase("en-US"),
        bytes: fs.statSync(fullPath).size,
        sha256: sha256File(fullPath),
      }));
    }
  };
  visit(resolvedRoot);
  records.sort((left, right) => left.key.localeCompare(right.key, "en-US"));
  const duplicate = records.find((record, index) => index > 0 && record.key === records[index - 1].key);
  if (duplicate) throw new Error(`Case-insensitive install path collision: ${duplicate.relativePath}`);
  return Object.freeze(records);
}

function verifyInstalledPayload({
  payloadRoot,
  installedRoot,
  requiredRelativePaths = [],
  allowedInstalledExtras = [],
  expectedInstalledExtraSha256 = {},
}) {
  const payload = buildFileIndex(payloadRoot);
  const installed = buildFileIndex(installedRoot);
  const payloadByKey = new Map(payload.map(record => [record.key, record]));
  const installedByKey = new Map(installed.map(record => [record.key, record]));
  const required = requiredRelativePaths.map(value => value.split("\\").join("/"));
  const allowedExtras = new Set(allowedInstalledExtras.map(value => value.split("\\").join("/")
    .toLocaleLowerCase("en-US")));
  const expectedExtras = new Map(Object.entries(expectedInstalledExtraSha256).map(([relativePath, sha256]) => [
    relativePath.split("\\").join("/").toLocaleLowerCase("en-US"),
    String(sha256).toUpperCase(),
  ]));

  const missingRequired = required.filter(relativePath => !payloadByKey.has(relativePath.toLocaleLowerCase("en-US")));
  if (missingRequired.length > 0) {
    throw new Error(`Packaged payload is missing required files: ${missingRequired.join(", ")}`);
  }

  const missing = payload.filter(record => !installedByKey.has(record.key)).map(record => record.relativePath);
  const mismatched = payload.flatMap(record => {
    const current = installedByKey.get(record.key);
    return current && (current.bytes !== record.bytes || current.sha256 !== record.sha256)
      ? [{ relativePath: record.relativePath, payload: record, installed: current }]
      : [];
  });
  const unexpected = installed.filter(record => !payloadByKey.has(record.key) && !allowedExtras.has(record.key))
    .map(record => record.relativePath);
  const missingExpectedExtras = [...expectedExtras.keys()].filter(key => !installedByKey.has(key));
  const mismatchedExpectedExtras = [...expectedExtras.entries()].flatMap(([key, expectedSha256]) => {
    const current = installedByKey.get(key);
    return current && current.sha256 !== expectedSha256
      ? [{ relativePath: current.relativePath, expectedSha256, installed: current }]
      : [];
  });
  if (missing.length > 0 || mismatched.length > 0 || unexpected.length > 0
    || missingExpectedExtras.length > 0 || mismatchedExpectedExtras.length > 0) {
    const error = new Error(
      `Installed payload mismatch: missing=${missing.length}, mismatched=${mismatched.length}, unexpected=${unexpected.length}, missingExtras=${missingExpectedExtras.length}, mismatchedExtras=${mismatchedExpectedExtras.length}`,
    );
    error.code = "installed_payload_mismatch";
    error.details = Object.freeze({
      missing,
      mismatched,
      unexpected,
      missingExpectedExtras,
      mismatchedExpectedExtras,
    });
    throw error;
  }

  const canonicalEvidence = JSON.stringify(payload.map(({ relativePath, bytes, sha256 }) => ({
    relativePath,
    bytes,
    sha256,
  })));
  return Object.freeze({
    ok: true,
    payloadFiles: payload.length,
    installedFiles: installed.length,
    allowedExtraFiles: installed.length - payload.length,
    payloadEvidenceSha256: crypto.createHash("sha256").update(canonicalEvidence).digest("hex").toUpperCase(),
  });
}

module.exports = { buildFileIndex, verifyInstalledPayload };

const path = require("node:path");
const { verifyInstalledPayload } = require("../electron/install-integrity.cjs");

function values(name) {
  const result = [];
  for (let index = 2; index < process.argv.length; index += 1) {
    if (process.argv[index] === name) result.push(process.argv[++index]);
  }
  return result;
}

function requiredValue(name) {
  const matches = values(name);
  if (matches.length !== 1 || !matches[0]) throw new Error(`Expected exactly one ${name}`);
  return path.resolve(matches[0]);
}

try {
  const report = verifyInstalledPayload({
    payloadRoot: requiredValue("--payload"),
    installedRoot: requiredValue("--installed"),
    requiredRelativePaths: values("--required"),
    allowedInstalledExtras: values("--allow-extra"),
  });
  process.stdout.write(`${JSON.stringify(report)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify({
    ok: false,
    code: error && error.code ? error.code : "install_integrity_failed",
    message: error instanceof Error ? error.message : String(error),
    details: error && error.details ? error.details : null,
  })}\n`);
  process.exitCode = 1;
}

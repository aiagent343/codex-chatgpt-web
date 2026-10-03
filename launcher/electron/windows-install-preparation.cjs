const fs = require("node:fs");
const path = require("node:path");
const { WindowsInstallControllerError } = require("./windows-install-controller.cjs");

const RESERVATION_FILE = "activation-reservation.json";

function fail(code, message, details = null) {
  throw new WindowsInstallControllerError(code, message, details);
}

function requiredString(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    fail("invalid_activation_preparation_contract", `${label} is required`);
  }
  return value.trim();
}

function canonicalPath(value, label) {
  return path.resolve(requiredString(value, label));
}

function assertOrdinaryDirectory(directory, missingCode, invalidCode, io) {
  let stat;
  try {
    stat = io.lstatSync(directory);
  } catch (error) {
    if (error?.code === "ENOENT") fail(missingCode, `${directory} does not exist`);
    fail(invalidCode, `${directory} cannot be inspected`);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    fail(invalidCode, `${directory} must be an ordinary directory`);
  }
}

function activationPaths(rawInput) {
  const activationRoot = canonicalPath(rawInput?.activationRoot, "activationRoot");
  const stagedRoot = canonicalPath(rawInput?.stagedRoot, "stagedRoot");
  const displacedRoot = canonicalPath(rawInput?.displacedRoot, "displacedRoot");
  const operationIdentity = requiredString(rawInput?.operationIdentity, "operationIdentity");
  const activationParent = path.dirname(stagedRoot);
  if (path.dirname(displacedRoot) !== activationParent
    || path.dirname(activationParent) !== activationRoot
    || stagedRoot === displacedRoot) {
    fail("invalid_activation_preparation_contract",
      "stagedRoot and displacedRoot must be distinct direct children of one reserved activation parent");
  }
  return Object.freeze({
    activationRoot,
    activationParent,
    stagedRoot,
    displacedRoot,
    operationIdentity,
    reservationPath: path.join(activationParent, RESERVATION_FILE),
  });
}

function expectedReservation(paths) {
  return Object.freeze({
    version: 1,
    status: "PREPARED",
    operationIdentity: paths.operationIdentity,
    activationRoot: paths.activationRoot,
    activationParent: paths.activationParent,
    stagedRoot: paths.stagedRoot,
    displacedRoot: paths.displacedRoot,
    installerDispatchCount: 0,
  });
}

function parseReservation(reservationPath, io) {
  let raw;
  try {
    raw = io.readFileSync(reservationPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      fail("prepared_activation_reservation_missing", "Prepared activation reservation is missing");
    }
    fail("prepared_activation_reservation_invalid", "Prepared activation reservation cannot be read");
  }
  try {
    return JSON.parse(raw);
  } catch {
    fail("prepared_activation_reservation_invalid", "Prepared activation reservation is not valid JSON");
  }
}

function verifyPreparedActivationReservation(rawInput, io = fs) {
  const paths = activationPaths(rawInput);
  assertOrdinaryDirectory(paths.activationRoot, "prepared_activation_root_missing",
    "prepared_activation_root_invalid", io);
  assertOrdinaryDirectory(paths.activationParent, "prepared_activation_parent_missing",
    "prepared_activation_parent_invalid", io);
  const actual = parseReservation(paths.reservationPath, io);
  const expected = expectedReservation(paths);
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    fail("prepared_activation_reservation_mismatch",
      "Prepared activation reservation does not match the authorized operation");
  }
  if (io.existsSync(paths.stagedRoot) || io.existsSync(paths.displacedRoot)) {
    fail("prepared_activation_child_consumed",
      "Prepared activation children must remain absent before the installer dispatch");
  }
  return Object.freeze({ prepared: true, ...paths, reservation: expected });
}

function prepareActivationReservation(rawInput, io = fs) {
  const paths = activationPaths(rawInput);
  assertOrdinaryDirectory(paths.activationRoot, "prepared_activation_root_missing",
    "prepared_activation_root_invalid", io);
  if (io.existsSync(paths.activationParent)) {
    fail("prepared_activation_identity_claimed", "Activation parent is already present and cannot be reused");
  }
  try {
    io.mkdirSync(paths.activationParent, { recursive: false });
  } catch {
    fail("prepared_activation_parent_create_failed", "Activation parent could not be created");
  }
  const reservation = expectedReservation(paths);
  try {
    io.writeFileSync(paths.reservationPath, `${JSON.stringify(reservation)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
  } catch {
    fail("prepared_activation_reservation_create_failed", "Activation reservation could not be created");
  }
  return verifyPreparedActivationReservation(paths, io);
}

module.exports = {
  RESERVATION_FILE,
  prepareActivationReservation,
  verifyPreparedActivationReservation,
};

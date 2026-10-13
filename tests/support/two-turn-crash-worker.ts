import { WorkbenchDatabase } from "../../src/workbench/database";
import {
  TwoTurnCrashMatrixDriver,
  type PersistCrashPointInput,
} from "./two-turn-crash-driver";

const [databasePath, serializedInput] = Bun.argv.slice(2);
if (!databasePath || !serializedInput) throw new Error("Crash fixture worker requires database path and input");

const input = JSON.parse(serializedInput) as PersistCrashPointInput;
const database = new WorkbenchDatabase(databasePath);
new TwoTurnCrashMatrixDriver(database.sqlite).persistCrashPoint(input);

// Deliberately skip graceful database.close(): the parent process must prove that committed
// SQLite/WAL state survives a process boundary before any recovery action is accepted.
process.exit(0);

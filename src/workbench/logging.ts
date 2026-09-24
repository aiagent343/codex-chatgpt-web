import { appendFileSync } from "node:fs";
import { ensureParentDirectory } from "./paths";

const SECRET_PATTERN = /(authorization|cookie|token|secret|api[_-]?key|session[_-]?key)\s*[:=]\s*([^\s,;]+)/gi;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi;

export function redactWorkbenchText(value: unknown, limit = 2_000): string {
  const text = String(value ?? "")
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(SECRET_PATTERN, (_match, name: string) => `${name}=[REDACTED]`);
  return text.length > limit ? `${text.slice(0, limit)}…[truncated]` : text;
}

export class WorkbenchLogger {
  constructor(readonly path: string) {
    ensureParentDirectory(path);
  }

  write(level: "debug" | "info" | "warn" | "error", event: string, fields: Record<string, unknown> = {}): void {
    const safe = Object.fromEntries(Object.entries(fields).map(([key, value]) => [
      key,
      /authorization|cookie|token|secret|api.?key/i.test(key)
        ? "[REDACTED]"
        : typeof value === "string"
          ? redactWorkbenchText(value)
          : value,
    ]));
    appendFileSync(this.path, `${JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...safe })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}

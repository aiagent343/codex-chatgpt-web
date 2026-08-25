import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export type NewConversationCwdSource = "explicit" | "recent" | "product_default" | "home";

export interface NewConversationCwdResolution {
  cwd: string;
  source: NewConversationCwdSource;
  fallbackUsed: boolean;
  invalidCandidate: string | null;
}

export function existingAbsoluteDirectory(pathname: unknown): string | null {
  if (typeof pathname !== "string") return null;
  const trimmed = pathname.trim();
  if (!trimmed || !isAbsolute(trimmed)) return null;
  const resolved = resolve(trimmed);
  try {
    return statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

export function explicitWorkspaceDirectory(prompt: string): string | null {
  const matches = new Set<string>();
  for (const marker of prompt.matchAll(/[A-Za-z]:\\/g)) {
    const start = marker.index;
    if (start === undefined) continue;
    const suffix = prompt.slice(start);
    const boundary = suffix.search(/[\r\n"'<>|?*，。；！？,;）)]/u);
    let candidate = (boundary >= 0 ? suffix.slice(0, boundary) : suffix).trim();
    while (candidate.length >= 3) {
      const existing = existingAbsoluteDirectory(candidate);
      if (existing) {
        matches.add(existing.toLowerCase());
        break;
      }
      const whitespace = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf("\t"));
      if (whitespace < 3) break;
      candidate = candidate.slice(0, whitespace).trimEnd();
    }
  }
  if (matches.size !== 1) return null;
  const identity = [...matches][0]!;
  // Resolve again from the original text so Windows path casing remains user-facing.
  for (const marker of prompt.matchAll(/[A-Za-z]:\\/g)) {
    const start = marker.index;
    if (start === undefined) continue;
    const suffix = prompt.slice(start);
    const boundary = suffix.search(/[\r\n"'<>|?*，。；！？,;）)]/u);
    let candidate = (boundary >= 0 ? suffix.slice(0, boundary) : suffix).trim();
    while (candidate.length >= 3) {
      const existing = existingAbsoluteDirectory(candidate);
      if (existing?.toLowerCase() === identity) return existing;
      const whitespace = Math.max(candidate.lastIndexOf(" "), candidate.lastIndexOf("\t"));
      if (whitespace < 3) break;
      candidate = candidate.slice(0, whitespace).trimEnd();
    }
  }
  return null;
}

export function resolveNewConversationCwd(input: {
  explicitCwd?: string;
  recentCwd?: string | null;
  productDefaultCwd?: string | null;
  homeDirectory: string;
}): NewConversationCwdResolution {
  const candidates: Array<[NewConversationCwdSource, string | null | undefined]> = [
    ["explicit", input.explicitCwd],
    ["recent", input.recentCwd],
    ["product_default", input.productDefaultCwd],
    ["home", input.homeDirectory],
  ];
  const explicitSupplied = typeof input.explicitCwd === "string" && input.explicitCwd.trim().length > 0;
  for (const [source, candidate] of candidates) {
    const cwd = existingAbsoluteDirectory(candidate);
    if (cwd) {
      return {
        cwd,
        source,
        fallbackUsed: explicitSupplied && source !== "explicit",
        invalidCandidate: explicitSupplied && source !== "explicit" ? input.explicitCwd!.trim() : null,
      };
    }
  }
  throw new Error("No existing absolute directory is available for a new conversation");
}

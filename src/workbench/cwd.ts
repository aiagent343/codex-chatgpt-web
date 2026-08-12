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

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

const WORKSPACE_CONTEXT = /(?:工作目录|工作区|项目目录|项目路径|仓库(?:目录|路径)?|代码库(?:目录|路径)?|cwd|workspace|working\s+directory|project\s+(?:directory|path)|repository(?:\s+path)?|repo(?:sitory)?(?:\s+path)?)\s*(?:(?:是|为|在|位于|设为|设置为|使用)|(?:is|at|to|use)|[:：=])?\s*$/iu;

const READ_ONLY_INPUT_CONTEXT = /(?:只读|读取|读入|输入|源目录|源路径|源数据|数据目录|数据文件夹|数据路径|来自|从|参考|导入|read(?:ing)?|input|source|data(?:\s+(?:directory|folder|path))?|from|reference|import)/iu;

function explicitWorkspaceIntentBefore(prompt: string, pathStart: number): boolean {
  const prefix = prompt.slice(0, pathStart);
  const boundary = Math.max(
    prefix.lastIndexOf("\n"), prefix.lastIndexOf("\r"), prefix.lastIndexOf("。"),
    prefix.lastIndexOf("；"), prefix.lastIndexOf("！"), prefix.lastIndexOf("？"),
    prefix.lastIndexOf(";"), prefix.lastIndexOf("!"), prefix.lastIndexOf("?"),
  );
  const clause = prefix.slice(boundary + 1).slice(-240);
  if (READ_ONLY_INPUT_CONTEXT.test(clause)) return false;
  return WORKSPACE_CONTEXT.test(clause);
}

export function explicitWorkspaceDirectory(prompt: string): string | null {
  const matches = new Set<string>();
  for (const marker of prompt.matchAll(/[A-Za-z]:\\/g)) {
    const start = marker.index;
    if (start === undefined) continue;
    if (!explicitWorkspaceIntentBefore(prompt, start)) continue;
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
    if (!explicitWorkspaceIntentBefore(prompt, start)) continue;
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

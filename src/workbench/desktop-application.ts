import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { win32 } from "node:path";
import { applicationPathIdentity, applicationWindowIntent, applicationWindowsConfirmed,
  observeApplicationWindows, type ApplicationWindowObserver } from "./application-window";

export const DESKTOP_APPLICATION_TOOL = "desktop_open_application";
export const DESKTOP_APPLICATION_POLICY_ENV = "CODEX_WEB_GPT_DESKTOP_APPLICATION_POLICY";
export interface DesktopApplicationTarget { path: string; sha256: string; guards: Array<{ path: string; sha256: string }>; }
export interface DesktopApplicationPolicy {
  targets: DesktopApplicationTarget[];
  userEnvironment: { USERPROFILE: string; APPDATA: string; LOCALAPPDATA: string; TEMP: string; TMP: string };
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("desktop_application_invalid_record");
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, expected: string[]): void {
  if (Object.keys(value).sort().join("|") !== [...expected].sort().join("|")) throw Error("desktop_application_unsupported_fields");
}
function absolute(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z]:[\\/]/iu.test(value) || /[\x00-\x1f"<>|]/u.test(value)
    || value.slice(2).includes(":") || value.length > 1024) throw Error("desktop_application_invalid_path");
  return win32.normalize(value);
}
function pin(value: unknown): { path: string; sha256: string } {
  const item = record(value); keys(item, ["path", "sha256"]);
  if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.sha256)) throw Error("desktop_application_invalid_pin");
  return { path: absolute(item.path), sha256: item.sha256 };
}
/** Trusted launcher configuration only. Never read policy from the task or its workspace. */
export function desktopApplicationPolicy(env: NodeJS.ProcessEnv): DesktopApplicationPolicy | null {
  const raw = env[DESKTOP_APPLICATION_POLICY_ENV];
  if (!raw) return null;
  if (raw.length > 16_384) throw Error("desktop_application_policy_too_large");
  const value = record(JSON.parse(raw)); keys(value, ["targets", "userEnvironment"]);
  if (!Array.isArray(value.targets) || value.targets.length < 1 || value.targets.length > 8) throw Error("desktop_application_targets_invalid");
  const targets = value.targets.map(value => {
    const target = record(value); keys(target, ["path", "sha256", "guards"]);
    const pinned = pin({ path: target.path, sha256: target.sha256 });
    if (!/\.exe$/iu.test(pinned.path) || !Array.isArray(target.guards) || target.guards.length > 8) throw Error("desktop_application_target_invalid");
    return { ...pinned, guards: target.guards.map(pin) };
  });
  if (new Set(targets.map(t => applicationPathIdentity(t.path))).size !== targets.length) throw Error("desktop_application_duplicate_target");
  const user = record(value.userEnvironment); keys(user, ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"]);
  return { targets, userEnvironment: Object.fromEntries(Object.entries(user).map(([k,v]) => [k,absolute(v)])) as DesktopApplicationPolicy["userEnvironment"] };
}
export function desktopApplicationArgument(value: unknown): string {
  const input = record(value); keys(input, ["path"]); return absolute(input.path);
}
export function desktopApplicationTarget(policy: DesktopApplicationPolicy | null, goal: string, input: unknown): DesktopApplicationTarget {
  const path = desktopApplicationArgument(input), identity = applicationPathIdentity(path);
  const intent = applicationWindowIntent(goal);
  if (!intent?.paths.some(p => applicationPathIdentity(p) === identity)) throw Error("desktop_application_not_requested_by_user");
  const target = policy?.targets.find(t => applicationPathIdentity(t.path) === identity);
  if (!target) throw Error("desktop_application_not_allowlisted");
  return target;
}
export function desktopApplicationTool(policy: DesktopApplicationPolicy): Record<string, unknown> {
  return { type: "function", name: DESKTOP_APPLICATION_TOOL,
    description: "Open an explicitly requested, approved desktop application on the user's visible Windows desktop. Exact allowlisted EXE only, no arguments, no shell, no account or UI actions. Requires an exact user approval. Do not use shell Start-Process for this GUI task: its private sandbox desktop is not visible. The returned process ID alone does not prove completion; a visible responding window must be independently confirmed. Never retry an unknown launch.",
    inputSchema: { type: "object", properties: { path: { type: "string", enum: policy.targets.map(t => t.path) } }, required: ["path"], additionalProperties: false } };
}
function checkPin(pin: { path: string; sha256: string }): void {
  if (!lstatSync(pin.path).isFile() || lstatSync(pin.path).isSymbolicLink()
    || applicationPathIdentity(realpathSync(pin.path)) !== applicationPathIdentity(pin.path)
    || createHash("sha256").update(readFileSync(pin.path)).digest("hex") !== pin.sha256) throw Error("desktop_application_pin_changed");
}
export interface DesktopApplicationResult {
  success: boolean; launched: boolean | null; windowConfirmed: boolean; path: string;
  processId?: number; reason: string;
}
/** Capability execution, called ONLY after the existing exact Approval enters DISPATCHING.
 * This never runs agent commands, edits sandbox settings, operates UI, or kills a child.
 */
export async function openDesktopApplication(policy: DesktopApplicationPolicy, target: DesktopApplicationTarget,
  signal: AbortSignal, observer: ApplicationWindowObserver = observeApplicationWindows): Promise<DesktopApplicationResult> {
  const result = (reason: string, launched = false, processId?: number, windowConfirmed = false): DesktopApplicationResult =>
    ({ success: windowConfirmed, launched, windowConfirmed, path: target.path, reason, ...(processId ? { processId } : {}) });
  if (process.platform !== "win32") return result("unsupported_platform");
  for (const pin of [target, ...target.guards]) checkPin(pin);
  const before = await observer([target.path]);
  if (before.error || before.samples.length !== 2) return result("prelaunch_observation_unavailable");
  if (applicationWindowsConfirmed([target.path], before)) return result("existing_visible_window", false, undefined, true);
  if (before.samples.some(s => s.processes.length > 0)) return result("existing_process_without_confirmed_window_no_relaunch");
  if (signal.aborted) return result("cancelled_before_launch");
  // Recheck immediately at the one launch boundary, including the approved safety configuration.
  for (const pin of [target, ...target.guards]) checkPin(pin);
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "OS", "SYSTEMDRIVE"]) if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, policy.userEnvironment); // User application profile, not the candidate's private Codex/browser profile.
  const child = spawn(target.path, [], { cwd: win32.dirname(target.path), env, shell: false, windowsHide: false, stdio: "ignore" });
  let closed = false;
  child.once("close", () => { closed = true; });
  const started = await new Promise<boolean>(resolve => {
    child.once("spawn", () => resolve(true)); child.once("error", () => resolve(false));
  });
  if (!started) return result("application_spawn_failed");
  child.unref(); // A user-opened GUI remains available after the agent's turn. No forced cleanup.
  const deadline = Date.now() + 30_000;
  do {
    if (signal.aborted) return result("interrupted_after_launch_do_not_replay", true, child.pid);
    const observation = await observer([target.path]);
    if (applicationWindowsConfirmed([target.path], observation)) return result("visible_window_observed", true, child.pid, true);
    if (observation.error || closed) return result(observation.error ?? "application_exited_without_window", true, child.pid);
    await new Promise(resolve => setTimeout(resolve, 500));
  } while (Date.now() < deadline);
  return result("window_not_confirmed_do_not_replay", true, child.pid);
}

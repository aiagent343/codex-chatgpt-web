import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertArtifactPath, generatePptx, PPTX_MIME } from "./pptx";
import { parsePresentationMarkdown, presentationFilename } from "./semantic-presentation";
import type { ArtifactGenerationRequest, ArtifactGenerationResult } from "./types";

export const ARTIFACT_RESULT_PREFIX = "ZHILUOPAN_ARTIFACT_RESULT:";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}
function readRequest(pathname: string): ArtifactGenerationRequest {
  if (!isAbsolute(pathname) || !existsSync(pathname)) throw new Error("Artifact request descriptor is missing");
  const parsed = JSON.parse(readFileSync(pathname, "utf8")) as Partial<ArtifactGenerationRequest>;
  if (parsed.schemaVersion !== 1
    || parsed.type !== "pptx"
    || !parsed.artifactId || !UUID_PATTERN.test(parsed.artifactId)
    || !parsed.conversationId || !UUID_PATTERN.test(parsed.conversationId)
    || !parsed.turnId || !UUID_PATTERN.test(parsed.turnId)
    || !parsed.nonce || !NONCE_PATTERN.test(parsed.nonce)
    || !parsed.outputRoot || !isAbsolute(parsed.outputRoot)) {
    throw new Error("Artifact request descriptor is invalid");
  }
  return parsed as ArtifactGenerationRequest;
}

function marker(result: ArtifactGenerationResult): string {
  return `${ARTIFACT_RESULT_PREFIX}${Buffer.from(JSON.stringify(result), "utf8").toString("base64url")}`;
}

async function readSemanticSpec(specPath?: string): Promise<string> {
  if (specPath) {
    if (!isAbsolute(specPath) || !existsSync(specPath)) throw new Error("Presentation spec file was not found");
    return readFileSync(specPath, "utf8");
  }
  return await new Response(Bun.stdin.stream()).text();
}

export async function runArtifactCommand(rawArgs: string[]): Promise<boolean> {
  const args = [...rawArgs];
  const kind = args.shift();
  if (kind !== "pptx") throw new Error("Artifact command currently supports only: pptx");
  const requestPath = option(args, "--request") ?? process.env.ZHILUOPAN_ARTIFACT_REQUEST;
  const specPath = option(args, "--spec");
  const backendRaw = option(args, "--backend") ?? "auto";
  if (!requestPath) throw new Error("Artifact request descriptor was not provided");
  if (!['auto', 'powerpoint-com', 'pptxgenjs'].includes(backendRaw)) throw new Error("Unsupported PPTX backend");
  if (args.length) throw new Error(`Unknown artifact arguments: ${args.join(" ")}`);
  const request = readRequest(requestPath);
  let result: ArtifactGenerationResult;
  let outputPath = "";
  let filename = "presentation.pptx";
  try {
    const spec = parsePresentationMarkdown(await readSemanticSpec(specPath));
    filename = presentationFilename(spec.title);
    const directory = assertArtifactPath(request.outputRoot, join(request.outputRoot, request.conversationId, request.artifactId));
    outputPath = assertArtifactPath(request.outputRoot, resolve(directory, filename));
    const generated = await generatePptx(spec, outputPath, { backend: backendRaw as "auto" | "powerpoint-com" | "pptxgenjs" });
    result = {
      schemaVersion: 1,
      artifactId: request.artifactId,
      conversationId: request.conversationId,
      turnId: request.turnId,
      nonce: request.nonce,
      status: "ready",
      type: "pptx",
      filename,
      absolutePath: outputPath,
      mimeType: PPTX_MIME,
      backend: generated.backend,
      validation: generated.validation,
    };
  } catch (error) {
    result = {
      schemaVersion: 1,
      artifactId: request.artifactId,
      conversationId: request.conversationId,
      turnId: request.turnId,
      nonce: request.nonce,
      status: "failed",
      type: "pptx",
      filename,
      absolutePath: outputPath || join(request.outputRoot, request.conversationId, request.artifactId, filename),
      mimeType: PPTX_MIME,
      backend: backendRaw === "powerpoint-com" ? "powerpoint-com" : "pptxgenjs",
      error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000),
    };
  }
  process.stdout.write(`${marker(result)}\n`);
  if (result.status === "failed") process.stderr.write(`Artifact generation failed: ${result.error}\n`);
  return result.status === "ready";
}

export function parseArtifactResult(output: string): ArtifactGenerationResult | null {
  const lines = output.split(/\r?\n/).filter(line => line.startsWith(ARTIFACT_RESULT_PREFIX));
  if (lines.length !== 1) return null;
  try {
    const decoded = Buffer.from(lines[0]!.slice(ARTIFACT_RESULT_PREFIX.length), "base64url").toString("utf8");
    return JSON.parse(decoded) as ArtifactGenerationResult;
  } catch {
    return null;
  }
}

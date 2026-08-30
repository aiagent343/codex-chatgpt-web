import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { unzipSync } from "fflate";
import type { PptxValidation, PresentationSpec } from "./types";

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const MAX_PPTX_BYTES = 100 * 1024 * 1024;

export interface PptxGenerationOptions {
  backend?: "auto" | "powerpoint-com" | "pptxgenjs";
  helperPath?: string;
  validateWithCom?: boolean;
}

export interface PptxGenerationOutcome {
  backend: "powerpoint-com" | "pptxgenjs";
  validation: PptxValidation;
}

function bundledHelperPath(): string {
  const source = join(import.meta.dir, "pptx", "create-presentation.ps1");
  if (existsSync(source)) return source;
  const bundled = join(import.meta.dir, "artifacts", "create-presentation.ps1");
  if (existsSync(bundled)) return bundled;
  throw new Error("The bundled PowerPoint helper is missing");
}

function powershellExecutable(): string {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function runPowerPointHelper(args: string[], helperPath = bundledHelperPath()): { ok: boolean; stdout: string; stderr: string } {
  if (process.platform !== "win32" || !existsSync(powershellExecutable())) return { ok: false, stdout: "", stderr: "PowerShell is unavailable" };
  const child = Bun.spawnSync([
    powershellExecutable(), "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", helperPath, ...args,
  ], { stdout: "pipe", stderr: "pipe", env: { ...process.env }, windowsHide: true });
  return {
    ok: child.exitCode === 0,
    stdout: child.stdout.toString().trim(),
    stderr: child.stderr.toString().trim(),
  };
}

export function powerPointComAvailable(helperPath?: string): boolean {
  const result = runPowerPointHelper(["-Probe"], helperPath);
  return result.ok && result.stdout.includes("POWERPOINT_COM_AVAILABLE=true");
}

async function generateWithPowerPointCom(spec: PresentationSpec, outputPath: string, helperPath?: string): Promise<void> {
  const specPath = `${outputPath}.spec.json`;
  writeFileSync(specPath, `${JSON.stringify(spec)}\n`, "utf8");
  try {
    const result = runPowerPointHelper(["-SpecPath", specPath, "-OutputPath", outputPath], helperPath);
    if (!result.ok) throw new Error(result.stderr || result.stdout || "PowerPoint COM generation failed");
  } finally {
    try { Bun.file(specPath).delete(); } catch {}
  }
}

function addFooter(slide: any, index: number): void {
  slide.addText("智罗盘AI", { x: 0.62, y: 7.08, w: 1.4, h: 0.2, fontFace: "Microsoft YaHei", fontSize: 8, color: "7A8491", margin: 0 });
  slide.addText(String(index).padStart(2, "0"), { x: 12.1, y: 7.05, w: 0.55, h: 0.22, fontFace: "Aptos", fontSize: 8, color: "7A8491", align: "right", margin: 0 });
}

async function generateWithPptxGenJs(spec: PresentationSpec, outputPath: string): Promise<void> {
  const { default: pptxgen } = await import("pptxgenjs");
  const pptx = new pptxgen();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "智罗盘AI";
  pptx.company = "智罗盘AI";
  pptx.subject = spec.title;
  pptx.title = spec.title;
  pptx.theme = {
    headFontFace: "Microsoft YaHei",
    bodyFontFace: "Microsoft YaHei",
  };

  const cover = pptx.addSlide();
  cover.background = { color: "FFFFFF" };
  cover.addShape(pptx.ShapeType.rect, { x: 0, y: 0, w: 0.22, h: 7.5, line: { color: "111111", transparency: 100 }, fill: { color: "111111" } });
  cover.addText(spec.title, { x: 0.9, y: 2.1, w: 10.8, h: 1.4, fontFace: "Microsoft YaHei", fontSize: 36, bold: true, color: "111111", breakLine: false, margin: 0, fit: "shrink" });
  if (spec.subtitle) cover.addText(spec.subtitle, { x: 0.92, y: 3.72, w: 9.8, h: 0.8, fontFace: "Microsoft YaHei", fontSize: 18, color: "53606D", margin: 0, fit: "shrink" });
  cover.addShape(pptx.ShapeType.line, { x: 0.92, y: 4.78, w: 2.1, h: 0, line: { color: "3D8DFF", width: 3 } });
  addFooter(cover, 1);

  spec.slides.forEach((content, index) => {
    const slide = pptx.addSlide();
    slide.background = { color: "FFFFFF" };
    slide.addText(content.title, { x: 0.72, y: 0.58, w: 11.55, h: 0.72, fontFace: "Microsoft YaHei", fontSize: 26, bold: true, color: "111111", margin: 0, fit: "shrink" });
    slide.addShape(pptx.ShapeType.line, { x: 0.72, y: 1.48, w: 11.8, h: 0, line: { color: "C8CDD3", width: 1 } });
    slide.addShape(pptx.ShapeType.rect, { x: 0.72, y: 1.86, w: 0.1, h: 4.46, line: { color: "6DCBF4", transparency: 100 }, fill: { color: index % 2 === 0 ? "3D8DFF" : "6DCBF4" } });
    const bullets = content.bullets.length ? content.bullets : ["内容待补充"];
    const runs = bullets.map((text, bulletIndex) => ({
      text,
      options: { bullet: { indent: 18 }, hanging: 4, breakLine: bulletIndex < bullets.length - 1 },
    }));
    slide.addText(runs as any, { x: 1.12, y: 1.86, w: 10.85, h: 4.5, fontFace: "Microsoft YaHei", fontSize: 19, color: "252A31", breakLine: false, valign: "middle", paraSpaceAfter: 16, margin: 0.06, fit: "shrink" });
    if (content.note) slide.addNotes(content.note);
    addFooter(slide, index + 2);
  });
  await pptx.writeFile({ fileName: outputPath, compression: true });
}

export function validatePptx(outputPath: string, options: { validateWithCom?: boolean; helperPath?: string } = {}): PptxValidation {
  if (!existsSync(outputPath)) throw new Error("PPTX output file was not created");
  const stat = statSync(outputPath);
  if (!stat.isFile() || stat.size < 1_024 || stat.size > MAX_PPTX_BYTES) throw new Error("PPTX output size is invalid");
  const bytes = readFileSync(outputPath);
  let entries: Record<string, Uint8Array>;
  try { entries = unzipSync(bytes); } catch (error) { throw new Error(`PPTX ZIP validation failed: ${error instanceof Error ? error.message : String(error)}`); }
  if (!entries["ppt/presentation.xml"] || !entries["[Content_Types].xml"]) throw new Error("PPTX is missing required OOXML parts");
  const slideCount = Object.keys(entries).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
  if (slideCount < 1) throw new Error("PPTX contains no slides");
  let comReopenValid: boolean | null = null;
  if (options.validateWithCom && process.platform === "win32") {
    const result = runPowerPointHelper(["-ValidatePath", outputPath], options.helperPath);
    comReopenValid = result.ok;
    if (!result.ok) throw new Error(result.stderr || result.stdout || "PowerPoint could not reopen the generated PPTX");
  }
  return {
    sizeBytes: stat.size,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    slideCount,
    zipValid: true,
    comReopenValid,
  };
}

export async function generatePptx(spec: PresentationSpec, outputPath: string, options: PptxGenerationOptions = {}): Promise<PptxGenerationOutcome> {
  mkdirSync(dirname(outputPath), { recursive: true });
  const backend = options.backend ?? "auto";
  let used: "powerpoint-com" | "pptxgenjs";
  if (backend === "powerpoint-com" || (backend === "auto" && powerPointComAvailable(options.helperPath))) {
    await generateWithPowerPointCom(spec, outputPath, options.helperPath);
    used = "powerpoint-com";
  } else {
    await generateWithPptxGenJs(spec, outputPath);
    used = "pptxgenjs";
  }
  return {
    backend: used,
    validation: validatePptx(outputPath, {
      validateWithCom: options.validateWithCom ?? used === "powerpoint-com",
      helperPath: options.helperPath,
    }),
  };
}

export function assertArtifactPath(root: string, candidate: string): string {
  const rootPath = existsSync(root) ? realpathSync(root) : resolve(root);
  const candidatePath = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate);
  if (candidatePath !== rootPath && !candidatePath.startsWith(`${rootPath}${sep}`)) {
    throw new Error("Artifact path escaped the product artifact directory");
  }
  return candidatePath;
}

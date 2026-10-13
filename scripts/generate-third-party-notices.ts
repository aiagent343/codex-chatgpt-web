import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface PackageJson {
  name?: string;
  version?: string;
  license?: string | { type?: string };
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const root = resolve(import.meta.dir, "..");
const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageJson;
const argumentsList = process.argv.slice(2);
const includeLauncher = argumentsList.includes("--include-launcher");
const destinationArgument = argumentsList.find(argument => argument !== "--include-launcher");
const visited = new Map<string, { directory: string; manifest: PackageJson }>();
const bundledLicenseOverrides = new Map([
  ["brotli@1.3.3", join(root, "LICENSES", "devon-govett-MIT.txt")],
  ["dfa@1.2.0", join(root, "LICENSES", "devon-govett-MIT.txt")],
  ["fontkit@2.0.4", join(root, "LICENSES", "devon-govett-MIT.txt")],
  ["https@1.0.0", join(root, "LICENSES", "https-ISC.txt")],
  ["isarray@1.0.0", join(root, "LICENSES", "isarray-MIT.txt")],
  ["tiktoken@1.0.22", join(root, "LICENSES", "tiktoken-MIT.txt")],
]);
const bundledLicenseTypes = new Map([
  ["png-js@2.0.0", "MIT"],
]);

function packageDirectory(name: string, from: string): string | undefined {
  let cursor = from;
  for (;;) {
    const candidate = join(cursor, "node_modules", ...name.split("/"));
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function visit(name: string, from: string, optional = false): void {
  const directory = packageDirectory(name, from);
  if (!directory) {
    if (optional) return;
    throw new Error(`Installed runtime dependency is missing: ${name} (from ${from})`);
  }
  if (visited.has(directory)) return;
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as PackageJson;
  const identity = `${manifest.name}@${manifest.version}`;
  if (!manifest.name || !manifest.version || (!manifest.license && !bundledLicenseTypes.has(identity))) {
    throw new Error(`Incomplete package metadata: ${directory}`);
  }
  visited.set(directory, { directory, manifest });
  for (const dependency of Object.keys(manifest.dependencies ?? {})) visit(dependency, directory);
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) visit(dependency, directory, true);
}

for (const dependency of Object.keys(rootPackage.dependencies ?? {})) visit(dependency, root);
if (includeLauncher) {
  const launcherRoot = join(root, "launcher");
  const launcherPackage = JSON.parse(readFileSync(join(launcherRoot, "package.json"), "utf8")) as PackageJson;
  for (const dependency of Object.keys(launcherPackage.dependencies ?? {})) visit(dependency, launcherRoot);
}

function licenseFiles(directory: string): string[] {
  return readdirSync(directory)
    .filter(name => /^(licen[cs]e|copying|notice)(?:\..*)?$/i.test(name))
    .filter(name => statSync(join(directory, name)).isFile())
    .sort();
}

const sections = [...visited.values()]
  .sort((a, b) => `${a.manifest.name}@${a.manifest.version}`.localeCompare(`${b.manifest.name}@${b.manifest.version}`))
  .map(({ directory, manifest }) => {
    const files = licenseFiles(directory);
    const identity = `${manifest.name}@${manifest.version}`;
    const override = bundledLicenseOverrides.get(identity);
    if (files.length === 0 && !override) throw new Error(`No license/notice file found for ${identity}`);
    if (override && !existsSync(override)) throw new Error(`Bundled license override is missing for ${identity}`);
    const license = typeof manifest.license === "string" ? manifest.license
      : manifest.license?.type ?? bundledLicenseTypes.get(identity) ?? "unknown";
    return [
      "=".repeat(80),
      `${identity} (${license})`,
      ...(override
        ? ["-".repeat(80), `bundled license: ${override.slice(root.length + 1)}`, "-".repeat(80), readFileSync(override, "utf8").trim()]
        : files.flatMap(file => ["-".repeat(80), file, "-".repeat(80), readFileSync(join(directory, file), "utf8").trim()])),
    ].join("\n");
  });

const notoLicense = readFileSync(join(root, "node_modules", "@fontsource", "noto-sans-sc", "LICENSE"), "utf8").trim();
sections.push([
  "=".repeat(80),
  "Noto Sans SC, Noto Sans, and Noto Sans Symbols 2 PDF font assets (OFL-1.1)",
  "-".repeat(80),
  "@fontsource/noto-sans-sc@5.3.0; @fontsource/noto-sans@5.3.0; @fontsource/noto-sans-symbols-2@5.3.0",
  "-".repeat(80),
  notoLicense,
].join("\n"));

const bunLicense = readFileSync(join(root, "LICENSES", "Bun-1.3.14.md"), "utf8").trim();
sections.push([
  "=".repeat(80),
  "DejaVu Sans 2.37 PDF fallback font (Bitstream Vera / Arev notices; DejaVu changes public domain)",
  "-".repeat(80),
  "Unmodified bundled font; provenance: src/artifacts/fonts/DejaVuSans.provenance.json",
  readFileSync(join(root, "LICENSES", "DejaVu-2.37.txt"), "utf8").trim(),
].join("\n"));
const output = [
  "codex-chatgpt-web third-party notices",
  "",
  "This file covers runtime JavaScript packages bundled into the standalone executable.",
  "The executable also embeds Bun 1.3.14; Bun's licensing and relinking notice follows first.",
  "Project/OpenCodex notices are distributed separately in LICENSES/NOTICE.md and OpenCodex-MIT.txt.",
  "",
  "=".repeat(80),
  "Bun 1.3.14 runtime",
  "=".repeat(80),
  bunLicense,
  "",
  ...sections,
  "",
].join("\n");

const destination = resolve(destinationArgument ?? join(root, "dist", "THIRD_PARTY_NOTICES.txt"));
mkdirSync(dirname(destination), { recursive: true });
writeFileSync(destination, output);
process.stdout.write(`Wrote ${destination} (${visited.size} runtime packages)\n`);

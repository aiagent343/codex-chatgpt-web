const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const launcherRoot = path.resolve(__dirname, "..");
const repositoryRoot = path.resolve(launcherRoot, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(launcherRoot, "package.json"), "utf8"));
const repositoryManifest = JSON.parse(fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"));

test("the public launcher command uses the Electron bootstrap", () => {
  assert.equal(repositoryManifest.scripts.launcher, "bun run scripts/start-launcher.ts");
  assert.equal(repositoryManifest.scripts.launcher, repositoryManifest.scripts.app);
});

test("launcher publishes native packages for all supported desktop operating systems", () => {
  assert.equal(manifest.build.appId, "dev.codexwebgpt.launcher");
  assert.equal(manifest.build.productName, "智罗盘AI");
  assert.equal(manifest.build.executableName, "Codex Web GPT");
  assert.equal(manifest.description, "智罗盘AI");
  assert.equal(manifest.build.artifactName, "codex-web-gpt-${version}-${os}-${arch}.${ext}");
  assert.deepEqual(manifest.build.mac.target, ["dmg", "zip"]);
  assert.deepEqual(manifest.build.win.target, ["nsis"]);
  assert.equal(manifest.build.win.icon, "assets/icon.ico");
  assert.deepEqual(manifest.build.linux.target, ["AppImage"]);
  assert.ok(manifest.build.files.includes("assets/icon.png"));
  assert.ok(fs.existsSync(path.join(launcherRoot, "assets", "icon.ico")));
  assert.equal(manifest.build.nsis.perMachine, false);
  assert.equal(manifest.build.nsis.allowElevation, false);
  assert.equal(manifest.build.nsis.uninstallDisplayName, "智罗盘AI");
  assert.equal(manifest.build.nsis.runAfterFinish, false);
});

test("release installers resolve checksummed native launcher assets", () => {
  const shellInstaller = fs.readFileSync(path.join(repositoryRoot, "scripts", "install-launcher.sh"), "utf8");
  const windowsInstaller = fs.readFileSync(path.join(repositoryRoot, "scripts", "install-launcher.ps1"), "utf8");
  const packager = fs.readFileSync(path.join(launcherRoot, "scripts", "package.cjs"), "utf8");
  for (const installer of [shellInstaller, windowsInstaller]) {
    assert.match(installer, /checksums\.txt/);
    assert.match(installer, /SHA-?256/i);
    assert.match(installer, /releases\/download/);
  }
  assert.match(shellInstaller, /PLATFORM="mac"/);
  assert.match(shellInstaller, /PLATFORM="linux"/);
  assert.match(shellInstaller, /codex-web-gpt\.desktop/);
  assert.match(shellInstaller, /--appimage-extract/);
  assert.match(packager, /-linux-x86_64\(\?=\\\.\).*?-linux-x64/);
  assert.match(packager, /process\.execPath/);
  assert.match(packager, /electron-builder\/out\/cli\/cli\.js/);
  assert.match(packager, /--config\.electronDist=/);
  assert.match(packager, /installedElectronVersion !== electronPackage\.version/);
  assert.match(packager, /target === "--mac" && !env\.CSC_LINK && !env\.CSC_NAME/);
  assert.match(packager, /--config\.mac\.identity=-/);
  assert.match(packager, /maxRetries:\s*10/);
  assert.match(packager, /retryDelay:\s*200/);
  assert.doesNotMatch(packager, /electron-builder\.cmd/);
  assert.match(shellInstaller, /shell_quote\(\)/);
  assert.match(shellInstaller, /exec %s "\$@"/);
  assert.ok(
    shellInstaller.indexOf('chmod 0755 "$TEMP_DIR/$ASSET"')
      < shellInstaller.indexOf('"$TEMP_DIR/$ASSET" --appimage-extract'),
    "the downloaded AppImage must be executable before it is inspected",
  );
  assert.match(windowsInstaller, /codex-web-gpt-\$Version-win-\$Arch\.exe/);
  assert.match(windowsInstaller, /\[Environment\]::Is64BitOperatingSystem/);
  assert.doesNotMatch(windowsInstaller, /RuntimeInformation/);
  const expectedWindowsExecutable = `Programs\\${manifest.name}\\${manifest.build.executableName}.exe`;
  assert.ok(
    windowsInstaller.includes(expectedWindowsExecutable),
    `the PowerShell installer must launch the NSIS executable at ${expectedWindowsExecutable}`,
  );
});

test("packaged launcher excludes the upstream updater", () => {
  assert.equal(fs.existsSync(path.join(launcherRoot, "electron", "update.cjs")), false);
  assert.equal(fs.existsSync(path.join(launcherRoot, "electron", "update-worker.cjs")), false);
});

test("CI packages and smoke-launches on macOS, Windows, and Linux", () => {
  const ci = fs.readFileSync(path.join(repositoryRoot, ".github", "workflows", "ci.yml"), "utf8");
  const release = fs.readFileSync(path.join(repositoryRoot, ".github", "workflows", "release.yml"), "utf8");
  assert.match(ci, /macos-15, ubuntu-latest, windows-latest/);
  assert.match(ci, /bun run app:package/);
  assert.match(ci, /bun run app:smoke/);
  for (const runner of ["macos-15", "macos-15-intel", "ubuntu-latest", "windows-latest"]) {
    assert.match(release, new RegExp(runner));
  }
  assert.match(release, /launcher\/build\/runtime/);
  assert.match(release, /bun run app:smoke/);
  assert.match(release, /codesign --verify --deep --strict --verbose=2/);
  assert.match(release, /Codex Web GPT\.app/);
  assert.doesNotMatch(release, /gh release create[\s\S]*?--draft/);
});

test("packaged smoke executes the relocated runtime instead of only checking copied files", () => {
  const main = fs.readFileSync(path.join(launcherRoot, "electron", "main.cjs"), "utf8");
  const smoke = fs.readFileSync(path.join(launcherRoot, "scripts", "smoke-package.cjs"), "utf8");
  assert.match(main, /runtimeCommand\(\["--version"\]\)/);
  assert.match(main, /runtimeVerified:\s*true/);
  assert.match(smoke, /marker\.runtimeVerified\s*!==\s*true/);
  assert.match(smoke, /launcherManifest\.build\.executableName/);
  assert.match(smoke, /getPath7za/);
  assert.match(smoke, /planWindowsFreshGate/);
  assert.match(smoke, /mode:\s*"archive_only"/);
  assert.match(smoke, /assertFormalInvariantUnchanged/);
  assert.match(smoke, /assertFormalSnapshotHealthy/);
  assert.match(smoke, /installerDispatchCount:\s*0/);
  assert.match(smoke, /\["x", "-bd", installer, `-o\$\{stage\}`, "-y"\]/);
  assert.match(smoke, /maxRetries:\s*10/);
  assert.match(smoke, /retryDelay:\s*200/);
  assert.doesNotMatch(smoke, /run\(installer, \["\/S"\]/);
  assert.doesNotMatch(smoke, /run\(installer,/);
  assert.doesNotMatch(smoke, /"Programs",\s*"Codex Web GPT"/);
});

test("the bundled runtime carries the loopback Workbench application", () => {
  const builder = fs.readFileSync(path.join(repositoryRoot, "scripts", "build-runtime-bundle.ts"), "utf8");
  const smoke = fs.readFileSync(path.join(repositoryRoot, "scripts", "smoke-release.ts"), "utf8");
  assert.match(builder, /src", "workbench", "web/);
  assert.match(builder, /app\/workbench\/index\.html/);
  assert.match(smoke, /codex-web-workbench/);
  assert.match(smoke, /智罗盘AI/);
  for (const asset of ["index.html", "styles.css", "app.js"]) {
    assert.ok(fs.existsSync(path.join(repositoryRoot, "src", "workbench", "web", asset)));
  }
});

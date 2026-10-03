const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const launcherRoot = path.resolve(__dirname, "..");
const appSource = fs.readFileSync(path.join(launcherRoot, "src", "App.tsx"), "utf8");
const styles = fs.readFileSync(path.join(launcherRoot, "src", "styles.css"), "utf8");
const electronMain = fs.readFileSync(path.join(launcherRoot, "electron", "main.cjs"), "utf8");
const browserHostSource = fs.readFileSync(path.join(launcherRoot, "electron", "browser-host.cjs"), "utf8");
const systemBrowserSource = fs.readFileSync(path.join(launcherRoot, "electron", "system-browser.cjs"), "utf8");
const preloadSource = fs.readFileSync(path.join(launcherRoot, "electron", "preload.cjs"), "utf8");
const i18nSource = fs.readFileSync(path.join(launcherRoot, "src", "i18n.ts"), "utf8");
const launcherIndex = fs.readFileSync(path.join(launcherRoot, "index.html"), "utf8");
const workbenchIndex = fs.readFileSync(path.join(launcherRoot, "..", "src", "workbench", "web", "index.html"), "utf8");
const launcherManifest = JSON.parse(fs.readFileSync(path.join(launcherRoot, "package.json"), "utf8"));

test("user-facing surfaces use the 智罗盘AI brand while durable identifiers remain compatible", () => {
  assert.equal(launcherManifest.build.productName, "智罗盘AI");
  assert.equal(launcherManifest.build.executableName, "Codex Web GPT");
  assert.equal(launcherManifest.name, "codex-web-gpt-launcher");
  assert.match(electronMain, /const PRODUCT_DISPLAY_NAME = "智罗盘AI"/);
  assert.match(electronMain, /const LEGACY_USER_DATA_NAME = "Codex Web GPT"/);
  assert.match(electronMain, /const BROWSER_APPLICATION_NAME = "ZhiLuoPanAI"/);
  assert.match(electronMain, /app\.setName\(BROWSER_APPLICATION_NAME\)/);
  assert.match(electronMain, /title: PRODUCT_DISPLAY_NAME/);
  assert.match(launcherIndex, /<title>智罗盘AI<\/title>/);
  assert.match(appSource, /<h1>智罗盘AI<\/h1>/);
  assert.match(i18nSource, /product: "智罗盘AI"/);
  assert.match(workbenchIndex, /<title>智罗盘AI<\/title>/);
  assert.match(workbenchIndex, /class="brand-name">智罗盘AI<\/div>/);
  assert.match(workbenchIndex, /class="brand-subtitle">AI 工作台<\/div>/);
  assert.match(workbenchIndex, /智罗盘AI · Codex/);
});

test("launcher uses native macOS chrome and controlled window translucency", () => {
  assert.match(electronMain, /backgroundColor:\s*isMac\s*\?\s*"#00000000"\s*:\s*"#181818"/);
  assert.match(electronMain, /titleBarStyle:\s*isMac\s*\?\s*"hiddenInset"\s*:\s*"hidden"/);
  assert.match(electronMain, /titleBarOverlay:\s*\{[\s\S]*?height:\s*46/);
  assert.match(electronMain, /transparent:\s*isMac/);
  assert.match(electronMain, /vibrancy:\s*"under-window"/);
  assert.match(electronMain, /trafficLightPosition:\s*\{\s*x:\s*16,\s*y:\s*17\s*\}/);
  assert.doesNotMatch(electronMain, /setWindowButtonVisibility/);
  assert.doesNotMatch(appSource, /WindowControls/);
  assert.match(styles, /backdrop-filter/);

  for (const removedClass of [
    "ambient-backdrop",
    "onboarding-card",
    "control-panel",
    "status-bar",
    "browser-slot",
    "mcp-card",
    "diagnostic-card",
  ]) {
    assert.equal(appSource.includes(removedClass), false, `${removedClass} returned to App.tsx`);
    assert.equal(styles.includes(`.${removedClass}`), false, `${removedClass} returned to styles.css`);
  }
});

test("launcher retains the native shell and owned browser surface structure", () => {
  for (const requiredClass of [
    "app-titlebar",
    "app-sidebar",
    "sidebar-brand-row",
    "workspace",
    "browser-tab-strip",
    "browser-toolbar",
    "browser-viewport",
    "content-surface",
    "mcp-stage",
  ]) {
    assert.equal(appSource.includes(requiredClass), true, `${requiredClass} is missing from App.tsx`);
    assert.equal(styles.includes(`.${requiredClass}`), true, `${requiredClass} is missing from styles.css`);
  }
  assert.equal(appSource.includes("sidebar-resize-handle"), false);
  assert.equal(styles.includes(".sidebar-resize-handle"), false);
});

test("embedded ChatGPT is measured after its animated surface mounts", () => {
  assert.match(appSource, /const \[browserSlot, setBrowserSlot\] = useState<HTMLDivElement \| null>\(null\)/);
  assert.match(appSource, /setBrowserSurfaceActive\(browserSurfaceActive\)\.then\(\(\) => \{/);
  assert.match(appSource, /observer\.observe\(browserSlot\)/);
  assert.match(appSource, /ref=\{browserSlotRef\}/);
});

test("manual-auth safe mode automatically reuses a saved session and preserves manual fallback", () => {
  assert.match(electronMain, /const MANUAL_AUTH_SAFE_MODE = true/);
  assert.match(electronMain, /launcher:browser-auth-complete/);
  assert.match(browserHostSource, /MANUAL_AUTH_REQUIRED/);
  assert.match(browserHostSource, /AUTH_CHALLENGE_REQUIRED/);
  assert.match(browserHostSource, /AUTOMATION_TRIGGERED_SECURITY_CHALLENGE/);
  assert.match(browserHostSource, /MANUAL_AUTH_READINESS_TIMEOUT_MS = 8_000/);
  assert.match(electronMain, /AUTH_COMPLETE_REQUEST_RECEIVED/);
  assert.match(electronMain, /confirmManualAuthentication\(PRODUCT_DISPLAY_NAME\)/);
  assert.match(electronMain, /refreshAuthentication\(PRODUCT_DISPLAY_NAME\)/);
  assert.match(systemBrowserSource, /browser\.saved_session_check_started/);
  assert.match(systemBrowserSource, /browser\.saved_session_reused/);
  assert.match(systemBrowserSource, /AUTH_SESSION_EXPIRED/);
  assert.match(systemBrowserSource, /MANUAL_AUTH_READINESS_TIMEOUT_MS = 30_000/);
  assert.match(systemBrowserSource, /browser\.saved_session_readiness_retry_scheduled/);
  assert.match(systemBrowserSource, /focusExisting: false/);
  assert.match(appSource, /runSingleFlight/);
  assert.match(appSource, /copy\.authConfirming/);
  assert.match(appSource, /copy\.authReady/);
  assert.match(appSource, /copy\.authConfirmed/);
  assert.match(appSource, /copy\.authComplete/);
  assert.match(i18nSource, /登录已经完成/);
  assert.match(i18nSource, /正在检查登录状态…/);
  assert.match(i18nSource, /ChatGPT已登录，模型连接已就绪/);
  assert.match(i18nSource, /登录已确认/);
  assert.match(i18nSource, /请在浏览器中手动登录并完成安全验证/);
});

test("launcher keeps browser chrome flush and MCP instructions below the video", () => {
  assert.match(styles, /\.workspace\s*\{[^}]*padding-top:\s*0/s);
  assert.match(styles, /\.content-surface\s*\{[^}]*padding-top:\s*var\(--height-titlebar\)/s);
  assert.match(styles, /\.mcp-stage\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s);
  assert.match(
    styles,
    /\.guide-media\s*\{[^}]*width:\s*min\(90%,\s*clamp\(511px,\s*44vw,\s*620px\)\)[^}]*aspect-ratio:\s*16\s*\/\s*9[^}]*overflow:\s*hidden/s,
  );
  assert.match(styles, /\.guide-media img\s*\{[^}]*object-fit:\s*contain/s);
  assert.doesNotMatch(styles, /\.wizard-stepper\s*\{[^}]*border-(?:top|bottom)/s);
  assert.match(appSource, /M22\.2819 9\.8211/);
  assert.match(appSource, /sidebar-brand-identity/);
});

test("Windows chrome uses the available left edge and the branded application icon", () => {
  assert.match(appSource, /data-platform=\{snapshot\.platform\}/);
  assert.match(styles, /\.app-root:not\(\[data-platform="darwin"\]\) \.titlebar-left\s*\{[^}]*left:\s*8px/s);
  assert.match(styles, /\.app-root:not\(\[data-platform="darwin"\]\) \.titlebar-left \.icon-button\s*\{[^}]*border-radius:\s*var\(--radius-round\)/s);
  assert.match(styles, /\.app-root:not\(\[data-platform="darwin"\]\) \.welcome-top\s*\{[^}]*padding-left:\s*20px/s);
  assert.match(electronMain, /icon:\s*APP_ICON_PATH/);
});

test("closing the launcher follows the persisted background-runtime preference", () => {
  assert.match(
    electronMain,
    /if \(stateStore\.read\(\)\.keepRunningOnClose && tray\)[\s\S]*?window\.hide\(\);[\s\S]*?else void requestQuit\("window-close"\);/,
  );
  assert.match(appSource, /setPreference\("keepRunningOnClose", checked\)/);
  assert.match(i18nSource, /keepRunningOnClose: "Keep server running when window closes"/);
});

test("launcher lifecycle exits are explicit and durably audited", () => {
  assert.match(electronMain, /createLifecycleLogger/);
  assert.match(electronMain, /process\.once\("exit"/);
  assert.match(electronMain, /process\.on\("uncaughtExceptionMonitor"/);
  assert.match(electronMain, /process\.on\("unhandledRejection"/);
  assert.match(electronMain, /app\.on\("window-all-closed"/);
  assert.match(electronMain, /app\.on\("before-quit"/);
  assert.match(electronMain, /app\.on\("will-quit"/);
  assert.match(electronMain, /app\.on\("quit"/);
  assert.match(electronMain, /runtimeSupervisor\?\.shutdown\(`launcher:\$\{reason\}`\)/);
  assert.match(electronMain, /commitAppQuit\(reason\)/);
  assert.match(electronMain, /commitAppExit\(1, "startup-fatal"\)/);
  assert.equal((electronMain.match(/\bapp\.quit\(\)/g) || []).length, 1);
  assert.equal((electronMain.match(/\bapp\.exit\(/g) || []).length, 1);
});

test("settings keep the isolated CLI provider available instead of routing Desktop through it", () => {
  assert.doesNotMatch(appSource, /api!\.setBridgeEnabled\(enabled\)/);
  assert.match(appSource, /snapshot\.state\.bridgeEnabled \? "success" : "error"/);
  assert.doesNotMatch(appSource, /body=\{copy\.bridgeRouteBody\} label=\{copy\.bridgeRoute\}/);
  assert.match(styles, /\.action-dot\.is-success\s*\{[^}]*background:\s*var\(--green-300\)/s);
  assert.match(styles, /\.action-dot\.is-error\s*\{[^}]*background:\s*var\(--red-300\)/s);
  assert.match(electronMain, /runtimeHost\.setBridgeEnabled\(enabled === true\)/);
  assert.match(electronMain, /codexRestartRequired:\s*false/);
  assert.doesNotMatch(i18nSource, /Turning it off restores your previous model route/);
});

test("launcher presents and opens the isolated WebGPT CLI", () => {
  const typesSource = fs.readFileSync(path.join(launcherRoot, "src", "types.ts"), "utf8");
  assert.match(typesSource, /Surface = "routing" \| "browser"/);
  assert.match(appSource, /const \[surface, setSurface\] = useState<Surface>\("routing"\)/);
  assert.match(appSource, /function RouteSurface\(/);
  assert.match(appSource, /className=\{`route-choice-card/);
  assert.match(appSource, /copy\.openAiRoute/);
  assert.match(appSource, /copy\.programRoute/);
  assert.match(appSource, /api!\.launchCodexCli\(\)/);
  assert.match(appSource, /api!\.openWorkbench\(\)/);
  assert.doesNotMatch(appSource, /openExternal\("http:\/\/127\.0\.0\.1:17842/);
  assert.match(preloadSource, /openWorkbench:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("launcher:open-workbench"\)/);
  assert.match(electronMain, /handle\("launcher:open-workbench"/);
  assert.match(appSource, /runSingleFlight\(cliLaunchInFlight/);
  assert.match(appSource, /runSingleFlight\(workbenchOpenInFlight/);
  assert.match(appSource, /copy\.openWorkbench/);
  assert.doesNotMatch(appSource, /aria-pressed=/);
  assert.doesNotMatch(appSource, /chooseRoute/);
  assert.match(appSource, /copy\.restartCodexAfterRouteChange/);
  assert.match(styles, /\.route-choice-grid\s*\{/);
  assert.match(styles, /\.route-choice-card\.is-active\s*\{/);
  assert.match(i18nSource, /routeTitle: "Two isolated Codex runtimes"/);
  assert.match(i18nSource, /routeTitle: "两套相互隔离的 Codex"/);
  assert.match(i18nSource, /Desktop stays on official OpenAI/);
  assert.match(i18nSource, /桌面版始终连接官方 OpenAI/);
  assert.match(i18nSource, /Keep 智罗盘AI running in the system tray/);
  assert.match(i18nSource, /请让智罗盘AI在系统托盘中运行/);
});

test("launcher gives Provider processes an isolated Codex home and journal", () => {
  assert.match(electronMain, /const ISOLATED_CODEX = isolatedCodexPaths\(CORE_HOME\)/);
  assert.match(electronMain, /codexHome: ISOLATED_CODEX\.codexHome/);
  assert.match(electronMain, /codexJournalPath: ISOLATED_CODEX\.journalPath/);
  assert.match(electronMain, /runtimeHost\.ensureDesktopRouteIsOfficial\(\)/);
  assert.match(electronMain, /launcher:launch-codex-cli/);
});

test("launcher startup reconciles persisted setup state with the owned Codex route", () => {
  assert.match(electronMain, /bridgeRouteStartupPlan\(stateStore\.read\(\), route\)/);
  assert.match(electronMain, /route\.catalogActive === false/);
  assert.match(electronMain, /runtimeHost\.setBridgeEnabled\(true\)/);
  assert.match(electronMain, /bridge\.combined_catalog_repaired/);
  assert.match(electronMain, /stateStore\.update\(plan\.patch\)/);
  assert.match(electronMain, /bridge\.route_state_reconciled/);
  assert.match(electronMain, /if \(!plan\.shouldStartRuntime\) return \{ status: "bridge-disabled" \}/);
});

test("doctor summary never hides failed checks behind trailing healthy checks", () => {
  assert.match(
    appSource,
    /report\.ok\s*\?\s*report\.checks\.slice\(-6\)\s*:\s*report\.checks\.filter\(\(check\) => check\.status !== "ok"\)/,
  );
  assert.match(appSource, /visibleChecks\.map\(\(check\) =>/);
});

test("settings use a dark custom language menu and quiet native scrollbars", () => {
  assert.doesNotMatch(appSource, /<select/);
  assert.match(appSource, /className="language-menu-panel"/);
  assert.match(styles, /\.language-menu-panel\s*\{[^}]*background:\s*var\(--color-background-elevated\)/s);
  assert.match(styles, /\*::\-webkit-scrollbar-button\s*\{[^}]*display:\s*none/s);
  assert.match(styles, /\.content-scroll:hover::\-webkit-scrollbar-thumb\s*\{/);
});

test("completed social actions preserve their service icon without the blue active state", () => {
  assert.match(appSource, /is-social\$\{complete \? " is-complete" : ""\}/);
  assert.match(appSource, /<span><Icon name=\{icon\} \/><\/span>/);
  assert.doesNotMatch(appSource, /complete \? "check" : icon/);
  assert.match(styles, /\.welcome-option\.is-social\.is-complete > span:first-child\s*\{[^}]*color:\s*var\(--color-icon-secondary\)/s);
  assert.match(styles, /\.welcome-option\.is-social\.is-complete > svg\s*\{[^}]*color:\s*var\(--color-text-success\)/s);
  assert.match(styles, /\.welcome-option\.is-active > span:first-child\s*\{[^}]*color:\s*var\(--color-text-success\)/s);
});

test("MCP guide uses the two optimized recordings in the requested step order", () => {
  assert.match(
    appSource,
    /MCP_GUIDE_MEDIA = \[\s*new URL\("\.\/assets\/mcp-create-tunnel\.gif"[\s\S]*?new URL\("\.\/assets\/mcp-connect-connector\.gif"[\s\S]*?new URL\("\.\/assets\/mcp-connect-connector\.gif"/,
  );
  for (const file of ["mcp-create-tunnel.gif", "mcp-connect-connector.gif"]) {
    const asset = fs.readFileSync(path.join(launcherRoot, "src", "assets", file));
    assert.equal(asset.subarray(0, 6).toString("ascii"), "GIF89a");
    assert.ok(asset.length < 5 * 1024 * 1024, `${file} is unexpectedly large`);
  }
});

test("MCP copy includes every required account, key, and connector instruction", () => {
  assert.match(i18nSource, /regular API key with Tunnels Read \+ Use \(free;/);
  assert.match(i18nSource, /Don't forget to create a ChatGPT workspace\./);
  assert.match(i18nSource, /别忘了创建 ChatGPT 工作区。/);
  assert.match(i18nSource, /same OpenAI account that will use the ChatGPT plugin/);
  assert.match(i18nSource, /only after this step succeeds and the tunnel is running/);
  assert.match(i18nSource, /只有此步骤成功且 Tunnel 正在运行后/);
  assert.match(appSource, /className="mcp-step-two-hint"/);
  assert.match(i18nSource, /enable Developer Mode[\s\S]*?choose Tunnel[\s\S]*?set Authentication to None/);
  assert.match(appSource, /<NoticeRow icon="alert" tone="warning">/);
  assert.doesNotMatch(appSource, /icon="spark"/);
});

test("MCP wizard remains locked while a local or supervisor operation is active", () => {
  assert.match(appSource, /<McpSurface[\s\S]*?operation=\{operation\}/);
  assert.match(appSource, /const busy = localBusy \|\| operation\?\.status === "running"/);
  assert.match(appSource, /const safeMove = async \(next: number\) => \{\s*if \(busy\) return;/);
  assert.match(appSource, /disabled=\{busy \|\| index > step\}/);
  assert.match(appSource, /disabled=\{busy\} onClick=\{\(\) => void safeMove\(1\)\}/);
  assert.doesNotMatch(appSource, /connectorOpened/);
});

test("MCP wizard reuses saved credentials and exposes replacement explicitly", () => {
  assert.match(electronMain, /mcpCredentialsConfigured:\s*runtimeHost\?\.mcpCredentialsConfigured\(\)\s*\?\?\s*false/);
  assert.match(appSource, /credentialsConfigured && !replacingCredentials/);
  assert.match(appSource, /\{ replace: false \}/);
  assert.match(appSource, /\{ tunnelId, runtimeKey, replace: true \}/);
  assert.match(i18nSource, /replaceCredentials: "Replace credentials"/);
});

test("MCP verification has one primary action and exposes live progress", () => {
  assert.doesNotMatch(
    appSource,
    /<SecondaryButton disabled=\{busy \|\| !connectorOpened\} onClick=\{\(\) => void verify\(\)\}>/,
  );
  assert.match(appSource, /<PrimaryButton\s+disabled=\{busy\}/);
  assert.match(appSource, /onClick=\{\(\) => void \(doctor\?\.ok \? onDone\(\) : verify\(\)\)\}/);
  assert.match(appSource, /operation\?\.name === "mcp-verification"/);
  assert.match(
    electronMain,
    /Checking local runtime[\s\S]*?await runtimeHost\.doctor\(\)[\s\S]*?Checking ChatGPT connector[\s\S]*?await browserHost\.verifyConnector/,
  );
  const browserHostSource = fs.readFileSync(path.join(launcherRoot, "electron", "browser-host.cjs"), "utf8");
  assert.doesNotMatch(
    browserHostSource,
    /querySelectorAll\('\[role="group"\], \[role="option"\], \[role="menuitem"\]'\)/,
  );
});

test("launcher initializes manual-auth safe mode before presenting setup", () => {
  assert.match(electronMain, /browserHost\.refreshAuthentication\(PRODUCT_DISPLAY_NAME\)/);
  assert.match(appSource, /browser\?\.authState === "AUTH_READINESS_CHECK"/);
  assert.match(appSource, /browser\?\.authState === "MANUAL_AUTH_IN_PROGRESS"/);
  assert.match(i18nSource, /checkingSignIn: "Checking saved session"/);
});

test("launcher reminds authenticated users to refresh the private ChatGPT session every 48 hours", () => {
  assert.match(electronMain, /sessionRefreshReminderAt:\s*nextSessionRefreshReminderAt\(\)/);
  assert.match(electronMain, /launcher:session-reminder-dismiss/);
  assert.match(electronMain, /launcher:browser-logout[\s\S]*?browserHost\.logout\(\)/);
  assert.match(preloadSource, /dismissSessionReminder:[\s\S]*?launcher:session-reminder-dismiss/);
  assert.match(preloadSource, /logoutChatGpt:[\s\S]*?launcher:browser-logout/);
  assert.match(browserHostSource, /session\.clearStorageData\(\)/);
  assert.match(appSource, /browser\?\.authenticated !== true/);
  assert.match(appSource, /window\.setTimeout\(\(\) => setSessionReminderDue\(true\), delay\)/);
  assert.match(appSource, /copy\.dismiss[\s\S]*?copy\.logOut/);
  assert.match(i18nSource, /signing in again every two days/);
  assert.match(i18nSource, /建议每两天重新登录一次/);
});

test("launcher has no upstream updater surface, IPC, or startup request", () => {
  assert.doesNotMatch(electronMain, /createUpdateController|launcher:update|releases\/latest/);
  assert.doesNotMatch(preloadSource, /installUpdate|onUpdateState|launcher:update/);
  assert.doesNotMatch(appSource, /tone="update"|copy\.updateAvailable|installUpdate/);
  assert.doesNotMatch(styles, /sidebar-item\.is-update/);
  assert.doesNotMatch(i18nSource, /updateAvailable|Updating…|更新至|正在更新/);
});

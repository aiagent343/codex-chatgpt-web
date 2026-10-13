const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const main=fs.readFileSync(path.resolve(__dirname,"../electron/main.cjs"),"utf8");
test("network application identity is ASCII while the displayed Chinese brand is preserved",()=>{
 const name=main.match(/const BROWSER_APPLICATION_NAME = "([^"]+)";/)?.[1];
 assert.ok(name,"the browser identity must be independent of the display name");
 assert.match(name,/^[A-Za-z][A-Za-z0-9-]*$/);
 assert.match(main,/app\.setName\(BROWSER_APPLICATION_NAME\)/);
 assert.match(main,/const PRODUCT_DISPLAY_NAME = "智罗盘AI"/);
 assert.match(main,/title: PRODUCT_DISPLAY_NAME/);
});
test("browser identity separation preserves profile and the native browser identity",()=>{
 assert.match(main,/const LEGACY_USER_DATA_NAME = "Codex Web GPT"/);
 assert.match(main,/app\.setPath\("userData", launcherUserData\)/);
 assert.doesNotMatch(main,/setUserAgent\(|userAgentFallback\s*=|appendSwitch\("user-agent"/);
 assert.match(main,/const MANUAL_AUTH_SAFE_MODE = true/);
});

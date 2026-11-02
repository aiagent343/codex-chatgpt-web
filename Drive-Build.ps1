param([ValidateSet('typecheck','build','launcher:typecheck','launcher:build','launcher:test')][string]$Action='typecheck')
$ErrorActionPreference='Stop'
$taskRoot=Split-Path $PSScriptRoot -Parent
$taskBun=Join-Path $taskRoot 'application/app/resources/runtime/runtime/bun.exe'
if(-not (Test-Path -LiteralPath $taskBun)){throw 'Keep the Windows application package beside source, or use your explicitly configured Bun 1.3.14 toolchain.'}
$taskCache=Join-Path $taskRoot 'cache'
$taskVars=@{TEMP=(Join-Path $taskCache 'temp');TMP=(Join-Path $taskCache 'temp');BUN_INSTALL_CACHE_DIR=(Join-Path $taskCache 'bun-install');BUN_RUNTIME_TRANSPILER_CACHE_PATH=(Join-Path $taskCache 'bun-transpiler');npm_config_cache=(Join-Path $taskCache 'npm');ELECTRON_CACHE=(Join-Path $taskCache 'electron');ELECTRON_BUILDER_CACHE=(Join-Path $taskCache 'electron-builder')}
$taskOld=@{}
foreach($key in $taskVars.Keys){$taskOld[$key]=[Environment]::GetEnvironmentVariable($key,'Process');New-Item -ItemType Directory -Path $taskVars[$key] -Force|Out-Null;[Environment]::SetEnvironmentVariable($key,$taskVars[$key],'Process')}
$taskOldPath=$env:PATH
$taskNode=Join-Path $taskRoot 'tools/node'
if(Test-Path -LiteralPath (Join-Path $taskNode 'node.exe')){$env:PATH=$taskNode+';'+$env:PATH}
Push-Location $PSScriptRoot
try{& $taskBun run $Action;$taskCode=$LASTEXITCODE}finally{Pop-Location;$env:PATH=$taskOldPath;foreach($key in $taskVars.Keys){[Environment]::SetEnvironmentVariable($key,$taskOld[$key],'Process')}}
exit $taskCode

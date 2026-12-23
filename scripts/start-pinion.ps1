param(
    [string]$ProtocolUrl = ""
)

$ErrorActionPreference = "Stop"
$launcher = Join-Path $PSScriptRoot "launch-pinion.mjs"
$bundledBun = Join-Path $PSScriptRoot "..\release\bun\bun.exe"
if (Test-Path $bundledBun) {
    & $bundledBun $launcher $ProtocolUrl
} else {
    bun $launcher $ProtocolUrl
}

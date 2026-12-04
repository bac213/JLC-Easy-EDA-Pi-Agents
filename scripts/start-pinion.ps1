param(
    [string]$ProtocolUrl = ""
)

$ErrorActionPreference = "Stop"
$launcher = Join-Path $PSScriptRoot "launch-pinion.mjs"
node $launcher $ProtocolUrl

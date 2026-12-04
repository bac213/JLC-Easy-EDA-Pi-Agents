param(
    [string]$StartScript = "$PSScriptRoot\start-pinion.ps1"
)

$resolvedScript = (Resolve-Path $StartScript).Path
$protocolKey = "HKCU:\Software\Classes\eda-pi"

New-Item -Path $protocolKey -Force | Out-Null
Set-ItemProperty -Path $protocolKey -Name "(Default)" -Value "URL:EDA Pi Agent Protocol"
Set-ItemProperty -Path $protocolKey -Name "URL Protocol" -Value ""

$cmdKey = "$protocolKey\shell\open\command"
New-Item -Path $cmdKey -Force | Out-Null
Set-ItemProperty -Path $cmdKey -Name "(Default)" -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$resolvedScript`" `"%1`""

Write-Host "[eda-pi] Registered eda-pi:// protocol -> $resolvedScript"

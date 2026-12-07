# Stops only the Chrome instances this test harness started (they carry a
# temporary "bdm-chrome-*" profile path or one of the harness debugging ports).
# The user's own browser is never matched.
$ErrorActionPreference = 'SilentlyContinue'
$markers = 'bdm-chrome-|remote-debugging-port=94\d\d|remote-debugging-port=93\d\d'
$targets = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
    Where-Object { $_.CommandLine -match $markers }
if (-not $targets) {
    Write-Output 'no test browser running'
    exit 0
}
foreach ($target in $targets) {
    Write-Output ("stopping {0}" -f $target.ProcessId)
    Stop-Process -Id $target.ProcessId -Force
}
Write-Output ("stopped {0} process(es)" -f @($targets).Count)

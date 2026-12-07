# Stops the Browser Download Manager native host. Only this product's host is
# named bdm-host.exe, and it exists only while a browser has it connected.
$ErrorActionPreference = 'SilentlyContinue'
$targets = Get-Process -Name 'bdm-host' -ErrorAction SilentlyContinue
if (-not $targets) {
    Write-Output 'no host running'
    exit 0
}
foreach ($target in $targets) {
    Write-Output ("stopping host {0}" -f $target.Id)
    Stop-Process -Id $target.Id -Force
}
Write-Output ("stopped {0} host process(es)" -f @($targets).Count)

$ErrorActionPreference = 'Stop'
$env:CASEWRIGHT_DB = ':memory:'
$app = Resolve-Path 'dist/Casewright Studio'
$profileDir = New-Item -Type Directory -Path (Join-Path $env:RUNNER_TEMP (New-Guid))
$env:USERPROFILE = $profileDir.FullName
$launcher = Start-Process "$app/Casewright Studio.exe" -PassThru
try {
    $deadline = (Get-Date).AddSeconds(45)
    do {
        if ($launcher.HasExited) { throw 'Launcher exited before Studio opened' }
        Start-Sleep -Milliseconds 500
        $studio = Get-Process node -ErrorAction SilentlyContinue |
            Where-Object Path -eq "$app\resources\node.exe"
        $window = Get-Process chrome -ErrorAction SilentlyContinue |
            Where-Object { $_.Path -like "$app\resources\browsers\*" -and $_.MainWindowTitle -like '*Casewright Studio*' }
    } until (($studio -and $window) -or (Get-Date) -gt $deadline)
    if (!$studio -or !$window) { throw 'Bundled Studio window did not open' }
    $listeners = @(Get-NetTCPConnection -OwningProcess $studio.Id -State Listen)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
        throw 'Expected one IPv4 loopback listener'
    }
    $origin = "http://127.0.0.1:$($listeners[0].LocalPort)"
    $env:PLAYWRIGHT_BROWSERS_PATH = "$app\resources\browsers"
    & "$app\resources\node.exe" desktop/check-workflow.js $origin $profileDir.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Packaged workflow check failed' }
    if (!$window.CloseMainWindow() -or !$launcher.WaitForExit(15000) -or $launcher.ExitCode -ne 0) {
        throw 'Studio did not shut down cleanly'
    }
} finally {
    if (!$launcher.HasExited) { taskkill /PID $launcher.Id /T /F }
}

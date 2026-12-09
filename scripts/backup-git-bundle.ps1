# Creates a full git bundle backup of this repository and prunes old bundles.
# Intended to run after commits, or daily from Windows Task Scheduler.
param(
    [string]$RepoPath = (Split-Path -Parent $PSScriptRoot),
    [string]$BackupDir = (Join-Path $env:USERPROFILE 'git-backups'),
    [int]$Keep = 14
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path (Join-Path $RepoPath '.git'))) {
    throw "Not a git repository: $RepoPath"
}

New-Item -ItemType Directory -Force -Path $BackupDir | Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$bundle = Join-Path $BackupDir ("superagent-{0}.bundle" -f $stamp)

git -C $RepoPath bundle create $bundle --all
if ($LASTEXITCODE -ne 0) {
    throw "git bundle create failed with exit code $LASTEXITCODE"
}

git -C $RepoPath bundle verify $bundle | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "git bundle verify failed with exit code $LASTEXITCODE"
}

Get-ChildItem $BackupDir -Filter 'superagent-*.bundle' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -Skip $Keep |
    Remove-Item -Force

$mb = [math]::Round((Get-Item $bundle).Length / 1MB, 1)
Write-Host ("bundle ok: {0} ({1} MB)" -f $bundle, $mb)

<#
.SYNOPSIS
  Captures a deterministic rewrite baseline for a target path (r-rewrite Law 2).
.DESCRIPTION
  Scans code files under -Path (skipping .git, node_modules, dist, build,
  coverage, vendor) and prints a Markdown table: file count, total LOC,
  test-file count, and the largest files. Run BEFORE any rewrite edit and
  again AFTER cutover; paste both outputs into the Phase 5 proof table.
.PARAMETER Path
  Directory or file to measure. Default: current directory.
.PARAMETER Top
  How many largest files to list. Default: 10.
.EXAMPLE
  powershell -File scripts/baseline.ps1 -Path src/core/tools
  # (pwsh / PowerShell 7 works identically)
#>
param(
    [string]$Path = ".",
    [int]$Top = 10
)

$ErrorActionPreference = "Stop"

$codeExtensions = @(
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".rs", ".go", ".java", ".cs", ".rb", ".php",
    ".swift", ".kt", ".c", ".h", ".cpp", ".hpp", ".scala", ".lua"
)
$skipDirs = @(".git", "node_modules", "dist", "build", "coverage", "vendor", ".next", "target")
$testPattern = "(test|spec|__tests__)"

$root = (Resolve-Path $Path).Path
$item = Get-Item $root

if ($item.PSIsContainer) {
    $files = Get-ChildItem -Path $root -Recurse -File -Force -ErrorAction Stop |
        Where-Object {
            $full = $_.FullName
            $skipped = $false
            foreach ($d in $skipDirs) {
                if ($full -like "*$([IO.Path]::DirectorySeparatorChar)$d$([IO.Path]::DirectorySeparatorChar)*") {
                    $skipped = $true
                    break
                }
            }
            (-not $skipped) -and ($codeExtensions -contains $_.Extension.ToLowerInvariant())
        }
}
else {
    $files = @($item)
}

$rows = foreach ($f in $files) {
    $lines = 0
    try {
        $lines = ([IO.File]::ReadAllText($f.FullName) -split "`n").Count
    }
    catch {
        $lines = 0
    }
    [PSCustomObject]@{
        Path  = $f.FullName.Substring($root.Length).TrimStart("\", "/")
        Lines = $lines
        Test  = ($f.Name -match $testPattern) -or ($f.FullName -match $testPattern)
    }
}

$totalLoc = ($rows | Measure-Object -Property Lines -Sum).Sum
if ($null -eq $totalLoc) { $totalLoc = 0 }
$testCount = ($rows | Where-Object { $_.Test }).Count

Write-Output "| Metric | Value |"
Write-Output "|:---|---:|"
Write-Output "| Target | $root |"
Write-Output "| Code files scanned | $($rows.Count) |"
Write-Output "| Total LOC | $totalLoc |"
Write-Output "| Test files | $testCount |"
Write-Output ""
Write-Output "| Largest files | LOC |"
Write-Output "|:---|---:|"
$rows | Sort-Object Lines -Descending | Select-Object -First $Top | ForEach-Object {
    Write-Output "| $($_.Path) | $($_.Lines) |"
}

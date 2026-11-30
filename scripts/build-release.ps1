param(
    [string]$Version
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$srcDir = Join-Path $repoRoot "src"
$releaseDir = Join-Path $repoRoot "release"
$manifestPath = Join-Path $srcDir "manifest.json"

if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "Missing manifest: $manifestPath"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$manifestVersion = [string]$manifest.version
if ([string]::IsNullOrWhiteSpace($manifestVersion)) {
    throw "manifest.json has no version field"
}
if ($Version -and $Version -ne $manifestVersion) {
    throw "Requested version $Version does not match manifest version $manifestVersion"
}

$forbidden = @(
    'sk-[A-Za-z0-9]{20,}',
    'E:\\Graduation_Project',
    'C:\\Users\\',
    'TOKEN\s*=\s*"[a-f0-9]{16,}"'
)
$sourceFiles = Get-ChildItem -LiteralPath $srcDir -Recurse -File
foreach ($pattern in $forbidden) {
    $found = $sourceFiles |
        Select-String -Pattern $pattern -AllMatches
    if ($found) {
        $files = ($found | ForEach-Object { $_.Path } | Sort-Object -Unique) -join ", "
        throw "Potential private value matching '$pattern' found in: $files"
    }
}

New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
$outputPath = Join-Path $releaseDir "zotero-llm-assistant-$manifestVersion.xpi"
$tempZip = Join-Path $releaseDir ".zotero-llm-assistant-$manifestVersion.tmp.zip"
if (Test-Path -LiteralPath $tempZip) {
    Remove-Item -LiteralPath $tempZip -Force
}

Compress-Archive -Path (Join-Path $srcDir "*") -DestinationPath $tempZip -Force
Move-Item -LiteralPath $tempZip -Destination $outputPath -Force

Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::OpenRead($outputPath)
try {
    $entries = $archive.Entries.FullName
    foreach ($required in @("manifest.json", "bootstrap.js", "icon.png")) {
        if ($entries -notcontains $required) {
            throw "Built XPI is missing $required"
        }
    }
}
finally {
    $archive.Dispose()
}

Write-Host "Built $outputPath"

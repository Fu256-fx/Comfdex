import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const pack = String.raw`
param([string]$SourceDir, [string]$ZipPath, [ValidateSet('update', 'installer')][string]$Kind)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Get-Item -LiteralPath $SourceDir
$files = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$roots = @('plugin', 'desktop')
if ($Kind -eq 'installer') { $roots += 'guide' }
$required = @(
  'update-manifest.json',
  'plugin/Comfdex/manifest.json',
  'plugin/Comfdex/host.js',
  'plugin/Comfdex/webview/app.js',
  'plugin/Comfdex/updater/ComfdexUpdater.exe',
  'plugin/Comfdex/runtime/ComfdexSdpppRuntime.exe',
  'plugin/Comfdex/runtime/Microsoft.Web.WebView2.Core.dll',
  'plugin/Comfdex/runtime/Microsoft.Web.WebView2.WinForms.dll',
  'plugin/Comfdex/runtime/WebView2Loader.dll',
  'plugin/Comfdex/runtime/runtime.js',
  'desktop/Comfdex Desktop.exe',
  'desktop/resources/app.asar',
  'desktop/resources/comfdex-desktop.json',
  'desktop/resources/updater/ComfdexUpdater.exe'
)

function Add-Tree($zip, $directory, [string]$prefix) {
  if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw "Linked directory in package source: $($directory.FullName)"
  }
  # Use relative names from the tree itself. FullName can expand DOS aliases
  # even if SourceDir was passed in its original short-path spelling.
  foreach ($item in (Get-ChildItem -LiteralPath $directory.FullName -Force | Sort-Object Name)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "Linked item in package source: $($item.FullName)"
    }
    $relative = $prefix + $item.Name
    if ($item.PSIsContainer) {
      Add-Tree $zip $item ($relative + '/')
    } else {
      if (-not $files.Add($relative)) { throw "Duplicate package path: $relative" }
      $validRoot = $relative -ceq 'update-manifest.json' -or
        $relative.StartsWith('plugin/Comfdex/', [StringComparison]::Ordinal) -or
        $relative.StartsWith('desktop/', [StringComparison]::Ordinal) -or
        ($Kind -eq 'installer' -and $relative.StartsWith('guide/', [StringComparison]::Ordinal))
      if (-not $validRoot) { throw "Unexpected package path: $relative" }
      [IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip, $item.FullName, $relative, [IO.Compression.CompressionLevel]::Optimal
      ) | Out-Null
    }
  }
}

if (-not $root.PSIsContainer) { throw 'Package source must be a directory.' }
foreach ($name in $roots) {
  if (-not (Test-Path -LiteralPath (Join-Path $root.FullName $name) -PathType Container)) {
    throw "Missing package directory: $name"
  }
}
$stream = [IO.File]::Open($ZipPath, [IO.FileMode]::CreateNew)
try {
  $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
  try { Add-Tree $zip $root '' } finally { $zip.Dispose() }
} finally { $stream.Dispose() }

$archive = [IO.Compression.ZipFile]::OpenRead($ZipPath)
try {
  if ($archive.Entries.Count -ne $files.Count) { throw 'Archive entry count does not match the source.' }
  foreach ($name in $required) {
    $entry = $archive.GetEntry($name)
    if (-not $entry -or $entry.Length -eq 0) { throw "Missing required archive entry: $name" }
  }
  Write-Output $archive.Entries.Count
} finally { $archive.Dispose() }
`;

export async function packWindowsZip(source, output, kind) {
  const script = path.join(path.dirname(output), "pack-windows-zip.ps1");
  await writeFile(script, pack, "utf8");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, source, output, kind],
    { windowsHide: true },
  );
  const count = Number(stdout.trim());
  if (!Number.isInteger(count) || count < 1)
    throw new Error(`Invalid Windows ZIP entry count: ${stdout}`);
  return count;
}

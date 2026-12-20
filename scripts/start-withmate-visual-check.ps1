<#
.SYNOPSIS
分離された WithMate の描画確認環境をビルドして起動します。
.DESCRIPTION
Windows の Roaming AppData 配下にある WithMate-visual-check を使います。Reuse は既存のディレクトリを維持し、
通常のアプリ起動時に移行処理を適用します。Fresh は検証用ディレクトリを空にして起動します。
Copy はそのディレクトリを同じ Roaming AppData 配下の WithMate のスナップショットで置き換えます。
.PARAMETER DataMode
Reuse（既定）、Fresh、Copy のいずれかを指定します。Reuse には既存のディレクトリが必要です。
.PARAMETER ValidateOnly
選択したモードの条件確認とビルドを行います。プロセスの停止、ユーザーデータの準備、
Electron の起動は行いません。依存関係がインストールされる場合があります。
.PARAMETER RemoteDebuggingPort
分離されたアプリのブラウザー検査をループバック接続に限って有効にします。
空きポートを使うには 0 を指定します。通常の描画確認で起動する場合は、このパラメーターを省略します。
.EXAMPLE
.\scripts\start-withmate-visual-check.ps1 -DataMode Fresh
.EXAMPLE
.\scripts\start-withmate-visual-check.ps1 -DataMode Copy
#>
[CmdletBinding()]
param(
  [Parameter(Position = 0)]
  [string]$WorktreePath = (Get-Location).Path,

  [string]$ElectronPath,

  [ValidateSet("Copy", "Fresh", "Reuse")]
  [string]$DataMode = "Reuse",

  [switch]$ValidateOnly,

  [ValidateRange(0, 65535)]
  [Nullable[int]]$RemoteDebuggingPort = $null
)

$ErrorActionPreference = "Stop"
$VisualCheckProcessMarker = "--withmate-visual-check"

if (-not ("WithMate.VisualCheck.WindowsShell" -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace WithMate.VisualCheck {
  public static class WindowsShell {
    public static string GetRoamingAppDataPath() {
      return Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
    }

    [DllImport("shell32.dll", SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW(
      [MarshalAs(UnmanagedType.LPWStr)] string commandLine,
      out int argumentCount
    );

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);

    public static string[] Split(string commandLine) {
      IntPtr arguments = CommandLineToArgvW(commandLine, out int argumentCount);
      if (arguments == IntPtr.Zero) {
        throw new Win32Exception(Marshal.GetLastWin32Error());
      }

      try {
        string[] result = new string[argumentCount];
        for (int index = 0; index < argumentCount; index++) {
          IntPtr argument = Marshal.ReadIntPtr(arguments, index * IntPtr.Size);
          result[index] = Marshal.PtrToStringUni(argument);
        }
        return result;
      } finally {
        LocalFree(arguments);
      }
    }
  }
}
'@
}

function Resolve-FullPath {
  param([Parameter(Mandatory = $true)][string]$Path)

  return [System.IO.Path]::GetFullPath($Path)
}

function Enter-VisualCheckLifecycleLock {
  param(
    [Parameter(Mandatory = $true)][string]$LockPath,
    [Parameter(Mandatory = $true)][TimeSpan]$Timeout
  )

  $deadline = [DateTimeOffset]::UtcNow.Add($Timeout)
  while ($true) {
    try {
      return [System.IO.File]::Open(
        $LockPath,
        [System.IO.FileMode]::OpenOrCreate,
        [System.IO.FileAccess]::ReadWrite,
        [System.IO.FileShare]::None
      )
    } catch [System.IO.IOException] {
      if ([DateTimeOffset]::UtcNow -ge $deadline) {
        throw "Timed out waiting for another visual-check launch to finish"
      }
      Start-Sleep -Milliseconds 200
    }
  }
}

function Assert-NotReparsePoint {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Label
  )

  if (-not (Test-Path -LiteralPath $Path)) {
    return
  }
  $item = Get-Item -LiteralPath $Path -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "$Label must not be a junction or symbolic link: $Path"
  }
}

function Assert-VisualCheckUserData {
  param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
  )

  Assert-NotReparsePoint -Path $DestinationPath -Label "Visual-check userData"
  $destinationExists = Test-Path -LiteralPath $DestinationPath
  if ($destinationExists -and -not (Test-Path -LiteralPath $DestinationPath -PathType Container)) {
    throw "Visual-check userData must be a directory: $DestinationPath"
  }

  switch ($Mode) {
    "Copy" {
      Assert-NotReparsePoint -Path $SourcePath -Label "Source userData"
      if (-not (Test-Path -LiteralPath $SourcePath -PathType Container)) {
        throw "Source userData was not found: $SourcePath"
      }
    }
    "Reuse" {
      if (-not $destinationExists) {
        throw "Visual-check userData was not found. Choose -DataMode Fresh or -DataMode Copy for the first launch: $DestinationPath"
      }
    }
  }
}

function Get-RequiredElectronVersion {
  param([Parameter(Mandatory = $true)][string]$RepositoryPath)

  $lockPath = Join-Path $RepositoryPath "package-lock.json"
  if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
    throw "package-lock.json was not found in $RepositoryPath"
  }

  $lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json -AsHashtable
  $version = $lock["packages"]["node_modules/electron"]["version"]
  if ([string]::IsNullOrWhiteSpace($version)) {
    throw "Electron version was not found in package-lock.json"
  }

  return $version
}

function Get-WithMateWorktreePaths {
  param([Parameter(Mandatory = $true)][string]$RepositoryPath)

  $worktreeLines = & git.exe -C $RepositoryPath worktree list --porcelain
  if ($LASTEXITCODE -ne 0) {
    throw "Unable to list Git worktrees"
  }

  return @($worktreeLines | Where-Object {
    $_.StartsWith("worktree ", [System.StringComparison]::Ordinal)
  } | ForEach-Object {
    Resolve-FullPath $_.Substring("worktree ".Length)
  })
}

function Ensure-NpmDependencies {
  param(
    [Parameter(Mandatory = $true)][string]$RepositoryPath,
    [Parameter(Mandatory = $true)][string]$RequiredElectronVersion
  )

  $requiredPaths = @(
    "node_modules\.bin\tsc.cmd",
    "node_modules\.bin\tsx.cmd",
    "node_modules\.bin\vite.cmd",
    "node_modules\.bin\install-electron.cmd",
    "node_modules\electron\package.json"
  ) | ForEach-Object { Join-Path $RepositoryPath $_ }
  $electronPackagePath = Join-Path $RepositoryPath "node_modules\electron\package.json"
  $hasRequiredLayout = @($requiredPaths | Where-Object {
    -not (Test-Path -LiteralPath $_ -PathType Leaf)
  }).Count -eq 0
  $hasRequiredElectronVersion = $false
  if ($hasRequiredLayout) {
    $installedElectronVersion = (Get-Content -LiteralPath $electronPackagePath -Raw | ConvertFrom-Json).version
    $hasRequiredElectronVersion = $installedElectronVersion -eq $RequiredElectronVersion
  }

  if ($hasRequiredLayout -and $hasRequiredElectronVersion) {
    return
  }

  Write-Host "Installing npm dependencies..."
  Push-Location $RepositoryPath
  try {
    & npm.cmd ci
    if ($LASTEXITCODE -ne 0) {
      throw "npm ci failed"
    }
  } finally {
    Pop-Location
  }
}

function Get-ElectronExecutable {
  param(
    [Parameter(Mandatory = $true)][string]$RepositoryPath,
    [Parameter(Mandatory = $true)][string]$RequiredVersion,
    [string]$ExplicitPath,
    [switch]$AllowMissing
  )

  $candidatePaths = [System.Collections.Generic.List[string]]::new()
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    $candidatePaths.Add((Resolve-FullPath $ExplicitPath))
  }
  $candidatePaths.Add((Join-Path $RepositoryPath "node_modules\electron\dist\electron.exe"))

  foreach ($candidateRoot in Get-WithMateWorktreePaths -RepositoryPath $RepositoryPath) {
    $candidatePaths.Add((Join-Path $candidateRoot "node_modules\electron\dist\electron.exe"))
  }

  foreach ($candidatePath in $candidatePaths | Select-Object -Unique) {
    if (-not (Test-Path -LiteralPath $candidatePath -PathType Leaf)) {
      continue
    }

    $packagePath = Join-Path (Split-Path -Parent (Split-Path -Parent $candidatePath)) "package.json"
    if (-not (Test-Path -LiteralPath $packagePath -PathType Leaf)) {
      continue
    }

    $candidateVersion = (Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json).version
    if ($candidateVersion -eq $RequiredVersion) {
      return (Resolve-FullPath $candidatePath)
    }
  }

  if ($AllowMissing) {
    return $null
  }

  throw "Electron $RequiredVersion was not found in this or another WithMate worktree."
}

function Ensure-LocalElectronExecutable {
  param(
    [Parameter(Mandatory = $true)][string]$RepositoryPath,
    [Parameter(Mandatory = $true)][string]$RequiredVersion
  )

  $installerPath = Join-Path $RepositoryPath "node_modules\.bin\install-electron.cmd"
  if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
    throw "Electron $RequiredVersion installer was not found after npm dependency setup: $installerPath"
  }

  Write-Host "Ensuring Electron $RequiredVersion binary..."
  Push-Location $RepositoryPath
  try {
    & $installerPath --no
    if ($LASTEXITCODE -ne 0) {
      throw "Electron $RequiredVersion binary setup failed"
    }
  } finally {
    Pop-Location
  }
}

function Backup-SqliteDatabase {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
  )

  $backupScript = @'
const { DatabaseSync, backup } = require("node:sqlite");
(async () => {
  const database = new DatabaseSync(process.argv[1], { readOnly: true, timeout: 10000 });
  try {
    await backup(database, process.argv[2], { rate: 256, sleep: 0 });
  } finally {
    database.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
'@

  & node.exe --no-warnings -e $backupScript $SourcePath $DestinationPath
  if ($LASTEXITCODE -ne 0) {
    throw "SQLite backup failed: $SourcePath"
  }
}

function Recreate-VisualCheckUserData {
  param(
    [Parameter(Mandatory = $true)][string]$SourcePath,
    [Parameter(Mandatory = $true)][string]$DestinationPath
  )

  if (-not (Test-Path -LiteralPath $SourcePath -PathType Container)) {
    throw "Source userData was not found: $SourcePath"
  }

  $stagingPath = "$DestinationPath.copying-$PID"
  if (Test-Path -LiteralPath $stagingPath) {
    throw "Staging path already exists: $stagingPath"
  }

  New-Item -ItemType Directory -Path $stagingPath | Out-Null
  Write-Host "Copying userData to a staging directory..."

  $excludedFiles = @(
    "withmate*.db",
    "withmate*.db-wal",
    "withmate*.db-shm",
    "withmate.sqlite3",
    "withmate.sqlite3-wal",
    "withmate.sqlite3-shm",
    "withmate.sqlite",
    "withmate.sqlite-wal",
    "withmate.sqlite-shm",
    "lockfile",
    "DevToolsActivePort",
    "SingletonCookie",
    "SingletonLock",
    "SingletonSocket"
  )
  & robocopy.exe $SourcePath $stagingPath /E /XJ /COPY:DAT /DCOPY:DAT /R:2 /W:1 /MT:8 /NFL /NDL /NP /XF $excludedFiles
  $copyExitCode = $LASTEXITCODE
  if ($copyExitCode -ge 8) {
    throw "Robocopy failed with exit code $copyExitCode. Partial data remains at $stagingPath"
  }

  $databaseFiles = Get-ChildItem -LiteralPath $SourcePath -File | Where-Object {
    $_.Name -eq 'withmate.sqlite' -or $_.Name -match '^withmate(?:-v\d+)?\.(?:db|sqlite3)$'
  }
  foreach ($databaseFile in $databaseFiles) {
    Write-Host "Creating consistent SQLite snapshot: $($databaseFile.Name)"
    Backup-SqliteDatabase `
      -SourcePath $databaseFile.FullName `
      -DestinationPath (Join-Path $stagingPath $databaseFile.Name)
  }

  if (Test-Path -LiteralPath $DestinationPath) {
    Remove-Item -LiteralPath $DestinationPath -Recurse -Force
  }
  Move-Item -LiteralPath $stagingPath -Destination $DestinationPath
  Write-Host "Recreated visual-check userData: $DestinationPath"
}

function Get-CommandLineArguments {
  param([string]$CommandLine)

  if ([string]::IsNullOrWhiteSpace($CommandLine)) {
    return @()
  }

  return @([WithMate.VisualCheck.WindowsShell]::Split($CommandLine))
}

function Test-VisualCheckProcess {
  param(
    [Parameter(Mandatory = $true)]$Process,
    [Parameter(Mandatory = $true)][string[]]$KnownMainPaths,
    [Parameter(Mandatory = $true)][string]$ProcessMarker
  )

  if ($Process.Name -ne "electron.exe") {
    return $false
  }

  $arguments = @(Get-CommandLineArguments -CommandLine $Process.CommandLine)
  if (-not ($arguments -ccontains $ProcessMarker)) {
    return $false
  }

  return [bool]($KnownMainPaths | Where-Object {
    $knownMainPath = $_
    $arguments | Where-Object {
      $_.Equals($knownMainPath, [System.StringComparison]::OrdinalIgnoreCase)
    } | Select-Object -First 1
  } | Select-Object -First 1)
}

function Get-ProcessTreeIds {
  param([Parameter(Mandatory = $true)][int]$RootProcessId)

  $allProcesses = @(Get-CimInstance Win32_Process)
  $pending = [System.Collections.Generic.Queue[int]]::new()
  $orderedIds = [System.Collections.Generic.List[int]]::new()
  $pending.Enqueue($RootProcessId)
  while ($pending.Count -gt 0) {
    $currentId = $pending.Dequeue()
    $orderedIds.Add($currentId)
    foreach ($child in $allProcesses | Where-Object { $_.ParentProcessId -eq $currentId }) {
      $pending.Enqueue([int]$child.ProcessId)
    }
  }

  $result = $orderedIds.ToArray()
  [array]::Reverse($result)
  return $result
}

function Stop-ProcessTree {
  param([Parameter(Mandatory = $true)][int]$RootProcessId)

  foreach ($processId in Get-ProcessTreeIds -RootProcessId $RootProcessId) {
    Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
  }

  $deadline = [DateTimeOffset]::UtcNow.AddSeconds(10)
  while ((Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue) -and
    [DateTimeOffset]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
  }
  if (Get-Process -Id $RootProcessId -ErrorAction SilentlyContinue) {
    throw "Visual-check process did not stop: PID $RootProcessId"
  }
}

function Stop-ExistingVisualCheckProcess {
  param(
    [Parameter(Mandatory = $true)][string]$RepositoryPath,
    [Parameter(Mandatory = $true)][string]$UserDataPath,
    [Parameter(Mandatory = $true)][string]$ProcessMarker
  )

  $statePath = Join-Path $UserDataPath "visual-check-process.json"
  $knownMainPaths = @(Get-WithMateWorktreePaths -RepositoryPath $RepositoryPath | ForEach-Object {
    Resolve-FullPath (Join-Path $_ "dist-electron\src-electron\main.js")
  })
  $markedCandidates = @(Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
    Test-VisualCheckProcess `
      -Process $_ `
      -KnownMainPaths $knownMainPaths `
      -ProcessMarker $ProcessMarker
  })
  if ($markedCandidates.Count -gt 1) {
    $candidateIds = ($markedCandidates.ProcessId | Sort-Object) -join ", "
    throw "Multiple visual-check WithMate processes are running ($candidateIds). Close all but one manually."
  }
  $selectedProcess = $markedCandidates | Select-Object -First 1

  if ($selectedProcess) {
    Write-Host "Stopping previous visual-check WithMate: PID $($selectedProcess.ProcessId)"
    Stop-ProcessTree -RootProcessId ([int]$selectedProcess.ProcessId)
  }
  if (Test-Path -LiteralPath $statePath) {
    Remove-Item -LiteralPath $statePath -Force
  }

  $lockPath = Join-Path $UserDataPath "lockfile"
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds(10)
  while ((Test-Path -LiteralPath $lockPath) -and [DateTimeOffset]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
  }
  if (Test-Path -LiteralPath $lockPath) {
    throw "The visual-check userData remains locked, and no safely identifiable process can be stopped."
  }
}

$resolvedWorktreePath = Resolve-FullPath $WorktreePath
# 実環境に影響させず動作検証するため、検証先は Windows の Roaming AppData 配下に固定し、環境変数では変えない。
$roamingAppDataPath = [WithMate.VisualCheck.WindowsShell]::GetRoamingAppDataPath()
if (-not [System.IO.Path]::IsPathFullyQualified($roamingAppDataPath)) {
  throw "Unable to resolve the current Windows user's Roaming AppData folder."
}
$resolvedUserDataPath = Resolve-FullPath (Join-Path $roamingAppDataPath "WithMate-visual-check")
$resolvedSourceUserDataPath = Resolve-FullPath (Join-Path $roamingAppDataPath "WithMate")

if (-not (Test-Path -LiteralPath (Join-Path $resolvedWorktreePath "package.json") -PathType Leaf)) {
  throw "WorktreePath is not a WithMate repository: $resolvedWorktreePath"
}
$requiredElectronVersion = Get-RequiredElectronVersion -RepositoryPath $resolvedWorktreePath
$lifecycleLockPath = "$resolvedUserDataPath.lifecycle.lock"
$lifecycleLock = $null
try {
  $lifecycleLock = Enter-VisualCheckLifecycleLock `
    -LockPath $lifecycleLockPath `
    -Timeout ([TimeSpan]::FromMinutes(10))

  Assert-VisualCheckUserData `
    -Mode $DataMode `
    -SourcePath $resolvedSourceUserDataPath `
    -DestinationPath $resolvedUserDataPath

  Write-Host "Visual-check data mode: $DataMode ($resolvedUserDataPath)"
  if ($DataMode -eq "Copy") {
    Write-Host "Copy will replace existing visual-check data with a snapshot of $resolvedSourceUserDataPath"
  }

  Ensure-NpmDependencies `
    -RepositoryPath $resolvedWorktreePath `
    -RequiredElectronVersion $requiredElectronVersion

  if (-not [string]::IsNullOrWhiteSpace($ElectronPath)) {
    $resolvedElectronPath = Get-ElectronExecutable `
      -RepositoryPath $resolvedWorktreePath `
      -RequiredVersion $requiredElectronVersion `
      -ExplicitPath $ElectronPath
  } else {
    $resolvedElectronPath = Get-ElectronExecutable `
      -RepositoryPath $resolvedWorktreePath `
      -RequiredVersion $requiredElectronVersion `
      -AllowMissing
    if ([string]::IsNullOrWhiteSpace($resolvedElectronPath)) {
      Ensure-LocalElectronExecutable `
        -RepositoryPath $resolvedWorktreePath `
        -RequiredVersion $requiredElectronVersion
      $resolvedElectronPath = Get-ElectronExecutable `
        -RepositoryPath $resolvedWorktreePath `
        -RequiredVersion $requiredElectronVersion
    }
  }

  Write-Host "Building $resolvedWorktreePath"
  Push-Location $resolvedWorktreePath
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) {
      throw "WithMate build failed"
    }
  } finally {
    Pop-Location
  }

  $mainPath = Join-Path $resolvedWorktreePath "dist-electron\src-electron\main.js"
  if (-not (Test-Path -LiteralPath $mainPath -PathType Leaf)) {
    throw "Electron main build was not found: $mainPath"
  }

  if ($ValidateOnly) {
    [pscustomobject]@{
      WorktreePath = $resolvedWorktreePath
      UserDataPath = $resolvedUserDataPath
      DataMode = $DataMode
      ElectronPath = $resolvedElectronPath
      ElectronVersion = $requiredElectronVersion
      MainPath = $mainPath
      Ready = $true
    }
    return
  }

  # ビルド後、プロセスの停止やユーザーデータの変更に進む前に条件を再確認する。
  Assert-VisualCheckUserData `
    -Mode $DataMode `
    -SourcePath $resolvedSourceUserDataPath `
    -DestinationPath $resolvedUserDataPath

  Stop-ExistingVisualCheckProcess `
    -RepositoryPath $resolvedWorktreePath `
    -UserDataPath $resolvedUserDataPath `
    -ProcessMarker $VisualCheckProcessMarker

  switch ($DataMode) {
    "Copy" {
      Recreate-VisualCheckUserData `
        -SourcePath $resolvedSourceUserDataPath `
        -DestinationPath $resolvedUserDataPath
    }
    "Fresh" {
      if (Test-Path -LiteralPath $resolvedUserDataPath) {
        Remove-Item -LiteralPath $resolvedUserDataPath -Recurse -Force
      }
      New-Item -ItemType Directory -Path $resolvedUserDataPath | Out-Null
    }
  }

  $launchArguments = @($mainPath, $VisualCheckProcessMarker)
  if ($null -ne $RemoteDebuggingPort) {
    $launchArguments += "--remote-debugging-address=127.0.0.1"
    $launchArguments += "--remote-debugging-port=$RemoteDebuggingPort"
  }
  # 作成・再利用した検証先だけを子プロセスに渡し、呼び出し元の環境に残さない。
  $previousUserDataPath = $env:WITHMATE_USER_DATA_PATH
  $previousDevServerUrl = $env:VITE_DEV_SERVER_URL
  try {
    $env:WITHMATE_USER_DATA_PATH = $resolvedUserDataPath
    $env:VITE_DEV_SERVER_URL = $null
    $process = Start-Process `
      -FilePath $resolvedElectronPath `
      -ArgumentList $launchArguments `
      -WorkingDirectory $resolvedWorktreePath `
      -PassThru
  } finally {
    $env:WITHMATE_USER_DATA_PATH = $previousUserDataPath
    $env:VITE_DEV_SERVER_URL = $previousDevServerUrl
  }

  Start-Sleep -Seconds 3
  if (-not (Get-Process -Id $process.Id -ErrorAction SilentlyContinue)) {
    throw "WithMate exited during startup (PID $($process.Id))"
  }

  $processStatePath = Join-Path $resolvedUserDataPath "visual-check-process.json"
  @{
    schemaVersion = 1
    processId = $process.Id
    mainPath = $mainPath
    electronPath = $resolvedElectronPath
    marker = $VisualCheckProcessMarker
    launchedAt = [DateTimeOffset]::UtcNow.ToString("O")
  } | ConvertTo-Json | Set-Content -LiteralPath $processStatePath -Encoding utf8

  [pscustomobject]@{
    ProcessId = $process.Id
    WorktreePath = $resolvedWorktreePath
    UserDataPath = $resolvedUserDataPath
    DataMode = $DataMode
    ElectronPath = $resolvedElectronPath
    ElectronVersion = $requiredElectronVersion
  }
} finally {
  if ($null -ne $lifecycleLock) {
    $lifecycleLock.Dispose()
  }
}

# 只清理本模块登记的自产资产；不按目录名猜测归属。
$script:ArtifactUtf8 = [Text.UTF8Encoding]::new($false)
$script:PortableMembers = @('app', 'VideoCutTool.exe', 'VideoCutTool-cli.exe')
if (-not ('VctArtifactFile' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class VctArtifactFile {
  [StructLayout(LayoutKind.Sequential)] struct Info {
    public uint Attributes,CreationLow,CreationHigh,AccessLow,AccessHigh,WriteLow,WriteHigh,Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
  }
  [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle file,out Info info);
  public static string Identity(string path) {
    using(var file=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete)) {
      Info info; if(!GetFileInformationByHandle(file.SafeFileHandle,out info)) throw new System.ComponentModel.Win32Exception();
      return info.Volume.ToString("x8")+":"+info.IndexHigh.ToString("x8")+info.IndexLow.ToString("x8");
    }
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFile(string path, uint access, FileShare share, IntPtr security, FileMode mode, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder result, uint capacity, uint flags);
  static string FileSystemPath(string path) {
    if (!path.StartsWith(@"\\?\", StringComparison.Ordinal) && !path.StartsWith(@"\\.\", StringComparison.Ordinal)) return path;
    string name = path.Substring(4);
    if (name.StartsWith(@"UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + name.Substring(4);
    if (name.Length >= 3 && name[1] == ':' && name[2] == '\\') return name;
    throw new IOException("请使用盘符或 UNC 共享的文件路径：" + path);
  }
  // 输出或原候选可以不存在。通过最近的现存祖先识别短文件名和盘符别名。
  public static string FullPath(string path) {
    string full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(FileSystemPath(path)));
    if (!Directory.Exists(full) && !File.Exists(full)) {
      string parent = Path.GetDirectoryName(full);
      return parent == null ? full : Path.Combine(FullPath(parent), Path.GetFileName(full));
    }
    const uint backupSemantics = 0x02000000; // 允许打开目录句柄，只读取路径信息。
    using (var handle = CreateFile(full, 0, FileShare.ReadWrite | FileShare.Delete, IntPtr.Zero, FileMode.Open, backupSemantics, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new System.ComponentModel.Win32Exception();
      var result = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandle(handle, result, (uint)result.Capacity, 0);
      if (length == 0 || length >= result.Capacity) throw new System.ComponentModel.Win32Exception();
      return FileSystemPath(result.ToString());
    }
  }
  public static bool ContentEquals(Stream original, Stream packed) {
    var left = new byte[81920];
    var right = new byte[left.Length];
    int count;
    while ((count = original.Read(left, 0, left.Length)) > 0) {
      int filled = 0;
      while (filled < count) {
        int n = packed.Read(right, filled, count - filled);
        if (n == 0) return false;
        filled += n;
      }
      if (!left.AsSpan(0, count).SequenceEqual(right.AsSpan(0, count))) return false;
    }
    return packed.ReadByte() == -1;
  }
}
'@
}

function Get-ArtifactRegistryContext([string]$Temporary) {
  @{ Temporary=$Temporary; Registry=(Join-Path $Temporary '.artifact-maintenance') }
}
function Get-ArtifactContext([string]$Repository) {
  $repo = [IO.Path]::GetFullPath($Repository)
  $temporary = [IO.Path]::GetFullPath((Join-Path $repo '../videoCutTool_tmp'))
  $ctx = Get-ArtifactRegistryContext $temporary
  $ctx.Repository = $repo
  $ctx.Release = Join-Path $repo 'release'
  $ctx
}
function Assert-ArtifactPath([string]$Path, [string]$Root) {
  $target = [IO.Path]::GetFullPath($Path)
  $base = [IO.Path]::GetFullPath($Root).TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
  if (-not $target.StartsWith($base,[StringComparison]::OrdinalIgnoreCase)) { throw "产物路径越界：$target" }
  $current = $target
  while ($current) {
    if (Test-Path -LiteralPath $current) {
      $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "产物路径含链接：$current" }
    }
    $parent = [IO.Path]::GetDirectoryName($current)
    if ($parent -eq $current) { break }; $current = $parent
  }
  $target
}
function Test-ArtifactProtected([string]$Relative,[switch]$AllowMedia) {
  $parts = $Relative -split '[\\/]'
  foreach ($part in $parts) {
    if ($part -match '^(config\.json|workspace\.json|plans|datas|acceptance|screenshots|.*(?:result|report|walkthrough|验收|报告).*)$') { return $true }
  }
  return ($Relative -match '\.(md|html|png|jpg)$' -or (-not $AllowMedia -and $Relative -match '\.(mp4|mkv|flv|mov)$')) -and $Relative -notmatch '^(app|win-unpacked)[\\/]'
}
function Write-ArtifactJson([string]$Path, $Value) {
  $temporary = "$Path.$([guid]::NewGuid().ToString('N')).tmp"
  try { [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 12), $script:ArtifactUtf8); [IO.File]::Move($temporary,$Path,$true) }
  finally { if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force } }
}
function Use-ArtifactLock($Context, [scriptblock]$Work) {
  New-Item -ItemType Directory -Path $Context.Registry -Force | Out-Null
  $lock = Assert-ArtifactPath (Join-Path $Context.Registry 'maintenance.lock') $Context.Temporary
  try {
    # 始终持有排他读写句柄。打开并接管遗留锁是同一次操作。
    $handle = [IO.File]::Open($lock, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Delete)
  } catch [IO.IOException] {
    if (($_.Exception.GetBaseException().HResult -band 0xffff) -in @(32, 33, 303)) { throw '产物维护锁已被占用' }
    throw
  }
  $claimed = $false
  try {
    if ($handle.Length) {
      $reader = [IO.StreamReader]::new($handle, $script:ArtifactUtf8, $true, 1024, $true)
      try { $owner = $reader.ReadToEnd() | ConvertFrom-Json -ErrorAction Stop } finally { $reader.Dispose() }
      if (-not $owner.token -or -not $owner.pid -or (Get-Process -Id $owner.pid -ErrorAction SilentlyContinue)) { throw '产物维护锁已被占用，或归属不明' }
    }
    $claimed = $true
    $bytes = $script:ArtifactUtf8.GetBytes((@{pid=$PID;token=[guid]::NewGuid().ToString('N')} | ConvertTo-Json -Compress))
    $handle.Position = 0
    $handle.SetLength(0)
    $handle.Write($bytes)
    $handle.Flush()
    & $Work
  } finally {
    try { if ($claimed) { [IO.File]::Delete($lock) } } finally { $handle.Dispose() }
  }
}
function Get-ArtifactFiles([string]$Root, [string[]]$Members=@(),[switch]$AllowMedia) {
  $files = @{}
  $targets = if ($Members.Count) { @($Members | ForEach-Object { Join-Path $Root $_ }) } else { @($Root) }
  foreach ($target in $targets) {
    $items = @(Get-Item -LiteralPath $target -Force -ErrorAction Stop)
    if ($items[0].Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "产物含链接：$target" }
    if ($items[0].PSIsContainer) { $items = @(Get-ChildItem -LiteralPath $target -Recurse -Force -ErrorAction Stop) }
    foreach ($item in $items) {
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "产物含链接：$($item.FullName)" }
      if ($item.PSIsContainer) { continue }
      $relative = [IO.Path]::GetRelativePath($Root,$item.FullName)
      if (Test-ArtifactProtected $relative -AllowMedia:$AllowMedia) { throw "产物含受保护资料：$relative" }
      $item.Refresh()
      $files[$relative]=@{bytes=$item.Length;ticks=$item.LastWriteTimeUtc.Ticks;identity=[VctArtifactFile]::Identity($item.FullName)}
    }
  }
  $files
}
function Save-ArtifactRecord($Context,$Record) { Write-ArtifactJson (Join-Path $Context.Registry "$($Record.id).json") $Record }
function Read-ArtifactRecords($Context) {
  @(Get-ChildItem -LiteralPath $Context.Registry -File -Filter '*.json' | ForEach-Object {
    try { $record=[IO.File]::ReadAllText($_.FullName)|ConvertFrom-Json -AsHashtable; if ($record.version -ne 1 -or $_.BaseName -ne $record.id -or $record.id -notmatch '^[a-f0-9-]{36}$' -or $record.kind -notin @('candidate','release','current','verification')) { throw '登记不合法' }; $record }
    catch { Write-Warning "跳过损坏产物登记：$($_.Exception.Message)" }
  })
}
function Assert-ArtifactOutsideEvidence([string]$Path,[string[]]$EvidenceDirectories) {
  $target=[IO.Path]::GetFullPath($Path).TrimEnd('\','/')
  foreach($directory in $EvidenceDirectories){
    $evidence=[IO.Path]::GetFullPath($directory).TrimEnd('\','/')
    if($target.Equals($evidence,[StringComparison]::OrdinalIgnoreCase) -or $target.StartsWith($evidence+'\',[StringComparison]::OrdinalIgnoreCase) -or $evidence.StartsWith($target+'\',[StringComparison]::OrdinalIgnoreCase)){throw '回收范围与受保护验收目录重叠'}
  }
}
function Get-ArtifactEvidenceDirectories($Context,$Records) {
  # 已回收素材的登记也继续保护其验收目录；无法核对时停止清理。
  @($Records|Where-Object {$_.evidence}|ForEach-Object {Assert-ArtifactPath $_.evidence $Context.Temporary})
}
function Get-PortableProgramFiles($Files) {
  $program = @{}
  foreach ($name in $Files.Keys) {
    if ($name -in $script:PortableMembers -or $name -match '^app[\\/]') { $program[$name] = $Files[$name] }
  }
  $program
}
function Assert-ArtifactFilesMatch($Expected, $Actual, [switch]$SizeOnly) {
  foreach ($name in $Expected.Keys) {
    if (-not $Actual.ContainsKey($name)) { throw "产物缺少文件：$name" }
    $before = $Expected[$name]
    $now = $Actual[$name]
    if ($now.bytes -ne $before.bytes -or (-not $SizeOnly -and ($now.ticks -ne $before.ticks -or $now.identity -ne $before.identity))) {
      throw "产物文件已变化：$name"
    }
  }
  if ($Actual.Count -ne $Expected.Count) {
    $extra = $Actual.Keys | Where-Object { -not $Expected.ContainsKey($_) } | Select-Object -First 1
    throw "产物中有未登记的文件：$extra"
  }
}
function Assert-PortableSnapshot($Context,$Record,[string[]]$EvidenceDirectories) {
  $allowed=if($Record.kind -eq 'release'){$Context.Release}else{$Context.Temporary}
  $root=Assert-ArtifactPath $Record.root $allowed
  if($Record.kind -eq 'candidate' -and [IO.Path]::GetRelativePath($Context.Temporary,$root) -notmatch '^portable-[a-f0-9]{32}([\\/]previous)?$'){throw '候选根不合法'}
  if($Record.kind -eq 'release' -and [IO.Path]::GetDirectoryName($root) -ne $Context.Release){throw '发布根不合法'}
  Assert-ArtifactOutsideEvidence $root $EvidenceDirectories
  $actual=Get-ArtifactFiles $root
  foreach($required in @('VideoCutTool.exe','VideoCutTool-cli.exe','app/VideoCutTool.exe','app/resources/app.asar','app/resources/bin/ffmpeg.exe','app/resources/bin/ffprobe.exe')){
    $name=$required.Replace('/',[IO.Path]::DirectorySeparatorChar)
    if(-not $actual.ContainsKey($name) -or $actual[$name].bytes -le 0){throw "保留副本缺少有效文件：$name"}
  }
  Assert-ArtifactFilesMatch $Record.files $actual
  if($Record.kind -eq 'release'){
    if(-not $Record.zip -or -not $Record.zipStamp){throw '保留发布副本缺少 ZIP 登记'}
    $zip=Assert-ArtifactPath $Record.zip $Context.Release
    Assert-ArtifactOutsideEvidence $zip $EvidenceDirectories
    $item=Get-Item -LiteralPath $zip -ErrorAction Stop
    if($item.Length -ne $Record.zipStamp.bytes -or $item.LastWriteTimeUtc.Ticks -ne $Record.zipStamp.ticks -or [VctArtifactFile]::Identity($zip) -ne $Record.zipStamp.identity){throw '保留 ZIP 已变化'}
  }
}
function Get-PortableRetention($Context,$Records,[string]$Kind,[string[]]$EvidenceDirectories) {
  $count=0
  foreach($record in @($Records|Where-Object {$_.kind -eq $Kind -and $_.state -eq 'ready' -and -not $_.pinned}|Sort-Object created -Descending)){
    try{Assert-PortableSnapshot $Context $record $EvidenceDirectories}
    catch{Write-Warning "副本不计入可靠保留数量：$($record.root)：$($_.Exception.Message)";continue}
    $record
    if(++$count -eq 2){break}
  }
}
function Start-PortableArtifact([string]$Repository,[string]$Path) {
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $target=Assert-ArtifactPath $Path $ctx.Temporary
    Assert-ArtifactOutsideEvidence $target @(Get-ArtifactEvidenceDirectories $ctx @(Read-ArtifactRecords $ctx))
    if ([IO.Path]::GetFileName($target) -notmatch '^portable-[a-f0-9]{32}$') { throw '候选目录名称不合法' }
    if (Test-Path -LiteralPath $target) { throw '候选目录已存在，不得认领旧目录' }
    $expected=@{'VideoCutTool.exe'=$true;'VideoCutTool-cli.exe'=$true;'candidate.json'=$true;'builder-debug.yml'=$true;'builder-effective-config.yaml'=$true}
    $electron=Join-Path $ctx.Repository 'node_modules/electron/dist'
    foreach($prefix in @('app','win-unpacked')){
      if(Test-Path -LiteralPath $electron){foreach($file in @(Get-ChildItem -LiteralPath $electron -Recurse -File)){$expected[(Join-Path $prefix ([IO.Path]::GetRelativePath($electron,$file.FullName)))]=$true}}
      # electron-builder 将 Electron 原始 LICENSE 重命名后随包分发。
      foreach($name in @('LICENSE.electron.txt','resources/app.asar','resources/app.asar.unpacked/dist-electron/mp4-seek-worker.cjs','resources/bin/ffmpeg.exe','resources/bin/ffprobe.exe','VideoCutTool.exe')){$expected[(Join-Path $prefix $name)]=$true}
    }
    $record=@{version=1;id=[guid]::NewGuid().ToString();root=$target;kind='candidate';state='building';owner=$PID;created=[DateTime]::UtcNow.Ticks;files=@{};expected=$expected;pinned=$false}
    Save-ArtifactRecord $ctx $record
    New-Item -ItemType Directory -Path $target | Out-Null
    $record.id
  }
}
function Complete-PortableArtifact([string]$Repository,[string]$Id,[bool]$Succeeded) {
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $record=@(Read-ArtifactRecords $ctx | Where-Object id -EQ $Id)[0]
    if (-not $record -or $record.owner -ne $PID -or $record.state -ne 'building') { throw '候选归属或状态不匹配' }
    Assert-ArtifactPath $record.root $ctx.Temporary | Out-Null
    if ($Succeeded) {
      foreach ($name in @('VideoCutTool.exe','VideoCutTool-cli.exe','app/VideoCutTool.exe','app/resources/app.asar','app/resources/bin/ffmpeg.exe','app/resources/bin/ffprobe.exe')) { if (-not (Test-Path -LiteralPath (Join-Path $record.root $name) -PathType Leaf)) { throw "候选必要文件缺失：$name" } }
    }
    $record.files=Get-ArtifactFiles $record.root
    foreach($name in $record.files.Keys){if(-not $record.expected.ContainsKey($name)){throw "构建含事前未登记文件：$name"}}
    $record.state=if($Succeeded){'ready'}else{'failed'}; $record.verified=$Succeeded; $record.completed=[DateTime]::UtcNow.Ticks; $record.owner=0
    Save-ArtifactRecord $ctx $record
  }
}
function Register-CurrentPortable([string]$Repository,[string]$CandidateId,[string]$PreviousPath) {
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    Set-CurrentPortableRecord $ctx $CandidateId $PreviousPath
  }
}
# 调用方持有维护锁；构建脚本把文件切换和这里的登记作为一次操作。
function Set-CurrentPortableRecord($Context, [string]$CandidateId, [string]$PreviousPath) {
  $records = @(Read-ArtifactRecords $Context)
  $candidate = @($records | Where-Object id -EQ $CandidateId)[0]
  if (-not $candidate -or $candidate.kind -ne 'candidate' -or $candidate.state -ne 'ready' -or $candidate.verified -ne $true) { throw '候选尚未验证' }
  $files = Get-ArtifactFiles $Context.Release $script:PortableMembers
  # 同卷移动保留文件标识和修改时间，登记前仍应能与原候选逐项对应。
  Assert-ArtifactFilesMatch (Get-PortableProgramFiles $candidate.files) $files
  $saved = [Collections.Generic.List[hashtable]]::new()
  try {
    foreach ($old in @($records | Where-Object { $_.kind -eq 'current' -and $_.pinned -and $_.root -eq $Context.Release })) {
      $backup = @{} + $old
      $backup.root = Assert-ArtifactPath $PreviousPath $Context.Temporary
      $backup.kind = 'candidate'
      $backup.pinned = $false
      Save-ArtifactRecord $Context $backup
      $saved.Add($old)
    }
    $transferred = @{} + $candidate
    $transferred.state = 'transferred'
    Save-ArtifactRecord $Context $transferred
    $saved.Add($candidate)
    $new = @{version=1;id=[guid]::NewGuid().ToString();root=$Context.Release;kind='current';state='ready';owner=0;created=$candidate.created;completed=[DateTime]::UtcNow.Ticks;files=$files;pinned=$true;sourceId=$CandidateId}
    Save-ArtifactRecord $Context $new
  } catch {
    $reason = $_.Exception.Message
    foreach ($original in $saved) { Save-ArtifactRecord $Context $original }
    throw "正式版登记写入失败：$reason"
  }
}
function Install-PortableCandidate([string]$Repository, [string]$CandidateId) {
  $ctx = Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $records = @(Read-ArtifactRecords $ctx)
    $candidate = @($records | Where-Object id -EQ $CandidateId)[0]
    if ($candidate.kind -ne 'candidate' -or $candidate.state -ne 'ready' -or -not $candidate.verified) { throw "候选尚未就绪：$CandidateId" }
    Assert-PortableSnapshot $ctx $candidate @(Get-ArtifactEvidenceDirectories $ctx $records)
    $targetApp = Assert-ArtifactPath (Join-Path $ctx.Release 'app') $ctx.Release
    foreach ($name in @('workspace.json', 'config.json')) {
      $pointer = Join-Path $ctx.Release $name
      if (Test-Path -LiteralPath $pointer) {
        $data = [IO.File]::ReadAllText($pointer) | ConvertFrom-Json
        if ($data.dataDirectory) {
          $dataPath = [IO.Path]::GetFullPath($data.dataDirectory)
          if ($dataPath -eq $targetApp -or $dataPath.StartsWith($targetApp + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw "工作数据位于 app 内，替换前需将其迁出。候选包保留：$($candidate.root)"
          }
        }
      }
    }
    $launchers = @((Join-Path $ctx.Release 'VideoCutTool.exe'), (Join-Path $ctx.Release 'VideoCutTool-cli.exe'))
    $occupied = Get-Process -ErrorAction SilentlyContinue | Where-Object {
      try { $_.Path -and ($_.Path -in $launchers -or $_.Path.StartsWith($targetApp + '\', [StringComparison]::OrdinalIgnoreCase)) } catch { $false }
    }
    if ($occupied) { throw "旧版本正在运行。候选包保留：$($candidate.root)" }
    $backup = Assert-ArtifactPath (Join-Path $candidate.root 'previous') $candidate.root
    $null = [IO.Directory]::CreateDirectory($ctx.Release)
    New-Item -ItemType Directory -Path $backup -ErrorAction Stop | Out-Null
    $moves = [Collections.Generic.List[object]]::new()
    try {
      foreach ($name in $script:PortableMembers) {
        $from = Assert-ArtifactPath (Join-Path $ctx.Release $name) $ctx.Release
        if (Test-Path -LiteralPath $from) {
          $to = Assert-ArtifactPath (Join-Path $backup $name) $backup
          Move-Item -LiteralPath $from -Destination $to -ErrorAction Stop
          $moves.Add(@{ From=$from; To=$to })
        }
      }
      foreach ($name in $script:PortableMembers) {
        $from = Assert-ArtifactPath (Join-Path $candidate.root $name) $candidate.root
        $to = Assert-ArtifactPath (Join-Path $ctx.Release $name) $ctx.Release
        Move-Item -LiteralPath $from -Destination $to -ErrorAction Stop
        $moves.Add(@{ From=$from; To=$to })
      }
      Set-CurrentPortableRecord $ctx $CandidateId $backup
    } catch {
      $reason = $_.Exception.Message
      $moves.Reverse()
      foreach ($move in $moves) { Move-Item -LiteralPath $move.To -Destination $move.From -ErrorAction Stop }
      [IO.Directory]::Delete($backup, $false)
      throw "正式版切换失败，已回滚程序文件：$reason"
    }
    $backup
  }
}
function Register-PortableRelease([string]$Repository,[string]$CandidateId,[string]$Directory,[string]$Zip,[switch]$Verified,[switch]$Keep) {
  if (-not $Verified) { throw '仅允许登记已经完成实际验收的发布副本，需显式指定 -Verified' }
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $source=@(Read-ArtifactRecords $ctx | Where-Object {$_.id -eq $CandidateId -and $_.verified -eq $true -and $_.state -in @('ready','transferred','deleted') -and $_.kind -eq 'candidate'})[0]
    if (-not $source) { throw '关联的合格候选不存在' }
    $dir=Assert-ArtifactPath $Directory $ctx.Release; $zipPath=Assert-ArtifactPath $Zip $ctx.Release
    if ([IO.Path]::GetDirectoryName($dir) -ne $ctx.Release -or [IO.Path]::GetDirectoryName($zipPath) -ne $ctx.Release -or [IO.Path]::GetExtension($zipPath) -ne '.zip') { throw '发布副本必须直接位于 release 内' }
    $files=Get-ArtifactFiles $dir
    $expected=Get-PortableProgramFiles $source.files
    Assert-ArtifactFilesMatch $expected $files -SizeOnly
    $archive=[IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
      $entries=@($archive.Entries|Where-Object {$_.Name})
      if($entries.Count -ne $expected.Count){throw 'ZIP 条目与候选不一致'}
      $seen=@{}
      foreach($entry in $entries){$name=$entry.FullName.Replace('/',[IO.Path]::DirectorySeparatorChar);if($seen.ContainsKey($name) -or (Test-ArtifactProtected $name) -or -not $expected.ContainsKey($name) -or $entry.Length -ne $expected[$name].bytes){throw "ZIP 含未知、重复或不匹配条目：$name"};$seen[$name]=$true}
    } finally {$archive.Dispose()}
    if(@(Read-ArtifactRecords $ctx|Where-Object {$_.state -ne 'deleted' -and ($_.root -eq $dir -or $_.zip -eq $zipPath)}).Count){throw '该发布副本已经登记'}
    $record=@{version=1;id=[guid]::NewGuid().ToString();root=$dir;zip=$zipPath;zipStamp=@{bytes=(Get-Item -LiteralPath $zipPath).Length;ticks=(Get-Item -LiteralPath $zipPath).LastWriteTimeUtc.Ticks;identity=[VctArtifactFile]::Identity($zipPath)};kind='release';state='ready';owner=0;created=[DateTime]::UtcNow.Ticks;files=$files;pinned=[bool]$Keep;sourceId=$CandidateId}
    Save-ArtifactRecord $ctx $record
  }
}
function Resolve-PortableZipPath([string]$Path) {
  $absolute = [IO.Path]::GetFullPath($Path)
  $null = Assert-ArtifactPath $absolute ([IO.Path]::GetPathRoot($absolute))
  [VctArtifactFile]::FullPath($absolute)
}
function Get-PortableZipSource($Context, $Records, [string]$CandidatePath) {
  $candidates = @($Records | Where-Object { $_.kind -eq 'candidate' -and [VctArtifactFile]::FullPath($_.root) -eq $CandidatePath })
  if ($candidates.Count -ne 1 -or $candidates[0].verified -ne $true) { throw "找不到唯一的合格候选登记：$CandidatePath" }
  $candidate = $candidates[0]
  $program = Get-PortableProgramFiles $candidate.files
  $root = $CandidatePath
  if ($candidate.state -eq 'ready') {
    $snapshot = @{} + $candidate
    $snapshot.root = Resolve-PortableZipPath $candidate.root
    Assert-PortableSnapshot $Context $snapshot @(Get-ArtifactEvidenceDirectories $Context $Records)
  } elseif ($candidate.state -in @('transferred', 'deleted')) {
    $current = @($Records | Where-Object {
      $_.kind -eq 'current' -and $_.state -eq 'ready' -and $_.pinned -and $_.sourceId -eq $candidate.id
    })
    if ($current.Count -ne 1) { throw "当前正式版与指定候选来源不匹配：$($candidate.id)" }
    $installed = $current[0]
    $root = Resolve-PortableZipPath $installed.root
    $workspace = Get-ArtifactContext ([IO.Path]::GetDirectoryName($root))
    if ($workspace.Temporary -ne $Context.Temporary -or $workspace.Release -ne $root) { throw "正式目录与候选登记位置不匹配：$root" }
    $owners = @($Records | Where-Object { $_.kind -eq 'current' -and $_.state -eq 'ready' -and [VctArtifactFile]::FullPath($_.root) -eq $root })
    if ($owners.Count -ne 1) { throw "正式目录有多个就绪登记：$($installed.root)" }
    $null = Assert-ArtifactPath $root $workspace.Repository
    Assert-ArtifactFilesMatch $program $installed.files
    Assert-ArtifactFilesMatch $installed.files (Get-ArtifactFiles $root $script:PortableMembers)
    $program = $installed.files
  } else {
    throw "候选不能用于打包，当前登记状态为 $($candidate.state)：$CandidatePath"
  }
  [pscustomobject]@{ CandidateId=$candidate.id; Root=$root; Files=$program }
}

function Assert-PortableZipDestination([string]$Path, $Records) {
  $volume = [IO.Path]::GetPathRoot($Path)
  $Path = Assert-ArtifactPath $Path $volume
  if ($Path.Substring($volume.Length).Contains(':')) { throw "ZIP 目标必须是普通文件路径：$Path" }
  # 候选登记可能缺失或损坏。仅凭构建专用路径即可保护本工作区和其他工作区的候选。
  if ($Path -match '\\videoCutTool_tmp\\portable-[a-f0-9]{32}(?:\\|$)') {
    throw "ZIP 输出必须位于候选程序目录之外：$Path"
  }
  foreach ($record in $Records) {
    $roots = switch ($record.kind) {
      'candidate' { $record.root }
      'release' { $record.root }
      'current' { foreach ($member in $script:PortableMembers) { Join-Path $record.root $member } }
    }
    foreach ($root in $roots) {
      $protectedRoot = [VctArtifactFile]::FullPath($root)
      if ($Path -eq $protectedRoot -or $Path.StartsWith($protectedRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "ZIP 输出必须位于已登记的程序目录之外：$protectedRoot"
      }
    }
  }
}

function Assert-PortableZipContents([string]$Path, $Source) {
  $archive = [IO.Compression.ZipFile]::OpenRead($Path)
  try {
    if ($archive.Entries.Count -ne $Source.Files.Count) { throw 'ZIP 文件数与候选不一致' }
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($entry in $archive.Entries) {
      $name = $entry.FullName.Replace('/', '\')
      if (-not $seen.Add($name) -or -not $Source.Files.ContainsKey($name) -or $entry.Length -ne $Source.Files[$name].bytes) {
        throw "ZIP 文件条目与候选不一致：$name"
      }
      $original = [IO.File]::OpenRead((Join-Path $Source.Root $name))
      try {
        $packed = $entry.Open()
        try {
          if (-not [VctArtifactFile]::ContentEquals($original, $packed)) { throw "ZIP 文件内容与候选不一致：$name" }
        } finally { $packed.Dispose() }
      } finally { $original.Dispose() }
    }
  } finally { $archive.Dispose() }
}

function Export-PortableZip([string]$CandidatePath, [string]$ZipPath) {
  $candidateRoot = Resolve-PortableZipPath $CandidatePath
  $temporaryRoot = [IO.Path]::GetDirectoryName($candidateRoot)
  if ([IO.Path]::GetFileName($candidateRoot) -notmatch '^portable-[a-f0-9]{32}$' -or [IO.Path]::GetFileName($temporaryRoot) -ne 'videoCutTool_tmp') {
    throw "请指定构建时的原候选目录：$CandidatePath"
  }
  $ctx = Get-ArtifactRegistryContext $temporaryRoot
  $null = Assert-ArtifactPath $candidateRoot $ctx.Temporary
  $null = Assert-ArtifactPath $ctx.Registry $ctx.Temporary
  if (-not [IO.Directory]::Exists($ctx.Registry)) { throw "找不到构建时的产物登记目录：$($ctx.Registry)" }
  $target = Resolve-PortableZipPath $ZipPath
  if ([IO.Path]::GetExtension($target) -ne '.zip') { throw "请指定扩展名为 .zip 的目标文件：$target" }
  $directory = [IO.Path]::GetDirectoryName($target)
  $draft = Join-Path $directory ('.portable-' + [guid]::NewGuid().ToString('N') + '.partial')

  Use-ArtifactLock $ctx {
    $records = @(Read-ArtifactRecords $ctx)
    $source = Get-PortableZipSource $ctx $records $candidateRoot
    Assert-PortableZipDestination $target $records
    Assert-PortableZipDestination $draft $records
    if (Test-Path -LiteralPath $target) { throw "ZIP 目标已存在：$target" }
    $null = [IO.Directory]::CreateDirectory($directory)
    $stream = [IO.File]::Open($draft, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
      try {
        $archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
          foreach ($name in ($source.Files.Keys | Sort-Object)) {
            $file = Join-Path $source.Root $name
            $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $file, $name.Replace('\', '/'))
          }
        } finally { $archive.Dispose() }
      } finally { $stream.Dispose() }
      Assert-PortableZipContents $draft $source
      $confirmed = Get-PortableZipSource $ctx @(Read-ArtifactRecords $ctx) $candidateRoot
      if ($confirmed.CandidateId -ne $source.CandidateId -or $confirmed.Root -ne $source.Root) { throw '打包期间候选来源已变化' }
      Assert-ArtifactFilesMatch $source.Files $confirmed.Files
      [IO.File]::Move($draft, $target)
    } finally {
      if ([IO.File]::Exists($draft)) { [IO.File]::Delete($draft) }
    }
    [pscustomobject]@{ CandidateId=$source.CandidateId; Source=$source.Root; Zip=$target; FileCount=$source.Files.Count }
  }
}
function Register-VerificationArtifact([string]$Repository,[string]$Path,[string[]]$Files,[string]$EvidenceDirectory) {
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $target=Assert-ArtifactPath $Path $ctx.Temporary
    $evidence=Assert-ArtifactPath $EvidenceDirectory $ctx.Temporary
    if(-not (Test-Path -LiteralPath $evidence -PathType Container)){throw '验收证据必须先落盘到回收目录之外'}
    $evidenceDirectories=@(Get-ArtifactEvidenceDirectories $ctx @(Read-ArtifactRecords $ctx)) + @($evidence)
    Assert-ArtifactOutsideEvidence $target $evidenceDirectories
    if(Test-ArtifactProtected ([IO.Path]::GetRelativePath($ctx.Temporary,$target)) -AllowMedia){throw '验证回收目录位于受保护资料范围'}
    $snapshot=@{}
    foreach($relative in $Files){$file=Assert-ArtifactPath (Join-Path $target $relative) $target;if(Test-ArtifactProtected $relative -AllowMedia){throw "验证资料不可回收：$relative"};$item=Get-Item -LiteralPath $file;if($item.PSIsContainer){throw '验证素材必须逐文件登记'};$snapshot[$relative]=@{bytes=$item.Length;ticks=$item.LastWriteTimeUtc.Ticks;identity=[VctArtifactFile]::Identity($file)}}
    $record=@{version=1;id=[guid]::NewGuid().ToString();root=$target;kind='verification';state='ready';owner=0;created=[DateTime]::UtcNow.Ticks;files=$snapshot;pinned=$false;evidence=$evidence}
    Save-ArtifactRecord $ctx $record
  }
}
function Invoke-PortableArtifactCleanup([string]$Repository,[switch]$Apply,[DateTime]$Now=[DateTime]::UtcNow) {
  $ctx=Get-ArtifactContext $Repository
  Use-ArtifactLock $ctx {
    $records=@(Read-ArtifactRecords $ctx)
    $evidenceDirectories=@(Get-ArtifactEvidenceDirectories $ctx $records)
    $keepCandidates=@(Get-PortableRetention $ctx $records 'candidate' $evidenceDirectories)
    $keepReleases=@(Get-PortableRetention $ctx $records 'release' $evidenceDirectories)
    # 查询失败时整个执行停止，不能把未知占用解释为无人使用。
    $processes=@(Get-CimInstance Win32_Process -ErrorAction Stop)
    foreach($record in $records){
      if($record.pinned -or $record.kind -eq 'current' -or $record.state -eq 'deleted' -or $record.id -in $keepCandidates.id -or $record.id -in $keepReleases.id){continue}
      if($record.state -eq 'transferred'){continue}
      if($record.state -eq 'failed' -and $Now.Ticks - $record.completed -lt [TimeSpan]::FromHours(24).Ticks){continue}
      try{
        $allowed=if($record.kind -eq 'release'){$ctx.Release}else{$ctx.Temporary}
        $root=Assert-ArtifactPath $record.root $allowed
        if($record.kind -eq 'candidate' -and [IO.Path]::GetRelativePath($ctx.Temporary,$root) -notmatch '^portable-[a-f0-9]{32}([\\/]previous)?$'){throw '候选根不合法'}
        if($record.kind -eq 'release' -and [IO.Path]::GetDirectoryName($root) -ne $ctx.Release){throw '发布根不合法'}
        Assert-ArtifactOutsideEvidence $root $evidenceDirectories
        if($record.kind -eq 'verification' -and (Test-ArtifactProtected ([IO.Path]::GetRelativePath($ctx.Temporary,$root)) -AllowMedia)){throw '验证回收目录位于受保护资料范围'}
        if($record.zip){Assert-ArtifactOutsideEvidence $record.zip $evidenceDirectories}
        if($record.owner -and (Get-Process -Id $record.owner -ErrorAction SilentlyContinue)){throw '所属构建仍在运行'}
        foreach($proc in $processes){if(($proc.ExecutablePath -and $proc.ExecutablePath.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase)) -or ($proc.CommandLine -and $proc.CommandLine.Contains($root))){throw '产物仍被运行进程使用'}}
        $actual=if($record.state -eq 'deleting' -and -not (Test-Path -LiteralPath $root)){@{}}else{Get-ArtifactFiles $root -AllowMedia:($record.kind -eq 'verification')}
        if($record.state -eq 'building'){
          if($Now.Ticks-$record.created -lt [TimeSpan]::FromHours(24).Ticks){throw '异常候选尚在诊断保留期'}
          foreach($name in $actual.Keys){if(-not $record.expected -or -not $record.expected.ContainsKey($name)){throw '异常构建含未预先登记文件'}}
          $record.files=$actual;$record.state='failed';$record.completed=$record.created
          if($Apply){Save-ArtifactRecord $ctx $record}
        }
        if($record.state -ne 'deleting' -and $actual.Count -ne $record.files.Count){throw '产物条目有增减，跳过未知内容'}
        foreach($name in $actual.Keys){if(-not $record.files.ContainsKey($name) -or $actual[$name].bytes -ne $record.files[$name].bytes -or $actual[$name].ticks -ne $record.files[$name].ticks -or $actual[$name].identity -ne $record.files[$name].identity){throw "产物已变化：$name"}}
        if($record.zip){$zip=Assert-ArtifactPath $record.zip $ctx.Release;$item=Get-Item -LiteralPath $zip;if($item.Length -ne $record.zipStamp.bytes -or $item.LastWriteTimeUtc.Ticks -ne $record.zipStamp.ticks -or [VctArtifactFile]::Identity($zip) -ne $record.zipStamp.identity){throw 'ZIP 已变化'}}
        if($record.kind -in @('candidate','release') -and ($record.state -eq 'ready' -or ($record.state -eq 'deleting' -and $record.requiresRetainedCopies -ne $false))){
          $retained=if($record.kind -eq 'candidate'){@($keepCandidates)}else{@($keepReleases)}
          if(@($retained).Count -lt 2){throw '完整保留副本不足，暂缓淘汰旧包'}
          # 删除前再次核对保留副本，防止本轮核对后被外部移动或改写。
          foreach($copy in $retained){Assert-PortableSnapshot $ctx $copy $evidenceDirectories}
        }
        if(-not $Apply){[pscustomobject]@{Path=$root;Action='would-delete';Files=$actual.Count};continue}
        if($record.state -ne 'deleting'){$record.requiresRetainedCopies=($record.state -eq 'ready')}
        $record.state='deleting';Save-ArtifactRecord $ctx $record
        # 不递归删除目录：只删除逐项核对过的文件，新增文件会阻止目录移除。
        foreach($name in @($actual.Keys)){$file=Assert-ArtifactPath (Join-Path $root $name) $root;$item=Get-Item -LiteralPath $file;$item.Refresh();if($item.Length -ne $actual[$name].bytes -or $item.LastWriteTimeUtc.Ticks -ne $actual[$name].ticks -or [VctArtifactFile]::Identity($file) -ne $actual[$name].identity){throw '删除前文件发生变化'};Remove-Item -LiteralPath $file -Force -ErrorAction Stop}
        if(Test-Path -LiteralPath $root){
          foreach($dir in @(Get-ChildItem -LiteralPath $root -Directory -Recurse -Force|Sort-Object {$_.FullName.Length} -Descending)){Assert-ArtifactPath $dir.FullName $root|Out-Null;if(@(Get-ChildItem -LiteralPath $dir.FullName -Force).Count -eq 0){[IO.Directory]::Delete($dir.FullName,$false)}}
          if(@(Get-ChildItem -LiteralPath $root -Force).Count -ne 0){throw '仍有未知内容，保留目录'}
          [IO.Directory]::Delete($root,$false)
        }
        if($record.zip){$item=Get-Item -LiteralPath $zip;$item.Refresh();if($item.Length -ne $record.zipStamp.bytes -or $item.LastWriteTimeUtc.Ticks -ne $record.zipStamp.ticks -or [VctArtifactFile]::Identity($zip) -ne $record.zipStamp.identity){throw '删除前 ZIP 已变化'};Remove-Item -LiteralPath $zip -Force -ErrorAction Stop}
        $record.state='deleted';Save-ArtifactRecord $ctx $record
        [pscustomobject]@{Path=$root;Action='deleted';Files=$actual.Count}
      }catch{ $reason=$_.Exception.Message;if($Apply){$record.lastCleanupError=$reason;try{Save-ArtifactRecord $ctx $record}catch{Write-Warning '清理原因无法写回登记'}};[pscustomobject]@{Path=$record.root;Action='skip';Reason=$reason}}
    }
    # 程序和 previous 均已转移/淘汰后，收掉仍属本次构建的少量根元数据。
    foreach($record in @($records|Where-Object state -EQ 'transferred')){
      try{
        $root=Assert-ArtifactPath $record.root $ctx.Temporary
        Assert-ArtifactOutsideEvidence $root $evidenceDirectories
        if(-not (Test-Path -LiteralPath $root)){continue}
        $previous=Join-Path $root 'previous'
        if(Test-Path -LiteralPath $previous){Assert-ArtifactPath $previous $root|Out-Null;if(@(Get-ChildItem -LiteralPath $previous -Force).Count){continue}}
        $actual=Get-ArtifactFiles $root
        foreach($name in $actual.Keys){if($name -notin @('candidate.json','builder-debug.yml','builder-effective-config.yaml') -or -not $record.files.ContainsKey($name) -or $actual[$name].identity -ne $record.files[$name].identity -or $actual[$name].bytes -ne $record.files[$name].bytes -or $actual[$name].ticks -ne $record.files[$name].ticks){throw '已转移候选含新增或变化的内容'}}
        if(-not $Apply){[pscustomobject]@{Path=$root;Action='would-delete-metadata';Files=$actual.Count};continue}
        foreach($name in $actual.Keys){$file=Assert-ArtifactPath (Join-Path $root $name) $root;$item=Get-Item -LiteralPath $file;$item.Refresh();if([VctArtifactFile]::Identity($file) -ne $actual[$name].identity -or $item.Length -ne $actual[$name].bytes -or $item.LastWriteTimeUtc.Ticks -ne $actual[$name].ticks){throw '构建元数据身份已变化'};Remove-Item -LiteralPath $file -Force}
        if(Test-Path -LiteralPath $previous){[IO.Directory]::Delete($previous,$false)}
        if(@(Get-ChildItem -LiteralPath $root -Force).Count){throw '仍有未知目录，保留容器'}
        [IO.Directory]::Delete($root,$false);$record.state='deleted';Save-ArtifactRecord $ctx $record
      }catch{[pscustomobject]@{Path=$record.root;Action='skip';Reason=$_.Exception.Message}}
    }
  }
}

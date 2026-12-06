[CmdletBinding(DefaultParameterSetName='Build', PositionalBinding=$false)]
param(
  [Parameter(ParameterSetName='Build')][switch]$BuildOnly,
  [Parameter(Mandatory, ParameterSetName='Zip')][ValidateNotNullOrEmpty()][string]$ZipFromCandidate,
  [Parameter(Mandatory, ParameterSetName='Zip')][ValidateNotNullOrEmpty()][string]$ZipPath
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'portable-artifacts.ps1')
if ($PSCmdlet.ParameterSetName -eq 'Zip') {
  try {
    $inputPath = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($ZipFromCandidate)
    $outputPath = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($ZipPath)
    $result = Export-PortableZip -CandidatePath $inputPath -ZipPath $outputPath
    Write-Host "候选 $($result.CandidateId)，取源 $($result.Source)"
    Write-Host "已核对 $($result.FileCount) 个程序文件，ZIP 已生成：$($result.Zip)"
    exit 0
  } catch { Write-Error $_ -ErrorAction Continue; exit 1 }
}
$repoPath = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$tempRoot = [IO.Path]::GetFullPath((Join-Path $repoPath '../videoCutTool_tmp'))
$candidatePath = Join-Path $tempRoot ('portable-' + [guid]::NewGuid().ToString('N'))
$releasePath = Join-Path $repoPath 'release'
$artifactId = $null
$candidateCompleted = $false
function Clear-OldArtifacts {
  try { Invoke-PortableArtifactCleanup -Repository $repoPath -Apply | Out-Host }
  catch { Write-Warning "暂缓产物自动清理：$($_.Exception.Message)" }
}

function Assert-Within([string]$Target, [string]$Root) {
  $absolute = [IO.Path]::GetFullPath($Target)
  $parent = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
  if (-not $absolute.StartsWith($parent, [StringComparison]::OrdinalIgnoreCase)) { throw "路径不在本次构建范围：$absolute" }
}
function Require-File([string]$File) { if (-not (Test-Path -LiteralPath $File -PathType Leaf) -or (Get-Item -LiteralPath $File).Length -eq 0) { throw "候选包缺少有效文件：$File" } }

Push-Location $repoPath
try {
  Assert-Within $candidatePath $tempRoot
  Clear-OldArtifacts
  $artifactId = Start-PortableArtifact -Repository $repoPath -Path $candidatePath
  Write-Host '检查媒体工具和构建环境...'
  & node -e "require('./scripts/electron-builder.cjs')"
  if ($LASTEXITCODE -ne 0) { throw '媒体工具验证失败，旧便携版本保持原状' }
  & npm.cmd run build
  if ($LASTEXITCODE -ne 0) { throw '编译失败，旧便携版本保持原状' }
  & npx.cmd electron-builder --win dir --config scripts/electron-builder.cjs "--config.directories.output=$candidatePath"
  if ($LASTEXITCODE -ne 0) { throw '应用打包失败，旧便携版本保持原状' }
  $candidateApp = Join-Path $candidatePath 'app'
  $unpacked = Assert-ArtifactPath (Join-Path $candidatePath 'win-unpacked') $candidatePath
  $null = Assert-ArtifactPath $candidateApp $candidatePath
  Move-Item -LiteralPath $unpacked -Destination $candidateApp -ErrorAction Stop
  $compiler = @((Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), (Join-Path $env:WINDIR 'Microsoft.NET/Framework/v4.0.30319/csc.exe')) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $compiler) { $compiler = (Get-Command csc.exe -ErrorAction Stop).Source }
  $candidateLauncher = Join-Path $candidatePath 'VideoCutTool.exe'
  & $compiler /target:winexe /optimize+ "/out:$candidateLauncher" (Join-Path $PSScriptRoot 'launcher.cs')
  if ($LASTEXITCODE -ne 0) { throw '启动器编译失败，旧便携版本保持原状' }
  $candidateCli = Join-Path $candidatePath 'VideoCutTool-cli.exe'
  & $compiler /target:exe /optimize+ /reference:System.Web.Extensions.dll "/out:$candidateCli" (Join-Path $PSScriptRoot 'cli-launcher.cs')
  if ($LASTEXITCODE -ne 0) { throw 'CLI 启动器编译失败，旧便携版本保持原状' }
  Require-File $candidateCli
  Require-File (Join-Path $candidateApp 'resources/app.asar.unpacked/dist-electron/mp4-seek-worker.cjs')
  foreach ($file in @($candidateLauncher, (Join-Path $candidateApp 'VideoCutTool.exe'), (Join-Path $candidateApp 'resources/app.asar'), (Join-Path $candidateApp 'resources/bin/ffmpeg.exe'), (Join-Path $candidateApp 'resources/bin/ffprobe.exe'))) { Require-File $file }
  & node -e "const a=require('@electron/asar');const p=require('path');const f=a.listPackage(p.join(process.argv[1],'resources/app.asar'));for(const x of ['/dist/index.html','/dist-electron/main.js','/dist-electron/preload.cjs'])if(!f.some(y=>y.replaceAll(String.fromCharCode(92),'/')===x))throw Error('Missing '+x)" $candidateApp
  if ($LASTEXITCODE -ne 0) { throw '应用内容验证失败，旧便携版本保持原状' }
  foreach ($tool in @('ffmpeg', 'ffprobe')) {
    & (Join-Path $candidateApp "resources/bin/$tool.exe") -version | Select-Object -First 1
    if ($LASTEXITCODE -ne 0) { throw "包内 $tool 不可运行" }
  }
  [IO.File]::WriteAllText((Join-Path $candidatePath 'candidate.json'), (@{ path = $candidatePath; builtAt = [DateTime]::UtcNow.ToString('o'); buildOnly = [bool]$BuildOnly } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
  Complete-PortableArtifact -Repository $repoPath -Id $artifactId -Succeeded $true
  $candidateCompleted = $true
  if ($BuildOnly) { Clear-OldArtifacts; Write-Host "候选包验证通过，尚未替换发布目录：$candidatePath"; exit 0 }

  $backup = Install-PortableCandidate -Repository $repoPath -CandidateId $artifactId
  Clear-OldArtifacts
  Write-Host "便携包已更新：$(Join-Path $releasePath 'VideoCutTool.exe')"
  if ([IO.Directory]::Exists($backup) -and @(Get-ChildItem -LiteralPath $backup -Force).Count) { Write-Host "上一版保留在 $backup" }
} catch {
  if ($artifactId -and -not $candidateCompleted) { try { Complete-PortableArtifact -Repository $repoPath -Id $artifactId -Succeeded $false } catch { Write-Warning "失败候选登记未闭环，保留目录：$($_.Exception.Message)" } }
  Write-Error $_ -ErrorAction Continue; exit 1
}
finally { Pop-Location }

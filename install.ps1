#Requires -Version 7.0
<#
# ==============================================================================
#
#                    开发环境一键安装脚本 (Windows / install.ps1)
#
#   install.sh 的 Windows 对应物。读取 links.tsv 建立 NTFS 目录 junction
#   （部署用链接而不是复制，git pull 即更新），把 PowerShell 配置接入
#   $PROFILE（在 $PROFILE 处放一个只含接入块的存根，指向仓库里的
#   profile.ps1），生成本机专属文件（os.conf / identity.conf / local.conf /
#   local.ps1，与 install.sh 的 generate_local_files 对应），并安装
#   Maple Mono NF CN 字体与 Windows Terminal 配色片段。可重复运行（幂等）。
#
#   仅支持 Windows x64（PowerShell 7）；macOS / Linux 请使用 install.sh。
#   与 install.sh 的差异:
#     ▸ Windows 用 NTFS 目录 junction 代替软链——建 junction 不需要管理员
#       权限；junction 只能指向目录，所以本脚本只支持链接目录；
#     ▸ 在非 Windows 系统上，本脚本仅供测试使用：改用符号链接，
#       并按 windows 平台处理清单，安装类步骤一律不执行。
#
#   步骤全集（-Skip 的取值，大小写不敏感）:
#     profile, policy, mise, terminal, font, module, personal, tools, hook
#   全部步骤已实现: 链接（不占步骤名）、profile（$PROFILE 接入）、
#   personal（本机文件生成）、terminal（Windows Terminal 配色片段）、
#   font（Maple Mono NF CN 字体）、policy（执行策略）、mise（安装 mise）、
#   tools（mise 工具安装）、module（PSFzf 模块）、hook（安装后钩子）。
#
#   两种运行方式:
#     在克隆目录内运行:  pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1 [选项]
#     通过管道运行（不需要先克隆；等价于带 -Yes，需要已安装 git）:
#       irm https://<仓库地址>/install.ps1 | iex
#     管道模式下先把仓库克隆/更新到 <HOME>/.local/share/dev-config，再在子进程
#     里运行仓库里的 install.ps1（地址可用 -Repo 或环境变量 DEV_CONFIG_REPO 覆盖）。
#     管道模式无法传参数，要跳过步骤可用环境变量 DEV_CONFIG_SKIP（与 -Skip 等价）。
#
# ==============================================================================
#>

[CmdletBinding(PositionalBinding = $false)]
param(
    [Alias('Home')]
    [string]$TargetHome,      # 安装目标目录，默认 $HOME（测试用）
    [string[]]$Skip,          # 跳过的步骤（逗号分隔）
    [string[]]$Tools,         # 只安装列出的 mise 工具（逗号分隔），而不是配置里的全部
    [switch]$LinkOnly,        # 不联网、不安装任何东西
    [switch]$DryRun,          # 只打印将要做什么
    [switch]$Unlink,          # 撤销链接并恢复备份
    [switch]$Yes,             # 不提问（非交互模式）
    [string]$ProfilePath,     # $PROFILE 存根的位置（测试用）
    [string]$FontArchive,     # 用本地已有的字体包代替下载（测试用；仍然校验 SHA256）
    [string]$Repo,            # 管道模式下的仓库地址（也可用环境变量 DEV_CONFIG_REPO）
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest


## ☰ 常量与运行期状态
# 此部分定义脚本的可调常量，以及各选项对应的运行期状态变量。

# -Skip 可接受的步骤名全集（大小写不敏感）。名单在此定死，后续任务实现
# 各步骤时不应改变取值范围。
$script:AllSteps = @('profile', 'policy', 'mise', 'terminal', 'font', 'module', 'personal', 'tools', 'hook')
# -LinkOnly 等价于跳过的步骤：链接、$PROFILE 接入与本机文件生成仍然做。
# terminal（Windows Terminal 配色片段）本质是链接，-LinkOnly 也要建，故不在
# 此列；font 始终在此列（-LinkOnly 不联网、不安装任何东西，给了 -FontArchive
# 的本地字体包也一样跳过）。
$script:LinkOnlySteps = @('policy', 'mise', 'font', 'module', 'tools', 'hook')

# 管道模式（脚本文本被 iex 执行，或脚本不在仓库里被单独运行）先把仓库就位：
# 克隆到 <HOME>/.local/share/dev-config（与 install.sh 的 DEV_CONFIG_CLONE_DIR
# 一致），地址默认如下，可被环境变量 DEV_CONFIG_REPO 或 -Repo 覆盖（与
# install.sh 的 DEV_CONFIG_REPO_DEFAULT 一致）
$script:DevRepoDefault = 'https://github.com/dev-config/zsh.git'

# $PROFILE 存根里的接入块：从 # >>> dev-config >>> 到 # <<< dev-config <<<。
# 用单引号 here-string，内容里的 $、反引号都按字面进入存根。__DST__ 是
# 占位符，运行时替换为清单里 .config/powershell 行的目标路径（见
# Get-DevHookBlock）。换行符在写入时才决定（跟随所在文件）。
$script:ProfileHookStart = '# >>> dev-config >>>'
$script:ProfileHookEnd = '# <<< dev-config <<<'
$script:ProfileHookLines = @'
# >>> dev-config >>>
# 开发环境配置的接入点。真正的配置都在仓库的 .config/powershell 里，
# 要改配置请改仓库，不要改下面这几行。
# 重新接入或撤销：在仓库目录运行
#   pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Unlink]
$devConfigProfile = Join-Path $HOME '__DST__/profile.ps1'
if (Test-Path -LiteralPath $devConfigProfile) {
    . $devConfigProfile
} else {
    Write-Warning "未找到 $devConfigProfile，请在 dev-config 仓库目录重新运行 install.ps1"
}
Remove-Variable -Name devConfigProfile -ErrorAction SilentlyContinue
# <<< dev-config <<<
'@ -split '\r?\n'
# 从正文里去掉整个接入块的正则（连同它前面紧挨的那一个换行）
$hookStartEscaped = [regex]::Escape($script:ProfileHookStart)
$hookEndEscaped = [regex]::Escape($script:ProfileHookEnd)
$script:ProfileHookPattern = "(?s)\r?\n?$hookStartEscaped\r?\n.*?$hookEndEscaped\r?\n?"

# Maple Mono NF CN：版本、下载地址、SHA256（本地计算、GitHub 资产摘要、发布页的
# 校验文件三方一致）。升级字体时这三处一起改，并重新核对哈希和下面的文件名表。
$script:FontVersion = 'v7.9'
$script:FontArchiveName = 'MapleMono-NF-CN.zip'
$script:FontUrl = 'https://github.com/subframe7536/maple-font/releases/download/v7.9/MapleMono-NF-CN.zip'
$script:FontSha256 = 'af913b6322905348b3f50e4397fedc35b3a880db5effcce7969003051dcd3e94'
# 联网操作失败后的重试：数组长度是最多重试的次数，元素是每次重试前等待的
# 秒数。外部服务的偶发故障（例如 PowerShell Gallery 的 CDN 返回 HTTP 500）
# 不该让整个安装失败。
$script:RetryDelaysSeconds = @(3, 6)
# 压缩包里要安装的四个标准字重 -> 注册表里的值名（Windows 的约定：<字体全名> (TrueType)，
# Regular 这一面只用族名）
$script:FontFiles = [ordered]@{
    'MapleMono-NF-CN-Regular.ttf'    = 'Maple Mono NF CN (TrueType)'
    'MapleMono-NF-CN-Italic.ttf'     = 'Maple Mono NF CN Italic (TrueType)'
    'MapleMono-NF-CN-Bold.ttf'       = 'Maple Mono NF CN Bold (TrueType)'
    'MapleMono-NF-CN-BoldItalic.ttf' = 'Maple Mono NF CN Bold Italic (TrueType)'
}

# 命令行选项的原始值
$script:OptHome = $TargetHome
# -File 方式运行时 pwsh 不把 font,terminal 拆成数组，这里统一按逗号再拆一次，
# 让 -Skip font,terminal 在各种调用方式下都得到同样的数组（空元素留给 Main 校验）。
# 环境变量 DEV_CONFIG_SKIP（逗号分隔，与 -Skip 等价）里的步骤排在最前面：管道
# 模式（irm ... | iex）无法传参数，只能用它跳过步骤；两种来源合并后一起交给
# Main 做校验（空元素与未知值都报错）。
$script:OptSkip = @()
$devConfigSkipEnv = [Environment]::GetEnvironmentVariable('DEV_CONFIG_SKIP')
if (-not [string]::IsNullOrEmpty($devConfigSkipEnv)) {
    foreach ($s in ($devConfigSkipEnv -split ',')) {
        $script:OptSkip = $script:OptSkip + @($s)
    }
}
if ($null -ne $Skip) {
    foreach ($s in $Skip) {
        $script:OptSkip = $script:OptSkip + @($s -split ',')
    }
}
# -Tools 同 -Skip：按逗号再拆一次（空元素留给 Main 校验）
$script:OptTools = @()
if ($null -ne $Tools) {
    foreach ($t in $Tools) {
        $script:OptTools = $script:OptTools + @($t -split ',')
    }
}
$script:OptLinkOnly = [bool]$LinkOnly
$script:OptDryRun = [bool]$DryRun
$script:OptUnlink = [bool]$Unlink
$script:OptYes = [bool]$Yes
$script:OptProfilePath = $ProfilePath
$script:OptFontArchive = $FontArchive
$script:OptRepo = $Repo
$script:OptHelp = [bool]$Help

# 本次运行统一使用的备份时间戳（备份文件名形如 <原路径>.bak.<时间戳>）
$script:Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# 解析后的运行期状态
$script:DevStopped = $false   # 本脚本主动报错时置位，顶层 catch 据此决定输出格式
$script:DryRun = $script:OptDryRun
$script:RepoRoot = ''         # 仓库根目录
$script:InstallHome = ''      # 安装目标目录（绝对路径）
$script:SkipSteps = @{}       # 跳过的步骤集合（小写键），Main 里构建
# install.ps1 的安装类步骤只在 Windows 上真正执行（非 Windows 仅供测试）。
# Add-DevMise 里的平台判断读这个变量而不是直接读 $IsWindows，单元测试把它设
# 为 $true 即可在 Linux 容器里覆盖 Windows 分支；真实运行时等于 $IsWindows。
$script:DevIsWindowsTarget = $IsWindows
# 本次运行是否安装了 mise 或 mise 工具（决定小结里的 PATH 提示）
$script:MiseOrToolsInstalled = $false
# 没有装上的 mise 工具（每项「名字 版本」）；非空时小结里列出
$script:FailedTools = @()
# mise install 以非零退出码结束（即使列不出具体工具，最后也以退出码 1 结束）
$script:ToolsInstallFailed = $false

# links.tsv 解析结果与小结记录
$script:Linked = @()          # 已链接（目标）
$script:BackedUp = @()        # 已备份（目标 -> 备份）
$script:Generated = @()       # 已生成（本机文件与 $PROFILE 存根）


## ☰ 输出工具
# 正常信息走 stdout（Write-Output），警告走 stderr（Write-DevWarn，经
# [Console]::Error.WriteLine 写出；Write-Warning 实际落在 stdout，不用），
# 预演计划加 [dry-run] 前缀；输出保持纯文本（无颜色），方便测试与日志。
# 致命错误统一由 Write-DevFatal 抛出，顶层 catch 打印成一行并退出 1
# （管道模式里不能 exit，改为重新抛出）。

function Write-DevInfo {
    param([string]$Message)
    Write-Output $Message
}

function Write-DevPlan {
    param([string]$Message)
    Write-Output "[dry-run] $Message"
}

function Write-DevWarn {
    param([string]$Message)
    [Console]::Error.WriteLine("WARNING: $Message")
}

function Wait-DevRetry {
    # 有副作用的等待原语（单元测试里会被替身替换）。
    param([int]$Seconds)
    Start-Sleep -Seconds $Seconds
}

function Invoke-DevRetry {
    # 执行一个联网操作（ScriptBlock），失败时按 $script:RetryDelaysSeconds 有限
    # 次重试：操作抛出错误就等对应的秒数再试，次数用完仍失败则把最后一次的
    # 错误原样抛出。ScriptBlock 的输出原样返回。
    # 只包装联网的那一个动作：校验（例如字体包的 SHA256）在重试之外，校验
    # 失败不会被重试。
    param(
        [Parameter(Mandatory = $true)][scriptblock]$ScriptBlock,
        [Parameter(Mandatory = $true)][string]$Operation
    )
    $attempt = 0
    while ($true) {
        try {
            & $ScriptBlock
            return
        } catch {
            $retries = $script:RetryDelaysSeconds.Count
            if ($attempt -ge $retries) {
                throw
            }
            $delay = $script:RetryDelaysSeconds[$attempt]
            Write-DevWarn ('{0}失败，{1} 秒后重试（第 {2}/{3} 次）: {4}' -f $Operation, $delay, ($attempt + 1), $retries, $_.Exception.Message)
            Wait-DevRetry -Seconds $delay
            $attempt++
        }
    }
}

function Write-DevFatal {
    param([string]$Message)
    $script:DevStopped = $true
    throw "install.ps1: $Message"
}

function Show-DevUsage {
    Write-Output @'
用法: install.ps1 [选项]

一键安装本开发环境配置（Windows x64，PowerShell 7；macOS / Linux 请使用 install.sh）。
在克隆目录内运行:
  pwsh -NoProfile -ExecutionPolicy Bypass -File install.ps1 [选项]
通过管道运行（不需要先克隆；等价于带 -Yes，需要已安装 git）:
  irm https://<仓库地址>/install.ps1 | iex

选项（列表类参数用逗号分隔多个值，例如 -Skip font,terminal）:
  -Home <目录>         安装到指定目录而不是 $HOME（测试用）
  -Skip <列表>         跳过步骤（逗号分隔）: profile, policy, mise, terminal, font, module, personal, tools, hook
  -Tools <列表>        只安装列出的 mise 工具（逗号分隔），而不是配置里的全部
  -LinkOnly            只建链接（含 Windows Terminal 配色片段）、接入 $PROFILE、
                       生成本机文件；不联网、不安装任何东西
  -DryRun              只打印将要做什么，不改动任何文件
  -Unlink              撤销本脚本建立的链接和 $PROFILE 接入，并恢复备份
  -Yes                 不提问（非交互模式）
  -ProfilePath <文件>  $PROFILE 存根的位置（测试用）。默认: 给了 -Home 或当前
                       不是 Windows 系统时是 <HOME>\Documents\PowerShell\profile.ps1
                       （非 Windows 上按 $HOME 计算，仅供测试）；只有 Windows 上
                       不带 -Home 时才是 PowerShell 的 $PROFILE.CurrentUserAllHosts
  -FontArchive <zip>   用本地已有的字体包代替下载（测试用；仍然校验 SHA256）
  -Repo <地址>         管道模式下的仓库地址（也可用环境变量 DEV_CONFIG_REPO）
  -Help                打印本帮助

环境变量:
  DEV_CONFIG_REPO                   管道模式下的仓库地址（-Repo 优先）
  DEV_CONFIG_SKIP                   与 -Skip 等价（逗号分隔），与 -Skip 合并使用；
                                    管道模式（irm ... | iex）无法传参数，用它跳过步骤
  DEV_CONFIG_GIT_NAME / DEV_CONFIG_GIT_EMAIL
                       生成 identity.conf 时优先使用的 git 姓名与邮箱
'@
}


## ☰ 通用辅助函数
# 路径解析、链接操作等与具体安装步骤无关的小工具。

# 判断路径是否为绝对路径。只用 [IO.Path]::IsPathRooted 不够：它在 Linux 上
# 认不出 C:\x 这样的盘符路径，所以要连同盘符、正反斜杠开头一起判断。
function Test-DevAbsolutePath {
    param([string]$Path)
    [IO.Path]::IsPathRooted($Path) -or $Path -match '^[A-Za-z]:' -or $Path.StartsWith('\') -or $Path.StartsWith('/')
}

# 相对路径按当前目录转成绝对路径（路径不存在也可以）。
function ConvertTo-DevAbsolutePath {
    param([string]$Path)
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

# 用于比较的路径：绝对路径；Windows 上再把已经存在的路径展开成系统使用的
# 长路径名（8.3 短路径名 → 长名）。
# ▸ 原因: 同一个目录可以有多种写法。C:\Users\NAME~1\a 与 C:\Users\name\a
#   指向同一个目录，而 -Home 参数、$PSCommandPath、junction 记录下来的
#   目标各用一种写法。直接比较字符串会把同一个目录判成两个，让「安装
#   目标不能是仓库目录」「这个链接是不是本脚本建的」这类判断失效。
# ▸ 只用于比较；真正用来创建、移动、删除的路径仍用 ConvertTo-DevAbsolutePath。
#   （还没有展开的写法指向的是同一个目录，用它建链接、移动、删除同样有效。）
# ▸ 还不存在的路径保持原样（GetLongPathNameW 只认已经存在的路径）。
# ▸ 实现说明: GetLongPathNameW 需要的缓冲区长度可以先用空缓冲区问出来，
#   但「传 $null 缓冲区」的写法无法在非 Windows 环境实测，这里先给一个
#   4K 的缓冲区（远超一般路径长度），返回值是需要的长度、比缓冲区容量
#   大时按它重试一次；调用失败（返回 0）就退回未展开的绝对路径。
function Get-DevNormalizedPath {
    param([string]$Path)
    $full = ConvertTo-DevAbsolutePath -Path $Path
    if (-not $IsWindows -or -not (Test-Path -LiteralPath $full)) {
        return $full
    }
    if (-not ('DevConfig.NativePath' -as [type])) {
        Add-Type -Namespace DevConfig -Name NativePath -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern uint GetLongPathNameW(string lpszShortPath, System.Text.StringBuilder lpszLongPath, uint cchBuffer);
'@
    }
    $buffer = [System.Text.StringBuilder]::new(4096)
    $length = [DevConfig.NativePath]::GetLongPathNameW($full, $buffer, [uint32]$buffer.Capacity)
    if ($length -gt $buffer.Capacity) {
        # 需要的长度超过缓冲区（返回值含结尾的空字符）：按它重试一次
        $buffer = [System.Text.StringBuilder]::new([int]$length + 1)
        $length = [DevConfig.NativePath]::GetLongPathNameW($full, $buffer, [uint32]$buffer.Capacity)
    }
    if ($length -eq 0 -or $length -gt $buffer.Capacity) {
        return $full
    }
    return $buffer.ToString()
}

# 取路径对应的条目，不存在时返回 $null。
function Get-DevItem {
    param([string]$Path)
    Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
}

# 路径上是否存在任何条目（普通目录、文件、链接，含悬空链接）。
function Test-DevEntryPresent {
    param([string]$Path)
    $null -ne (Get-DevItem -Path $Path)
}

# 取链接指向的目标（绝对路径、去掉 \\?\ 前缀，再经 Get-DevNormalizedPath
# 展开成用于比较的形式）；不是链接或取不到目标时返回 $null。
function Get-DevLinkTarget {
    param([string]$Path)
    $item = Get-DevItem -Path $Path
    if ($null -eq $item) { return $null }
    if ([string]::IsNullOrEmpty($item.LinkType)) { return $null }
    if ([string]::IsNullOrEmpty($item.LinkTarget)) { return $null }
    Get-DevNormalizedPath -Path ([IO.Path]::GetFullPath(($item.LinkTarget -replace '^\\\\\?\\', '')))
}

# 建立链接：Windows 上建目录 junction，其它平台建符号链接（仅供测试）。
# 两个分支都要求父目录已存在。
function Add-DevLinkItem {
    param([string]$Source, [string]$Target)
    if ($IsWindows) {
        New-Item -ItemType Junction -Path $Target -Target $Source | Out-Null
    } else {
        New-Item -ItemType SymbolicLink -Path $Target -Target $Source | Out-Null
    }
}

# 只删除链接本身：Windows 上 [IO.Directory]::Delete(path, $false) 删除的是
# junction 本身，不会碰目标里的内容。任何地方都不要对链接使用
# Remove-Item -Recurse，那会穿过链接删掉仓库里的文件。
function Clear-DevLinkItem {
    param([string]$Target)
    if ($IsWindows) {
        [IO.Directory]::Delete($Target, $false)
    } else {
        Remove-Item -LiteralPath $Target -Force
    }
}

# 生成一个不冲突的备份路径：<原路径>.bak.<时间戳>，同一时间戳内重名追加 .1、.2 …
function Get-DevBackupPath {
    param([string]$Path)
    $base = "$Path.bak.$script:Stamp"
    $candidate = $base
    $n = 1
    while ($null -ne (Get-DevItem -Path $candidate)) {
        $candidate = "$base.$n"
        $n++
    }
    $candidate
}

# 取按名字排序最新的 <原路径>.bak.* 备份（备份文件名定长，名称序即时间序）；
# 没有时返回 $null。
function Get-DevLatestBackup {
    param([string]$Path)
    $parent = Split-Path -Parent $Path
    $prefix = (Split-Path -Leaf $Path) + '.bak.'
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) { return $null }
    $bakItems = @(
        Get-ChildItem -LiteralPath $parent -Force |
            Where-Object { $_.Name.StartsWith($prefix) } |
            Sort-Object -Property Name
    )
    if ($bakItems.Count -eq 0) { return $null }
    $bakItems[-1].FullName
}
# 注意：更旧的 <原路径>.bak.* 备份保留不动（删除备份不可逆，与 install.sh
# 的 --unlink 一致），不要在这里加清理逻辑。

# 读出文本文件并识别编码：带 UTF-8 BOM 或不带 BOM 的合法 UTF-8 才接受。
# 返回 @{ Body = 去掉开头 BOM 字符后的正文; HasBom = 是否带 BOM }；
# 字节不是合法 UTF-8 时返回 $null（内层是 DecoderFallbackException）。
# 注意 .NET 解码时把 BOM 字节变成字符串开头的 U+FEFF 字符，要自己去掉。
function Read-DevUtf8Text {
    param([string]$Path)
    $bytes = [IO.File]::ReadAllBytes($Path)
    $hasBom = $bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF
    try {
        $text = [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
    } catch {
        return $null
    }
    if ($hasBom) {
        $text = $text.Substring(1)
    }
    return @{ Body = $text; HasBom = $hasBom }
}


## ☰ 读取链接清单
# 逐行解析 links.tsv（源路径 <TAB> 目标路径 <TAB> 平台），先收集、校验，
# 再逐条执行，保证 dry-run 打印的计划与真实执行一致。
# 报错里的行号是文件里的物理行号（含注释行和空行）。

function Import-DevManifest {
    # -All：-Unlink 模式收集所有行，不按平台过滤，也不检查源路径是否存在
    param([switch]$All)

    $manifestPath = Join-Path $script:RepoRoot 'links.tsv'
    $lines = [IO.File]::ReadAllLines($manifestPath)
    $rows = @()
    $seenTargets = @{}
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $lineNo = $i + 1
        # 按 Tab 拆字段；去掉每个字段末尾可能存在的 \r（文件在 Windows 编辑器里
        # 被改过时）；第一个字段再去掉开头的空白（缩进后写的注释行、只含空白
        # 的行同样按注释/空行跳过）
        $fields = $lines[$i] -split "`t"
        for ($f = 0; $f -lt $fields.Count; $f++) {
            $fields[$f] = $fields[$f].TrimEnd("`r")
        }
        $fSrc = $fields[0].TrimStart(' ', "`t")
        if ($fSrc -eq '' -or $fSrc.StartsWith('#')) {
            continue
        }

        # 逐行校验源/目标路径（建链接与 -Unlink 两种模式都要）；
        # 校验在收集阶段全部完成，任何一行不合格都不会建出任何链接
        if ($fields.Count -gt 3) {
            Write-DevFatal "links.tsv 第 $lineNo 行: 字段数应为 2 或 3，实际 $($fields.Count)"
        }
        if ($fSrc -eq '') {
            Write-DevFatal "links.tsv 第 $lineNo 行: 源路径为空"
        }
        if (Test-DevAbsolutePath -Path $fSrc) {
            Write-DevFatal "links.tsv 第 $lineNo 行: 源路径必须是相对路径: $fSrc"
        }
        $fDst = ''
        if ($fields.Count -ge 2) {
            $fDst = $fields[1]
        }
        if ($fDst -eq '') {
            Write-DevFatal "links.tsv 第 $lineNo 行: 目标路径为空"
        }
        if (Test-DevAbsolutePath -Path $fDst) {
            Write-DevFatal "links.tsv 第 $lineNo 行: 目标路径必须是相对路径: $fDst"
        }
        if (($fDst -split '[/\\]') -contains '..') {
            Write-DevFatal "links.tsv 第 $lineNo 行: 目标路径不允许包含 ..: $fDst"
        }

        # 平台列：按逗号拆开、每项去空白；空表示全部平台
        $platforms = @()
        if ($fields.Count -ge 3 -and $fields[2] -ne '') {
            $platforms = @($fields[2] -split ',' | ForEach-Object { $_.Trim() })
        }

        # -Unlink 模式收集所有行；其余模式按平台过滤并校验源路径。
        # install.ps1 永远按 windows 平台处理。
        if (-not $All) {
            $selected = $platforms.Count -eq 0 -or $platforms -contains 'all' -or $platforms -contains 'windows'
            if (-not $selected) {
                continue
            }
            # 目标路径不能是仓库目录本身或它的上级目录：否则建链接会把整个
            # 仓库改名备份、在原位留下悬空链接。必须发生在任何链接被建立
            # 之前（这里还在收集阶段，校验不过就不会建出任何链接）。
            # $dstAbs 只用于与 $script:RepoRoot 比较，按比较用的形式展开。
            $sep = [IO.Path]::DirectorySeparatorChar
            $dstAbs = Get-DevNormalizedPath -Path (Join-Path $script:InstallHome $fDst.Replace('/', $sep))
            if ($dstAbs -eq $script:RepoRoot -or $script:RepoRoot.StartsWith($dstAbs + $sep, [StringComparison]::OrdinalIgnoreCase)) {
                Write-DevFatal "links.tsv 第 $lineNo 行: 目标路径不能是仓库目录本身或它的上级目录: $fDst"
            }
            $srcPath = Join-Path $script:RepoRoot $fSrc
            if (-not (Test-Path -LiteralPath $srcPath)) {
                Write-DevFatal "links.tsv 第 $lineNo 行: 仓库内源路径不存在: $fSrc"
            }
            $srcItem = Get-Item -LiteralPath $srcPath -Force
            if (-not $srcItem.PSIsContainer) {
                Write-DevFatal "links.tsv 第 $lineNo 行: install.ps1 只支持链接目录，不能链接单个文件: $fSrc"
            }
        }

        if ($seenTargets.ContainsKey($fDst)) {
            Write-DevFatal "links.tsv 第 $lineNo 行: 目标路径重复: $fDst"
        }
        $seenTargets[$fDst] = $true

        $rows = $rows + [pscustomobject]@{ Line = $lineNo; Src = $fSrc; Dst = $fDst; Platforms = $platforms }
    }
    $rows
}


## ☰ 建立链接
# 对清单的每一行：目标已指向该源就跳过；目标位置已有任何东西就先备份；
# 再建链接。先判断要不要备份、要不要建父目录，再动手，保证 dry-run
# 打印的计划和真实执行一致。

function Add-DevLink {
    # TargetHome：目标路径的基准目录，默认 $script:InstallHome。Windows Terminal
    # 配色片段要链到 LocalAppData 而不是 $HOME，Add-DevTerminal 传 -TargetHome 覆盖。
    param(
        [pscustomobject]$Row,
        [string]$TargetHome = $script:InstallHome
    )

    # 源与目标的绝对路径（目标路径里的 / 统一换成本平台的目录分隔符）。
    # $sourceAbs 既要与链接记录的目标比较，也要在新建链接时作为目标使用，
    # 用比较用的形式（长路径名）保证两种写法指向同一个目录时判断一致。
    $sourceAbs = Get-DevNormalizedPath -Path (Join-Path $script:RepoRoot $Row.Src)
    $dstNative = $Row.Dst.Replace('/', [IO.Path]::DirectorySeparatorChar)
    $target = ConvertTo-DevAbsolutePath -Path (Join-Path $TargetHome $dstNative)

    # 目标已经是指向该源的链接：幂等，跳过（-eq 本来就不区分大小写）
    $current = Get-DevLinkTarget -Path $target
    if ($null -ne $current -and $current -eq $sourceAbs) {
        Write-DevInfo "已链接，跳过: $target"
        return
    }

    # 先判断要不要备份，再动手
    $needBackup = $false
    $backup = ''
    if (Test-DevEntryPresent -Path $target) {
        $needBackup = $true
        $backup = Get-DevBackupPath -Path $target
    }
    $parent = Split-Path -Parent $target
    $parentExists = Test-Path -LiteralPath $parent -PathType Container

    if ($script:DryRun) {
        # 只打印计划，不创建任何目录
        if (-not $parentExists) {
            Write-DevPlan ('mkdir "{0}"' -f $parent)
        }
        if ($needBackup) {
            Write-DevPlan ('mv "{0}" "{1}"' -f $target, $backup)
        }
        Write-DevPlan ('ln "{0}" -> "{1}"' -f $sourceAbs, $target)
        $script:Linked += $target
        return
    }

    if (-not $parentExists) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    if ($needBackup) {
        Move-Item -LiteralPath $target -Destination $backup
        $script:BackedUp += "$target -> $backup"
        Write-DevInfo "已备份: $target -> $backup"
    }
    Add-DevLinkItem -Source $sourceAbs -Target $target
    $script:Linked += $target
    Write-DevInfo "已链接: $target"
}


## ☰ 撤销链接（-Unlink）
# 遍历 links.tsv 的所有行（不看平台）：删除指向仓库对应源的链接（只删链接
# 本身），再把按名字排序最新的 .bak.* 备份改名回原位置。每次只恢复最新的
# 一个备份，更旧的备份保留不动（删除备份不可逆，与 install.sh 一致）。
# 安装脚本生成的本机文件保留不动。

function Remove-DevLink {
    # SupportsShouldProcess：Remove 动词按约定应支持 ShouldProcess（本脚本
    # 内部调用从不传 -WhatIf/-Confirm，行为不变）
    # TargetHome：目标路径的基准目录，默认 $script:InstallHome（配色片段见上）。
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [pscustomobject[]]$Rows,
        [string]$TargetHome = $script:InstallHome
    )

    foreach ($row in $Rows) {
        # $sourceAbs 只用于与链接记录的目标比较，按比较用的形式展开
        # （junction 记录的是系统使用的长路径名，RepoRoot 可能是 8.3 短路径写法）
        $sourceAbs = Get-DevNormalizedPath -Path (Join-Path $script:RepoRoot $row.Src)
        $dstNative = $row.Dst.Replace('/', [IO.Path]::DirectorySeparatorChar)
        $target = ConvertTo-DevAbsolutePath -Path (Join-Path $TargetHome $dstNative)
        $removed = $false

        $current = Get-DevLinkTarget -Path $target
        if ($null -ne $current -and $current -eq $sourceAbs) {
            if ($script:DryRun) {
                Write-DevPlan ('rm "{0}"' -f $target)
            } else {
                Clear-DevLinkItem -Target $target
                Write-DevInfo "已撤销链接: $target"
            }
            $removed = $true
        }

        # 删除了本脚本的链接、或目标位置已空时，恢复最新备份；别的情况不动
        if ($removed -or (-not (Test-DevEntryPresent -Path $target))) {
            $latest = Get-DevLatestBackup -Path $target
            if ($null -ne $latest) {
                if ($script:DryRun) {
                    Write-DevPlan ('mv "{0}" "{1}"' -f $latest, $target)
                } else {
                    Move-Item -LiteralPath $latest -Destination $target
                    # 每次只恢复最新的一个备份，更旧的备份保留不动（删除备份
                    # 不可逆，与 install.sh 一致）
                    Write-DevInfo "已恢复备份: $latest -> $target"
                }
            }
        }
    }

    Write-DevInfo '撤销完成：链接已移除，备份（如有）已恢复。'
}


## ☰ $PROFILE 接入
# 在 $PROFILE 处放一个存根，存根里只有「接入块」（# >>> dev-config >>> 到
# # <<< dev-config <<<），块里点号加载仓库里的 .config/powershell/profile.ps1。
# -Unlink 模式把接入块从存根里去掉，并视情况用备份恢复原始内容。

function Test-DevStepSkipped {
    # 某步骤是否被 -Skip / -LinkOnly 跳过（大小写不敏感）。
    # 用法: Test-DevStepSkipped -Step personal
    param([string]$Step)
    $script:SkipSteps.ContainsKey($Step.ToLowerInvariant())
}

function Get-DevProfilePath {
    # $PROFILE 存根的位置，按顺序:
    #   1. 给了 -ProfilePath -> 转成绝对路径；
    #   2. 给了 -Home，或当前不是 Windows -> <HOME 参数或 $HOME>\Documents\PowerShell\profile.ps1。
    #      install.ps1 在非 Windows 上仅供测试，存根位置一律按 Windows 的布局来：
    #      Linux 上 $PROFILE.CurrentUserAllHosts 是 <HOME>/.config/powershell/
    #      profile.ps1，恰好是清单里 .config/powershell 行的链接目标，落到那里
    #      会把接入块写进仓库自己的 profile.ps1；
    #   3. 只有 Windows 上不带 -Home 时 -> PowerShell 的 $PROFILE.CurrentUserAllHosts。
    if (-not [string]::IsNullOrEmpty($script:OptProfilePath)) {
        return ConvertTo-DevAbsolutePath -Path $script:OptProfilePath
    }
    if (-not [string]::IsNullOrEmpty($script:OptHome) -or -not $IsWindows) {
        $base = if (-not [string]::IsNullOrEmpty($script:OptHome)) { $script:InstallHome } else { $HOME }
        $documents = Join-Path $base 'Documents'
        $powerShellDir = Join-Path $documents 'PowerShell'
        return Join-Path $powerShellDir 'profile.ps1'
    }
    return $PROFILE.CurrentUserAllHosts
}

function Get-DevHookBlock {
    # 接入块的各行：把 __DST__ 占位符替换为清单里的目标路径（保持清单里的
    # / 写法，PowerShell 在 Windows 上也认；路径里的单引号写成两个单引号）。
    param([string]$Dst)
    $dstEscaped = $Dst.Replace("'", "''")
    foreach ($line in $script:ProfileHookLines) {
        $line.Replace('__DST__', $dstEscaped)
    }
}

function Add-DevProfileHook {
    # 把接入块写进 $PROFILE 存根。存根不存在就创建（只有接入块的内容）；
    # 已存在且是 UTF-8 就在末尾追加（先备份）；已接入过就跳过；编码无法
    # 识别时报致命错误，绝不改动。
    param([pscustomobject[]]$Rows)

    $row = $Rows | Where-Object { $_.Src -eq '.config/powershell' } | Select-Object -First 1
    if ($null -eq $row) {
        Write-DevWarn '清单里没有适用于 windows 的 .config/powershell，跳过 $PROFILE 接入'
        return
    }
    $blockLines = Get-DevHookBlock -Dst $row.Dst
    $stubPath = Get-DevProfilePath

    # 存根不存在：写入只有接入块的内容（UTF-8 带 BOM）
    if (-not (Test-DevEntryPresent -Path $stubPath)) {
        if ($script:DryRun) {
            Write-DevPlan ('写入 "{0}"' -f $stubPath)
            return
        }
        $parent = Split-Path -Parent $stubPath
        if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        $blockText = $blockLines -join [Environment]::NewLine
        [IO.File]::WriteAllText($stubPath, $blockText, [Text.UTF8Encoding]::new($true))
        $script:Generated += $stubPath
        Write-DevInfo ('已接入 $PROFILE: {0}' -f $stubPath)
        return
    }

    # 存根已存在：先确认编码，不是合法 UTF-8 就报错退出，绝不改动
    $read = Read-DevUtf8Text -Path $stubPath
    if ($null -eq $read) {
        Write-DevFatal ('无法识别 {0} 的编码（不是 UTF-8），为避免改坏没有改动它。请先把它另存为 UTF-8 后重新运行' -f $stubPath)
        return
    }
    # 已经接入过：跳过（幂等）
    if ($read.Body.Contains($script:ProfileHookStart)) {
        Write-DevInfo ('已接入，跳过: {0}' -f $stubPath)
        return
    }

    # 在用户自己的配置之后追加：换行跟随原文件，块与原内容之间保证一个空行
    $nl = if ($read.Body.Contains("`r`n")) { "`r`n" } else { "`n" }
    $separator = if ($read.Body.EndsWith("`n")) { $nl } else { "$nl$nl" }
    $newText = $read.Body + $separator + ($blockLines -join $nl)

    if ($script:DryRun) {
        $backup = Get-DevBackupPath -Path $stubPath
        Write-DevPlan ('追加到 "{0}"（先备份到 "{1}"）' -f $stubPath, $backup)
        return
    }
    $backup = Get-DevBackupPath -Path $stubPath
    Copy-Item -LiteralPath $stubPath -Destination $backup
    $script:BackedUp += "$stubPath -> $backup"
    Write-DevInfo "已备份: $stubPath -> $backup"
    # 写回时保持原文件的编码（原来带 BOM 就继续带，不带就不带）
    [IO.File]::WriteAllText($stubPath, $newText, [Text.UTF8Encoding]::new($read.HasBom))
    Write-DevInfo ('已接入 $PROFILE: {0}' -f $stubPath)
}

function Remove-DevProfileHook {
    # 撤销 $PROFILE 接入：从存根里去掉接入块（连同它前面紧挨的那一个换行）。
    # 接入之后 profile 没有被改过时直接用备份恢复原始字节；被改过时写回剩余
    # 正文并保留备份；没有备份且剩余正文为空时删除存根文件。
    # SupportsShouldProcess：Remove 动词按约定应支持 ShouldProcess（本脚本
    # 内部调用从不传 -WhatIf/-Confirm，行为不变）。
    [CmdletBinding(SupportsShouldProcess)]
    param()

    $stubPath = Get-DevProfilePath
    # 存根不存在：什么都不做
    if (-not (Test-DevEntryPresent -Path $stubPath)) {
        return
    }
    $read = Read-DevUtf8Text -Path $stubPath
    if ($null -eq $read) {
        Write-DevWarn ('无法识别 {0} 的编码，未改动它' -f $stubPath)
        return
    }
    # 没有接入块：用户自己的 profile 原样保留
    if (-not $read.Body.Contains($script:ProfileHookStart)) {
        return
    }

    if ($script:DryRun) {
        Write-DevPlan ('从 "{0}" 移除接入块' -f $stubPath)
        return
    }

    $remaining = $read.Body -replace $script:ProfileHookPattern, ''
    $latest = Get-DevLatestBackup -Path $stubPath
    if ($null -ne $latest) {
        $backupRead = Read-DevUtf8Text -Path $latest
        if ($null -ne $backupRead -and $backupRead.Body.TrimEnd() -eq $remaining.TrimEnd()) {
            # 接入之后 profile 没有被改过：用备份改名回原位，恢复原始字节
            Move-Item -LiteralPath $latest -Destination $stubPath -Force
            Write-DevInfo ('已恢复接入前的 profile: {0} -> {1}' -f $latest, $stubPath)
            return
        }
        # 接入之后有过改动：把剩余正文按原编码写回，备份保留
        if ($null -ne $backupRead) {
            Write-DevWarn ('接入之后 profile 有过改动，保留了备份: {0}' -f $latest)
        }
        [IO.File]::WriteAllText($stubPath, $remaining, [Text.UTF8Encoding]::new($read.HasBom))
        Write-DevInfo ('已撤销 $PROFILE 接入: {0}' -f $stubPath)
        return
    }
    # 没有备份：剩余正文全是空白就删除存根文件，否则写回
    if ([string]::IsNullOrWhiteSpace($remaining)) {
        Remove-Item -LiteralPath $stubPath -Force
        Write-DevInfo ('已撤销 $PROFILE 接入并删除: {0}' -f $stubPath)
        return
    }
    [IO.File]::WriteAllText($stubPath, $remaining, [Text.UTF8Encoding]::new($read.HasBom))
    Write-DevInfo ('已撤销 $PROFILE 接入: {0}' -f $stubPath)
}


## ☰ 生成本机专属文件（步骤 personal）
# 与 install.sh 的 generate_local_files 行为一致，一律通过安装目标目录下的
# 路径写入：真实安装时 .config/... 本身是指向仓库的链接，文件会自然落进
# 仓库目录（它们都在 .gitignore 里）；测试时目标是独立目录，不会污染仓库。
# Windows 上不生成 local.zsh（那是 zsh 侧的本机文件，由 install.sh 生成）。

# 读 git 全局配置的一项。原生命令返回非零不会触发 $ErrorActionPreference，
# 要自己检查 $LASTEXITCODE；git 不可用或该项没设置时返回空字符串。
function Get-DevGitConfigValue {
    param([string]$Key)
    if ($null -eq (Get-Command -Name 'git' -ErrorAction SilentlyContinue)) {
        return ''
    }
    $out = & git config --global $Key 2>$null
    if ($LASTEXITCODE -ne 0) {
        return ''
    }
    return ([string]$out).Trim()
}

function Copy-DevExample {
    # 从模板复制本机文件（local.ps1 / local.conf）。模板不存在就跳过这一项；
    # 目标已存在（含链接）就保留不动。
    param([string]$ExamplePath, [string]$TargetPath)
    if (-not (Test-Path -LiteralPath $ExamplePath -PathType Leaf)) {
        return
    }
    if (Test-DevEntryPresent -Path $TargetPath) {
        Write-DevInfo ('已存在，保留: {0}' -f $TargetPath)
        return
    }
    $parent = Split-Path -Parent $TargetPath
    if ($script:DryRun) {
        Write-DevPlan ('cp "{0}" "{1}"' -f $ExamplePath, $TargetPath)
        return
    }
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Copy-Item -LiteralPath $ExamplePath -Destination $TargetPath
    $script:Generated += $TargetPath
    Write-DevInfo ('已生成: {0}' -f $TargetPath)
}

function Add-DevOsConf {
    # os.conf：include 仓库里对应平台的 os 配置。对应平台的配置文件不存在就
    # 不生成（install.ps1 永远按 windows 平台处理）。
    # git 配置文件不能带 BOM：一律写成不带 BOM 的 UTF-8、LF 换行。
    $osConfSource = Join-Path $script:RepoRoot '.config/git/os/windows.conf'
    if (-not (Test-Path -LiteralPath $osConfSource -PathType Leaf)) {
        return
    }
    $relPath = '.config/git/os.conf'.Replace('/', [IO.Path]::DirectorySeparatorChar)
    $target = Join-Path $script:InstallHome $relPath
    $content = "[include]`n`tpath = ~/.config/git/os/windows.conf`n"

    $item = Get-DevItem -Path $target
    $isRegularFile = $null -ne $item -and -not $item.PSIsContainer -and [string]::IsNullOrEmpty($item.LinkType)
    if ($null -ne $item -and -not $isRegularFile) {
        Write-DevWarn ('{0} 已存在且不是普通文件，跳过 os.conf 生成' -f $target)
        return
    }
    # 每次运行都确保内容正确，已经一致就不重写
    if ($isRegularFile) {
        $existing = Read-DevUtf8Text -Path $target
        if ($null -ne $existing -and $existing.Body -eq $content) {
            Write-DevInfo ('已存在且内容一致，跳过: {0}' -f $target)
            return
        }
    }
    if ($script:DryRun) {
        Write-DevPlan ('写入 {0}' -f $target)
        return
    }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [IO.File]::WriteAllText($target, $content, [Text.UTF8Encoding]::new($false))
    $script:Generated += $target
    Write-DevInfo ('已生成: {0}' -f $target)
}

function Add-DevIdentityConf {
    # identity.conf：git 身份。姓名和邮箱依次取环境变量
    # DEV_CONFIG_GIT_NAME / DEV_CONFIG_GIT_EMAIL -> git 全局配置（git 可用时）
    # -> 交互提问（仅当没有 -Yes 且 stdin 不是重定向；dry-run 不提问）。
    # 没拿到的项写成被注释掉的空行。不带 BOM 的 UTF-8、LF 换行。
    [System.Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingWriteHost', '',
        Justification = '提问的提示必须写进当前控制台（[Console]::ReadLine 在同一控制台读取），Write-Output 会把提示混进脚本输出流')]
    param()
    $relPath = '.config/git/identity.conf'.Replace('/', [IO.Path]::DirectorySeparatorChar)
    $target = Join-Path $script:InstallHome $relPath
    # 已存在（含链接）就保留不动
    if (Test-DevEntryPresent -Path $target) {
        Write-DevInfo ('已存在，保留: {0}' -f $target)
        return
    }

    $name = [Environment]::GetEnvironmentVariable('DEV_CONFIG_GIT_NAME')
    $email = [Environment]::GetEnvironmentVariable('DEV_CONFIG_GIT_EMAIL')
    if ([string]::IsNullOrEmpty($name)) {
        $name = Get-DevGitConfigValue -Key 'user.name'
    }
    if ([string]::IsNullOrEmpty($email)) {
        $email = Get-DevGitConfigValue -Key 'user.email'
    }
    if (-not $script:DryRun -and -not $script:OptYes -and -not [Console]::IsInputRedirected) {
        if ([string]::IsNullOrEmpty($name)) {
            [Console]::Write('请输入 git 用户名（直接回车跳过）: ')
            $answer = [Console]::ReadLine()
            if ($null -ne $answer) { $name = $answer }
        }
        if ([string]::IsNullOrEmpty($email)) {
            [Console]::Write('请输入 git 邮箱（直接回车跳过）: ')
            $answer = [Console]::ReadLine()
            if ($null -ne $answer) { $email = $answer }
        }
    }

    # 没拿到的项写成被注释掉的空行
    $nameLine = "`tname = $name"
    if ([string]::IsNullOrEmpty($name)) {
        $nameLine = "#`tname ="
    }
    $emailLine = "`temail = $email"
    if ([string]::IsNullOrEmpty($email)) {
        $emailLine = "#`temail ="
    }

    if ($script:DryRun) {
        Write-DevPlan ('写入 {0}' -f $target)
        return
    }
    $parent = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $content = "# 由 install.ps1 生成，不入库`n[user]`n$nameLine`n$emailLine`n"
    [IO.File]::WriteAllText($target, $content, [Text.UTF8Encoding]::new($false))
    $script:Generated += $target
    Write-DevInfo ('已生成: {0}' -f $target)
}

function Add-DevLocalConfig {
    # 生成本机专属文件的入口：local.ps1、local.conf、os.conf、identity.conf。
    $examplePs1 = Join-Path $script:RepoRoot '.config/powershell/local.ps1.example'
    $relPs1 = '.config/powershell/local.ps1'.Replace('/', [IO.Path]::DirectorySeparatorChar)
    Copy-DevExample -ExamplePath $examplePs1 -TargetPath (Join-Path $script:InstallHome $relPs1)

    $exampleConf = Join-Path $script:RepoRoot '.config/git/local.conf.example'
    $relConf = '.config/git/local.conf'.Replace('/', [IO.Path]::DirectorySeparatorChar)
    Copy-DevExample -ExamplePath $exampleConf -TargetPath (Join-Path $script:InstallHome $relConf)

    Add-DevOsConf
    Add-DevIdentityConf
}


## ☰ 字体安装（步骤 font）
# 安装 Maple Mono NF CN 的四个标准字重到当前用户的字体目录（不需要管理员），
# 再写注册表并通知系统。字体包默认从 GitHub 下载；给了 -FontArchive 用本地包
# （仍然校验 SHA256）。Windows 上给了 -Home 时只复制文件、不写注册表。

function Get-DevLocalAppData {
    # %LOCALAPPDATA% 的位置：给了 -Home -> <Home>\AppData\Local；否则取
    # $env:LOCALAPPDATA；它为空（非 Windows 的测试环境通常如此）->
    # $HOME\AppData\Local。
    if (-not [string]::IsNullOrEmpty($script:OptHome)) {
        return Join-Path $script:InstallHome ('AppData/Local'.Replace('/', [IO.Path]::DirectorySeparatorChar))
    }
    $localAppData = [Environment]::GetEnvironmentVariable('LOCALAPPDATA')
    if (-not [string]::IsNullOrEmpty($localAppData)) {
        return $localAppData
    }
    return Join-Path $HOME ('AppData/Local'.Replace('/', [IO.Path]::DirectorySeparatorChar))
}

function Save-DevDownload {
    # 有副作用的下载原语（单元测试里会被替身替换）。
    param([string]$Url, [string]$OutFile)
    Invoke-WebRequest -Uri $Url -OutFile $OutFile
}

function Test-DevFileHash {
    # 有副作用的哈希校验原语（单元测试里会被替身替换）：文件 SHA256 是否等于期望值。
    param([string]$Path, [string]$ExpectedSha256)
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $ExpectedSha256
}

function Register-DevFont {
    # 有副作用的注册原语（单元测试里会被替身替换）：按用户注册字体（不需要
    # 管理员）。值名是 <字体全名> (TrueType)，数据是字体文件的完整路径。
    # SupportsShouldProcess：Register 动词按约定应支持 ShouldProcess（本脚本
    # 内部调用从不传 -WhatIf/-Confirm，行为不变），写注册表前调用它。
    [CmdletBinding(SupportsShouldProcess)]
    param([string]$Name, [string]$Path)
    if (-not $PSCmdlet.ShouldProcess($Path, "注册字体 $Name")) {
        return
    }
    New-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts' -Name $Name -Value $Path -PropertyType String -Force | Out-Null
}

function Invoke-DevFontChange {
    # 有副作用的系统通知原语（单元测试里会被替身替换）：让当前会话里的程序
    # 立刻看到新字体——AddFontResourceW 之后广播 WM_FONTCHANGE。
    param([string[]]$FontPath)
    Add-Type -Namespace DevConfig -Name NativeMethods -MemberDefinition @'
[DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
public static extern int AddFontResourceW(string lpFileName);
[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
'@
    foreach ($p in $FontPath) { $null = [DevConfig.NativeMethods]::AddFontResourceW($p) }
    $result = [IntPtr]::Zero
    $null = [DevConfig.NativeMethods]::SendMessageTimeoutW([IntPtr]0xffff, 0x001D, [IntPtr]::Zero, $null, 2, 1000, [ref]$result)
}

function Add-DevFont {
    # 安装字体的入口。四个目标文件都已存在时直接跳过（不下载、不要求字体包）；
    # 否则取得字体包（-ArchivePath 为空时下载到自己的临时目录）、校验 SHA256、
    # 解压并逐个复制；-Register 时再写注册表并通知系统。预演只打印计划。
    [CmdletBinding()]
    param(
        [string]$FontDir,          # 字体目录，默认 <LocalAppData>\Microsoft\Windows\Fonts
        [string]$ArchivePath,      # 字体包；默认 $script:OptFontArchive，没有才下载
        [string]$ExpectedSha256,   # 默认 $script:FontSha256
        [switch]$Register          # 写注册表并通知系统（Windows 上、没有 -Home 时由 Main 传入）
    )
    if ([string]::IsNullOrEmpty($ArchivePath)) {
        $ArchivePath = $script:OptFontArchive
    }
    if ([string]::IsNullOrEmpty($ExpectedSha256)) {
        $ExpectedSha256 = $script:FontSha256
    }

    # 四个目标文件的完整路径（压缩包文件名 -> 目标）
    $targets = [ordered]@{}
    foreach ($name in $script:FontFiles.Keys) {
        $targets[$name] = Join-Path $FontDir $name
    }

    # 四个目标文件都已存在：已安装，跳过（不下载、不要求字体包）
    $allPresent = $true
    foreach ($target in $targets.Values) {
        if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
            $allPresent = $false
            break
        }
    }
    if ($allPresent) {
        Write-DevInfo "字体已安装，跳过: $FontDir"
        return
    }

    if ($script:DryRun) {
        # 只打印计划，什么都不做
        if ([string]::IsNullOrEmpty($ArchivePath)) {
            Write-DevPlan ('下载 {0}' -f $script:FontUrl)
            Write-DevPlan '校验 SHA256'
        }
        foreach ($name in $targets.Keys) {
            Write-DevPlan ('安装字体 {0} -> {1}' -f $name, $targets[$name])
        }
        if ($Register) {
            Write-DevPlan '注册字体（当前用户）并通知系统'
        }
        return
    }

    # 取得字体包并安装；自己建的临时目录（dev-config-font-*）在结束时（包括
    # 出错时）删掉。使用者给的 -ArchivePath 只读不改。
    $workDir = ''
    try {
        $tmpRoot = [IO.Path]::GetTempPath()
        $workDir = Join-Path $tmpRoot ('dev-config-font-' + [Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $workDir -Force | Out-Null
        if ([string]::IsNullOrEmpty($ArchivePath)) {
            # 没有本地包：下载到自己的临时目录
            $ArchivePath = Join-Path $workDir $script:FontArchiveName
            Invoke-DevRetry -Operation '下载字体包' -ScriptBlock { Save-DevDownload -Url $script:FontUrl -OutFile $ArchivePath }
        }

        if (-not (Test-Path -LiteralPath $ArchivePath -PathType Leaf)) {
            Write-DevFatal ('找不到字体包: {0}' -f $ArchivePath)
        }

        # 哈希不匹配时什么都不能装
        if (-not (Test-DevFileHash -Path $ArchivePath -ExpectedSha256 $ExpectedSha256)) {
            $actualSha = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
            Write-DevFatal ('字体包校验失败（SHA256 不匹配），没有安装任何字体。期望 {0}，实际 {1}' -f $ExpectedSha256.ToLowerInvariant(), $actualSha)
        }

        # 解压到自己的临时目录；先确认四个文件都在压缩包里，缺任何一个一个都不装。
        # 用 .NET 的 ZipFile::ExtractToDirectory 而不是 Expand-Archive：实测
        # （Linux 测试容器，globalization-invariant 模式 + $ErrorActionPreference
        # = Stop）Expand-Archive 依赖的 Microsoft.PowerShell.Archive 模块加载
        # 不稳定——加载时要跑 Import-LocalizedData，invariant culture 下它会报
        # CultureNotFound 错误，从函数上下文导入时模块加载反复失败；.NET 直解
        # 没有这个依赖，Windows / Linux 行为一致。
        $extractDir = Join-Path $workDir 'extract'
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($ArchivePath, $extractDir)
        foreach ($name in $targets.Keys) {
            if (-not (Test-Path -LiteralPath (Join-Path $extractDir $name) -PathType Leaf)) {
                Write-DevFatal ('字体包里缺少 {0}' -f $name)
            }
        }

        # 建字体目录并逐个复制
        if (-not (Test-Path -LiteralPath $FontDir -PathType Container)) {
            New-Item -ItemType Directory -Path $FontDir -Force | Out-Null
        }
        $installedPaths = @()
        foreach ($name in $targets.Keys) {
            $target = $targets[$name]
            if (Test-DevEntryPresent -Path $target) {
                Write-DevInfo ('已存在，跳过: {0}' -f $target)
            } else {
                Copy-Item -LiteralPath (Join-Path $extractDir $name) -Destination $target
                Write-DevInfo ('已安装字体: {0}' -f $target)
            }
            $installedPaths = $installedPaths + @($target)
        }

        # 写注册表并通知系统
        if ($Register) {
            foreach ($name in $targets.Keys) {
                Register-DevFont -Name $script:FontFiles[$name] -Path $targets[$name]
            }
            Invoke-DevFontChange -FontPath $installedPaths
        }
    } finally {
        # 递归删除只作用于自己刚建的、名字以 dev-config-font- 开头的临时子目录
        if (-not [string]::IsNullOrEmpty($workDir)) {
            $workLeaf = Split-Path -Leaf $workDir
            if ($workLeaf.StartsWith('dev-config-font-') -and (Test-Path -LiteralPath $workDir -PathType Container)) {
                [IO.Directory]::Delete($workDir, $true)
            }
        }
    }
}


## ☰ Windows Terminal 配色片段（步骤 terminal）
# 把仓库里的 .config/windows-terminal（JSON fragment：Monokai Pro Light 配色
# 方案与 PowerShell 各发行版的 profile 设置）链接到 LocalAppData 下的
# Fragments/dev-config——Windows Terminal 自动加载片段，git pull 即更新配色，
# 备份、幂等、预演、撤销的行为与清单里的链接一致。Windows 上再补一步：没装
# Windows Terminal 就用 winget 安装（失败只警告，不中断）。

function Get-DevTerminalFragmentRow {
    # 配色片段的清单行（不在 links.tsv 里：目标在 LocalAppData 而不是 $HOME）
    return [pscustomobject]@{
        Line = 0
        Src = '.config/windows-terminal'
        Dst = 'Microsoft/Windows Terminal/Fragments/dev-config'
        Platforms = @()
    }
}

function Test-DevWindowsTerminalInstalled {
    # Windows Terminal 是否已安装：wt.exe 在 PATH 上，或 Appx 包能取到。
    # Get-AppxPackage 只在 Windows 上存在，取不到（或抛错）都按未安装处理。
    if ($null -ne (Get-Command -Name 'wt.exe' -ErrorAction SilentlyContinue)) {
        return $true
    }
    if (-not $IsWindows) {
        return $false
    }
    try {
        return $null -ne (Get-AppxPackage -Name Microsoft.WindowsTerminal)
    } catch {
        return $false
    }
}

function Install-DevWindowsTerminal {
    # 用 winget 安装 Windows Terminal；失败只警告，不中断安装。
    param()
    & winget install --id Microsoft.WindowsTerminal -e --source winget --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-DevWarn ('Windows Terminal 安装失败（退出码 {0}），请手动安装' -f $LASTEXITCODE)
    }
}

function Add-DevTerminal {
    # 建配色片段的链接；Windows 目标上（不是 -LinkOnly、也没有 -Home 时）没装
    # Windows Terminal 就用 winget 装。非 Windows 目标只建链接（install.ps1 在
    # 非 Windows 仅供测试）。-Home 模式不改动目标目录之外的任何用户级设置，
    # 所以连「Windows Terminal 装没装」都不检查，更不安装。
    $srcDir = Join-Path $script:RepoRoot '.config/windows-terminal'
    if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) {
        Write-DevWarn '仓库里没有 .config/windows-terminal，跳过 Windows Terminal 配色片段'
        return
    }
    Add-DevLink -Row (Get-DevTerminalFragmentRow) -TargetHome (Get-DevLocalAppData)

    # 平台判断读 $script:DevIsWindowsTarget 而不是 $IsWindows，理由同 Add-DevMise：
    # 单元测试把它设成 $true 即可在 Linux 上覆盖 Windows 分支。
    if (-not $script:DevIsWindowsTarget) {
        return
    }
    if ($script:OptLinkOnly) {
        return
    }
    if (-not [string]::IsNullOrEmpty($script:OptHome)) {
        Write-DevInfo '（-Home 模式不改动目标目录之外的设置）不检查也不安装 Windows Terminal'
        return
    }
    if (Test-DevWindowsTerminalInstalled) {
        return
    }
    if ($null -eq (Get-Command -Name 'winget' -ErrorAction SilentlyContinue)) {
        Write-DevWarn '未检测到 Windows Terminal，也没有 winget。请从 Microsoft Store 安装 Windows Terminal 后重新打开终端'
        return
    }
    if ($script:DryRun) {
        Write-DevPlan 'winget install --id Microsoft.WindowsTerminal -e'
        return
    }
    Install-DevWindowsTerminal
}


## ☰ 执行策略（步骤 policy）
# 没有设置过执行策略时，Windows 的有效策略是 Restricted，此时 PowerShell 不
# 加载 profile。把当前用户的执行策略设为 RemoteSigned（不需要管理员）；组
# 策略作用域（MachinePolicy / UserPolicy）的优先级高于 CurrentUser，设了组
# 策略时本脚本改不动，只能提示用户联系管理员。

function Get-DevPolicyAction {
    # 纯函数：根据当前有效策略、是否有组策略，决定要做什么。
    param([string]$Effective, [bool]$GroupPolicySet)
    if ($Effective -in @('RemoteSigned', 'Unrestricted', 'Bypass')) { return 'None' }
    if ($GroupPolicySet) { return 'GroupPolicy' }
    return 'Set-RemoteSigned'
}

function Get-DevPolicyState {
    # 读执行策略的现状：有效策略（Get-ExecutionPolicy）与组策略作用域是否设
    # 了值（Get-ExecutionPolicy -List 里的 MachinePolicy / UserPolicy），并给
    # 出据此决定的动作（经 Get-DevPolicyAction）。
    $effective = [string](Get-ExecutionPolicy)
    $groupPolicySet = $false
    $groupPolicyScope = ''
    $groupPolicyValue = ''
    foreach ($entry in (Get-ExecutionPolicy -List)) {
        # -List 按优先级从高到低排列，取设了值的第一个组策略作用域
        if ($groupPolicySet) { break }
        $scope = [string]$entry.Scope
        $value = [string]$entry.ExecutionPolicy
        if (($scope -eq 'MachinePolicy' -or $scope -eq 'UserPolicy') -and $value -ne 'Undefined') {
            $groupPolicySet = $true
            $groupPolicyScope = $scope
            $groupPolicyValue = $value
        }
    }
    return @{
        Effective = $effective
        GroupPolicySet = $groupPolicySet
        GroupPolicyScope = $groupPolicyScope
        GroupPolicyValue = $groupPolicyValue
        Action = Get-DevPolicyAction -Effective $effective -GroupPolicySet $groupPolicySet
    }
}

function Set-DevCurrentUserPolicy {
    # 有副作用的原语（单元测试里会被替身替换）。Set 动词按约定应支持
    # ShouldProcess（本脚本内部调用从不传 -WhatIf/-Confirm，行为不变）。
    [CmdletBinding(SupportsShouldProcess)]
    param([string]$Policy)
    if (-not $PSCmdlet.ShouldProcess('CurrentUser', "把执行策略设为 $Policy")) {
        return
    }
    Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy $Policy -Force
}

function Add-DevExecutionPolicy {
    # 步骤 policy 的入口：按 Get-DevPolicyState 给出的动作执行。
    $state = Get-DevPolicyState
    if ($state.Action -eq 'None') {
        Write-DevInfo ('执行策略已是 {0}，profile 可以加载，跳过' -f $state.Effective)
        return
    }
    if ($state.Action -eq 'GroupPolicy') {
        Write-DevWarn ('执行策略由组策略限定（{0} = {1}），无法自动放宽，profile 可能不会被加载；请联系管理员' -f $state.GroupPolicyScope, $state.GroupPolicyValue)
        return
    }
    if ($script:DryRun) {
        Write-DevPlan 'Set-ExecutionPolicy -Scope CurrentUser RemoteSigned（默认的 Restricted 下 profile 不会被加载）'
        return
    }
    Set-DevCurrentUserPolicy -Policy 'RemoteSigned'
    Write-DevInfo '已把当前用户的执行策略设为 RemoteSigned（默认的 Restricted 下 profile 不会被加载；要恢复: Set-ExecutionPolicy -Scope CurrentUser Undefined）'
}


## ☰ mise（步骤 mise）
# mise 还没装时用官方安装脚本装到 <安装目标目录>\.local\bin\mise.exe
# （irm https://mise.run/powershell | iex，脚本从 GitHub Releases 校验 SHA256，
# 并默认把该目录加进用户 Path）。给了 -Home 时再把 mise 的目录环境变量重定向
# 到 -Home 下（隔离用）：这些变量必须在启动 mise 的环境里设置，不能写进
# mise 的配置。

function Get-DevMisePath {
    # mise 可执行文件的路径：先找安装目标目录下的 .local\bin\mise.exe（非
    # Windows 上是 .local/bin/mise，仅供测试），存在就返回它的绝对路径；否则
    # 返回 Get-Command mise 的 Source；都没有返回空字符串。
    $exe = if ($IsWindows) { 'mise.exe' } else { 'mise' }
    $candidate = Join-Path (Join-Path (Join-Path $script:InstallHome '.local') 'bin') $exe
    if (Test-Path -LiteralPath $candidate -PathType Leaf) {
        return (ConvertTo-DevAbsolutePath -Path $candidate)
    }
    $command = Get-Command -Name 'mise' -ErrorAction SilentlyContinue
    if ($null -ne $command) {
        return $command.Source
    }
    return ''
}

function Get-DevMiseInstallerScript {
    # 有副作用的下载原语（单元测试里会被替身替换）：mise 官方 Windows 安装
    # 脚本的文本。
    param()
    [string](Invoke-RestMethod -Uri 'https://mise.run/powershell')
}

function Install-DevMiseFromScript {
    # 有副作用的安装原语（单元测试里会被替身替换）：mise 官方的 Windows 安装
    # 脚本。用 [scriptblock]::Create 执行它，而不是 Invoke-Expression
    # （PSScriptAnalyzer 对后者告警）。获取脚本文本是联网的，带重试。
    param([string]$InstallPath, [bool]$ModifyPath)
    $installerText = [string](Invoke-DevRetry -Operation '获取 mise 安装脚本' -ScriptBlock { Get-DevMiseInstallerScript })
    $env:MISE_INSTALL_PATH = $InstallPath
    $env:MISE_INSTALL_MODIFY_PATH = if ($ModifyPath) { '1' } else { '0' }
    $env:MISE_INSTALL_HELP = '0'
    & ([scriptblock]::Create($installerText))
}

function Add-DevMise {
    # 步骤 mise 的入口：已经装了就跳过；Windows 上用官方脚本安装，非 Windows
    # 仅供测试、不自动安装。预演只打印计划。
    $installPath = Join-Path (Join-Path (Join-Path $script:InstallHome '.local') 'bin') 'mise.exe'
    $existing = Get-DevMisePath
    if (-not [string]::IsNullOrEmpty($existing)) {
        Write-DevInfo "mise 已安装，跳过: $existing"
        return
    }
    if (-not $script:DevIsWindowsTarget) {
        Write-DevWarn '非 Windows 系统不自动安装 mise（仅供测试），跳过'
        return
    }
    if ($script:DryRun) {
        Write-DevPlan ('安装 mise -> {0}（官方安装脚本 irm https://mise.run/powershell | iex）' -f $installPath)
        return
    }
    Install-DevMiseFromScript -InstallPath $installPath -ModifyPath ([string]::IsNullOrEmpty($script:OptHome))
    if (-not (Test-Path -LiteralPath $installPath -PathType Leaf)) {
        Write-DevFatal ('mise 安装后找不到 {0}' -f $installPath)
    }
    $script:MiseOrToolsInstalled = $true
    Write-DevInfo ('已安装 mise: {0}' -f $installPath)
}

function Add-DevMiseEnvironment {
    # 给了 -Home 时把 mise 的目录环境变量重定向到 -Home 下（配置、数据、状态、
    # 缓存、临时目录，隔离测试用）；没给 -Home 时什么都不设。
    if ([string]::IsNullOrEmpty($script:OptHome)) {
        return
    }
    $localAppData = Get-DevLocalAppData
    $env:MISE_CONFIG_DIR = ($script:InstallHome + '/.config/mise').Replace('/', [IO.Path]::DirectorySeparatorChar)
    $env:MISE_DATA_DIR = ($localAppData + '/mise').Replace('/', [IO.Path]::DirectorySeparatorChar)
    $env:MISE_STATE_DIR = ($script:InstallHome + '/.local/state/mise').Replace('/', [IO.Path]::DirectorySeparatorChar)
    $env:MISE_CACHE_DIR = ($localAppData + '/mise/cache').Replace('/', [IO.Path]::DirectorySeparatorChar)
    $env:MISE_TMP_DIR = ($localAppData + '/mise/tmp').Replace('/', [IO.Path]::DirectorySeparatorChar)
}


## ☰ mise 工具（步骤 tools）
# 用 mise 安装配置里的 CLI 工具（-Tools 只装列出的那几个）。必须在安装目标
# 目录下执行：mise 会把当前目录的 mise.toml 当成项目配置，仓库里正好有自己
# 的一份，在仓库目录里执行会让仓库自己的工具集盖过配置里的全局工具集。

function Get-DevMissingTool {
    # 问 mise 哪些工具还没装上（mise ls --missing），返回「名字 版本」字符串
    # 数组（去重）。与 mise install 一样必须在安装目标目录下执行（见本节开头
    # 注释），执行后回到原目录。给了 ToolNames 时只保留被点名的工具（等于
    # 工具名、或以「工具名@」开头；npm:@scope/pkg 这种名字里本来就含 @，不能
    # 用「去掉 @ 后面的部分」来比较）。整个函数自己出错（例如 mise 执行不了）
    # 时返回空数组而不是抛错。
    param([string]$MisePath, [string[]]$ToolNames)
    $failed = @()
    try {
        # 不能在仓库目录里执行；Push-Location 失败时 finally 不会执行多余的 Pop
        Push-Location -LiteralPath $script:InstallHome
        try {
            $lines = @(& $MisePath ls --missing 2>$null)
        } finally {
            Pop-Location
        }
        foreach ($line in $lines) {
            # 去掉 ANSI 颜色码（mise 在终端里会带颜色输出），再按空白切分：
            # 第一个词是工具名、第二个词是版本、第三个词以 (missing) 开头
            $clean = [string]$line -replace '\x1b\[[0-9;]*[A-Za-z]', ''
            $words = @($clean -split '\s+' | Where-Object { $_ -ne '' })
            if ($words.Count -lt 3 -or -not $words[2].StartsWith('(missing)')) {
                continue
            }
            $name = $words[0]
            $version = $words[1]
            if ($null -ne $ToolNames -and $ToolNames.Count -gt 0) {
                $named = $false
                foreach ($t in $ToolNames) {
                    if ($t -ceq $name -or $t.StartsWith($name + '@', [StringComparison]::Ordinal)) {
                        $named = $true
                        break
                    }
                }
                if (-not $named) {
                    continue
                }
            }
            $item = '{0} {1}' -f $name, $version
            if ($failed -notcontains $item) {
                $failed = $failed + @($item)
            }
        }
    } catch {
        return @()
    }
    return $failed
}

function Add-DevMiseTool {
    param([string]$MisePath, [string[]]$ToolNames)

    if ([string]::IsNullOrEmpty($MisePath)) {
        Write-DevWarn 'mise 不可用，跳过工具安装（可稍后手动执行: mise install）'
        return
    }
    $installArgs = @('install')
    if ($null -ne $ToolNames -and $ToolNames.Count -gt 0) {
        $installArgs = $installArgs + @($ToolNames)
    }
    if ($script:DryRun) {
        $toolText = ''
        if ($null -ne $ToolNames -and $ToolNames.Count -gt 0) {
            $toolText = ' ' + ($ToolNames -join ' ')
        }
        Write-DevPlan ('mise install{0}（在 {1} 下执行）' -f $toolText, $script:InstallHome)
        return
    }
    Write-DevInfo '正在通过 mise 安装 CLI 工具...'
    # 不能在仓库目录里执行（见本节开头注释）；无论成败都要回到原目录
    try {
        Push-Location -LiteralPath $script:InstallHome
        & $MisePath @installArgs
    } finally {
        Pop-Location
    }
    if ($LASTEXITCODE -ne 0) {
        # 个别工具装不上不该让整个安装半途而废：mise 已经把能装的都装了，这里
        # 记下没装上的工具，继续后面的步骤；小结里列出，最后以退出码 1 结束。
        # Get-DevMissingTool 会重置 $LASTEXITCODE，退出码先存下来。
        $installExit = $LASTEXITCODE
        $script:ToolsInstallFailed = $true
        $script:FailedTools = @(Get-DevMissingTool -MisePath $MisePath -ToolNames $ToolNames)
        if ($script:FailedTools.Count -gt 0) {
            Write-DevWarn ('有 {0} 个工具没有装上（原因见上方 mise 的输出）: {1}' -f $script:FailedTools.Count, ($script:FailedTools -join ' '))
        } else {
            Write-DevWarn ('mise install 以退出码 {0} 结束，但没有列出没装上的工具；原因见上方 mise 的输出' -f $installExit)
        }
        $script:MiseOrToolsInstalled = $true
        return
    }
    $script:MiseOrToolsInstalled = $true
}


## ☰ PSFzf 模块（步骤 module）
# PowerShell 7.4 起自带 Install-PSResource（PSResourceGet），用它从 Gallery 装
# PSFzf（fzf 补全与历史搜索）；已装过就跳过。

function Test-DevPsfzfInstalled {
    # PSFzf 模块是否已安装（能解析到模块就认为装了）。
    $null -ne (Get-Module -ListAvailable -Name PSFzf)
}

function Install-DevPsfzfFromGallery {
    # 有副作用的安装原语（单元测试里会被替身替换）。
    param()
    Install-PSResource -Name PSFzf -Scope CurrentUser -TrustRepository
}

function Add-DevPsfzf {
    # 步骤 module 的入口：已装跳过；预演只打印计划；否则装到当前用户 scope。
    if (Test-DevPsfzfInstalled) {
        Write-DevInfo 'PSFzf 模块已安装，跳过'
        return
    }
    if ($script:DryRun) {
        Write-DevPlan 'Install-PSResource PSFzf -Scope CurrentUser（PowerShell 的 fzf 补全）'
        return
    }
    Invoke-DevRetry -Operation '安装 PSFzf 模块' -ScriptBlock { Install-DevPsfzfFromGallery }
    Write-DevInfo '已安装 PSFzf 模块'
}


## ☰ 安装后钩子（步骤 hook）
# 仓库根目录下的 local/after-install.ps1（本机专属的收尾动作；local/ 不入库，
# 见 .gitignore）存在时才执行，执行的是使用者自己的脚本。

function Invoke-DevHook {
    # 步骤 hook 的入口：local/after-install.ps1 不存在就什么都不做；预演只
    # 打印计划。
    $hookPath = Join-Path $script:RepoRoot ('local/after-install.ps1'.Replace('/', [IO.Path]::DirectorySeparatorChar))
    if (-not (Test-Path -LiteralPath $hookPath -PathType Leaf)) {
        return
    }
    if ($script:DryRun) {
        Write-DevPlan ('运行安装后钩子: {0}' -f $hookPath)
        return
    }
    Write-DevInfo ('运行安装后钩子: {0}' -f $hookPath)
    & $hookPath
}


## ☰ 小结
# 打印链接了哪些、备份了哪些、生成了哪些。

function Show-DevSummary {
    Write-DevInfo '────────────────────────────────────────'
    foreach ($item in $script:Linked) {
        Write-DevInfo "  链接: $item"
    }
    foreach ($item in $script:BackedUp) {
        Write-DevInfo "  备份: $item"
    }
    foreach ($item in $script:Generated) {
        Write-DevInfo "  生成: $item"
    }
    # 本次运行安装了 mise 或 mise 工具：新装的二进制要重新开窗口才进 PATH
    if ($script:MiseOrToolsInstalled) {
        Write-DevInfo '重新打开 PowerShell 窗口后，mise 管理的工具才会出现在 PATH 里。'
    }
    if ($script:FailedTools.Count -gt 0) {
        Write-DevWarn '以下工具没有装上（退出码将为 1；解决后重新运行安装脚本即可补装）:'
        foreach ($item in $script:FailedTools) {
            Write-DevWarn "  $item"
        }
    }
    # mise install 失败就说明工具有没装上的（即使列不出具体是哪个），完成提示
    # 改为「其余步骤已完成。」；文件末尾据此以退出码 1 结束
    $doneText = if ($script:ToolsInstallFailed) { '其余步骤已完成。' } else { '完成。' }
    # 存根文件在本次运行结束后存在（新写入或本来就在）时，提示重新打开窗口
    if (Test-DevEntryPresent -Path (Get-DevProfilePath)) {
        Write-DevInfo ('{0}下一步：重新打开 PowerShell 窗口以加载新配置。' -f $doneText)
    } else {
        Write-DevInfo $doneText
    }
}


## ☰ 管道模式的引导
# 脚本文本被 iex 执行（irm <url>/install.ps1 | iex），或脚本不在仓库里被单独
# 运行时：先把仓库就位（已有克隆则 fast-forward 更新，失败只警告），再在
# 子进程里运行仓库里的 install.ps1（固定带 -Yes，因为 iex 无法传参；-LinkOnly、
# -Skip 与 -Tools 有给就透传）。绝不在本进程里点号加载或 iex 仓库脚本。
# -DryRun 只打印计划，什么都不做。

function Get-DevChildArgument {
    # 子进程 install.ps1 的参数列表：固定带 -Yes；-LinkOnly、-Skip 与 -Tools
    # 有给就透传（单独保存的脚本用 -File 运行时可以带参数）。-Home、
    # -ProfilePath、-DryRun 不传：管道模式永远安装到当前用户的 $HOME。
    # -Skip 拼自 $script:OptSkip，已含环境变量 DEV_CONFIG_SKIP 里的步骤，
    # 不用另外透传。
    $childArgs = @('-Yes')
    if ($script:OptLinkOnly) {
        $childArgs = $childArgs + @('-LinkOnly')
    }
    if ($script:OptSkip.Count -gt 0) {
        $childArgs = $childArgs + @('-Skip', ($script:OptSkip -join ','))
    }
    if ($script:OptTools.Count -gt 0) {
        $childArgs = $childArgs + @('-Tools', ($script:OptTools -join ','))
    }
    $childArgs
}

function Invoke-DevBootstrap {
    # 仓库地址：-Repo 优先，其次环境变量 DEV_CONFIG_REPO，最后默认常量
    $repo = $script:OptRepo
    if ([string]::IsNullOrEmpty($repo)) {
        $repo = [Environment]::GetEnvironmentVariable('DEV_CONFIG_REPO')
    }
    if ([string]::IsNullOrEmpty($repo)) {
        $repo = $script:DevRepoDefault
    }
    # 克隆位置：<HOME>/.local/share/dev-config（与 install.sh 一致）
    $cloneDir = Join-Path (Join-Path (Join-Path $HOME '.local') 'share') 'dev-config'

    if ($script:DryRun) {
        # 只打印计划，不做任何改动
        if (Test-DevEntryPresent -Path (Join-Path $cloneDir '.git')) {
            Write-DevPlan ('更新已有仓库: git -C "{0}" pull --ff-only' -f $cloneDir)
        } else {
            if (Test-DevEntryPresent -Path $cloneDir) {
                Write-DevPlan ('mv "{0}" "{1}"' -f $cloneDir, (Get-DevBackupPath -Path $cloneDir))
            }
            Write-DevPlan ('克隆仓库: {0} -> {1}' -f $repo, $cloneDir)
        }
        Write-DevPlan ('运行 "{0}/install.ps1" {1}' -f $cloneDir, ((Get-DevChildArgument) -join ' '))
        return
    }

    if ($null -eq (Get-Command -Name 'git' -ErrorAction SilentlyContinue)) {
        Write-DevFatal '管道模式需要 git。请先安装 Git for Windows（例如 winget install --id Git.Git -e），或手动克隆仓库后在仓库目录运行 install.ps1'
    }

    if (Test-DevEntryPresent -Path (Join-Path $cloneDir '.git')) {
        # 已有克隆：fast-forward 更新；失败只警告，继续使用本地副本
        Write-DevInfo ('更新已有仓库: {0}' -f $cloneDir)
        & git -C $cloneDir pull --ff-only
        if ($LASTEXITCODE -ne 0) {
            Write-DevWarn 'git pull 失败，继续使用本地已有的副本'
        }
    } else {
        # 目标位置已存在但不是 git 仓库时，先改名备份，避免 clone 失败
        if (Test-DevEntryPresent -Path $cloneDir) {
            $bak = Get-DevBackupPath -Path $cloneDir
            Write-DevWarn ('{0} 已存在但不是 git 仓库，改名为 {1}' -f $cloneDir, $bak)
            Move-Item -LiteralPath $cloneDir -Destination $bak
        }
        $parent = Split-Path -Parent $cloneDir
        if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Write-DevInfo ('克隆仓库: {0} -> {1}' -f $repo, $cloneDir)
        # 原生命令返回非零不会触发 $ErrorActionPreference，要自己查 $LASTEXITCODE
        & git clone --depth 1 $repo $cloneDir
        if ($LASTEXITCODE -ne 0) {
            Write-DevFatal ('git clone 失败: {0}' -f $repo)
        }
    }

    $installer = Join-Path $cloneDir 'install.ps1'
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
        Write-DevFatal ('仓库里没有 install.ps1: {0}' -f $installer)
    }

    # 在子进程里运行仓库里的安装脚本（不要在本进程里点号加载或 iex 它）；
    # 子进程退出码在 $LASTEXITCODE 里。@() 包一层：函数输出会被拆散成标量，
    # 而把字符串 splat 给 @childArgs 会逐字符传参（'-Yes' 变成 '-' 'Y' 'e' 's'）。
    $childArgs = @(Get-DevChildArgument)
    $pwshExe = (Get-Process -Id $PID).Path
    & $pwshExe -NoProfile -ExecutionPolicy Bypass -File $installer @childArgs
    if ($LASTEXITCODE -ne 0) {
        Write-DevFatal ('install.ps1 失败（退出码 {0}）' -f $LASTEXITCODE)
    }
}


## ☰ 主流程
# 步骤顺序：帮助 → 定位仓库根目录（不在仓库里则先引导再结束）→ 目标目录 →
# 校验 -Skip / -Tools → [--unlink: 先撤销 $PROFILE 接入，再撤销链接（含配色
# 片段），然后结束] → 建链接 → 接入 $PROFILE → 生成本机文件 → Windows
# Terminal 配色片段 → 字体 → 执行策略 → mise → mise 工具 → PSFzf 模块 →
# 安装后钩子 → 小结。

function Main {
    # -Help 与其它参数同时出现时以它为准
    if ($script:OptHelp) {
        Show-DevUsage
        return
    }

    # 仓库根目录 = 脚本所在目录（是链接就解析到真实路径），去掉 \\?\ 前缀。
    # 脚本所在目录为空（脚本文本被 iex 执行，此时 $PSCommandPath 是空字符串，
    # 不能对空路径调 Split-Path/Get-Item），或该目录下没有 links.tsv（单独
    # 保存的脚本被双击/从别处运行）时，说明脚本不在仓库里：先由引导把仓库
    # 就位，仓库里的 install.ps1 在子进程里完成安装，本进程到此结束。
    $dir = ''
    if (-not [string]::IsNullOrEmpty($PSCommandPath)) {
        $dir = Split-Path -Parent $PSCommandPath
    }
    $manifestPath = ''
    if (-not [string]::IsNullOrEmpty($dir)) {
        $dirItem = Get-Item -LiteralPath $dir -Force
        if (-not [string]::IsNullOrEmpty($dirItem.LinkType)) {
            $dir = $dirItem.ResolveLinkTarget($true).FullName
        }
        # 仓库根目录按比较用的形式展开（解析完链接之后）：它与 -Home 给出的
        # $script:InstallHome 要做「不能是仓库目录本身」的相等比较，两边写法
        # 必须一致（脚本经链接访问时 PowerShell 给的可能是另一种写法）。
        $script:RepoRoot = Get-DevNormalizedPath -Path ($dir -replace '^\\\\\?\\', '')
        $manifestPath = Join-Path $script:RepoRoot 'links.tsv'
    }
    if ([string]::IsNullOrEmpty($manifestPath) -or -not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        Invoke-DevBootstrap
        return
    }

    # 安装目标目录：默认 $HOME；相对路径按当前目录转绝对路径。
    # -Home 的值把下一个选项误当成值绑定进来时（以 - 开头）直接报错。
    # 目标目录按比较用的形式展开（Windows 上把 8.3 短路径写法换成长名）：
    # 它要与 $script:RepoRoot 比较，之后由它拼出的链接目标也是同一种形式。
    if (-not [string]::IsNullOrEmpty($script:OptHome) -and $script:OptHome.StartsWith('-')) {
        Write-DevFatal '选项 -Home 需要一个参数'
    }
    if ([string]::IsNullOrEmpty($script:OptHome)) {
        $script:InstallHome = Get-DevNormalizedPath -Path $HOME
    } else {
        $script:InstallHome = Get-DevNormalizedPath -Path $script:OptHome
    }
    if ($script:InstallHome -eq $script:RepoRoot) {
        Write-DevFatal '安装目标目录不能是仓库目录本身'
    }

    # 校验 -Skip；-LinkOnly 等价于跳过所有联网与安装类步骤，并进集合一起校验
    $skipItems = @()
    if ($script:OptLinkOnly) {
        $skipItems = @($script:LinkOnlySteps)
    }
    if ($script:OptSkip.Count -gt 0) {
        $skipItems = $skipItems + $script:OptSkip
    }
    $knownList = $script:AllSteps -join ', '
    foreach ($v in $skipItems) {
        $trimmed = $v.Trim()
        if ($trimmed -eq '') {
            Write-DevFatal "Skip 含有空值 (可选: $knownList)"
        }
        if ($script:AllSteps -notcontains $trimmed) {
            Write-DevFatal "Skip 不支持的值: $trimmed (可选: $knownList)"
        }
    }
    # 跳过集合（小写键），用 Test-DevStepSkipped 查询
    $script:SkipSteps = @{}
    foreach ($v in $skipItems) {
        $script:SkipSteps[$v.Trim().ToLowerInvariant()] = $true
    }

    # 校验 -Tools：只要求没有空元素（工具名本身交给 mise 去解析）
    foreach ($v in $script:OptTools) {
        if ($v.Trim() -eq '') {
            Write-DevFatal 'Tools 含有空值'
        }
    }

    # -Unlink：先撤销 $PROFILE 接入，再撤销链接（清单里的 + 配色片段），然后
    # 结束，不做其它步骤
    if ($script:OptUnlink) {
        Remove-DevProfileHook
        Remove-DevLink -Rows (Import-DevManifest -All)
        Remove-DevLink -Rows @((Get-DevTerminalFragmentRow)) -TargetHome (Get-DevLocalAppData)
        return
    }

    # 按链接清单建立链接（全部行先收集校验，再逐条执行）
    $rows = Import-DevManifest
    foreach ($row in $rows) {
        Add-DevLink -Row $row
    }

    # 把配置接入 $PROFILE（步骤 profile 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'profile')) {
        Add-DevProfileHook -Rows $rows
    }

    # 生成本机专属文件（步骤 personal 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'personal')) {
        Add-DevLocalConfig
    }

    # Windows Terminal 配色片段（步骤 terminal 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'terminal')) {
        Add-DevTerminal
    }

    # 字体安装（步骤 font 没被跳过时）。-LinkOnly 始终跳过它（不联网、不安装
    # 任何东西，给了 -FontArchive 的本地字体包也一样）；显式 -Skip font 也跳过。
    # 没被跳过时：Windows 上安装，非 Windows 只在给了 -FontArchive（本地包，
    # 不联网）时安装。
    if (-not (Test-DevStepSkipped -Step 'font')) {
        if ($IsWindows -or -not [string]::IsNullOrEmpty($script:OptFontArchive)) {
            $fontDir = Join-Path (Get-DevLocalAppData) ('Microsoft/Windows/Fonts'.Replace('/', [IO.Path]::DirectorySeparatorChar))
            Add-DevFont -FontDir $fontDir -ArchivePath $script:OptFontArchive -Register:($IsWindows -and [string]::IsNullOrEmpty($script:OptHome))
            if ($IsWindows -and -not [string]::IsNullOrEmpty($script:OptHome)) {
                # Windows 上给了 -Home：不写注册表（-Home 模式下不改动用户级设置），只复制了文件
                Write-DevInfo '（-Home 模式不写注册表，字体文件已复制；重新不带 -Home 运行即可完成注册）'
            }
        } else {
            Write-DevInfo '非 Windows 系统，跳过字体安装'
        }
    }

    # 执行策略（步骤 policy 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'policy')) {
        if (-not $IsWindows) {
            Write-DevInfo '非 Windows 系统，跳过执行策略'
        } elseif (-not [string]::IsNullOrEmpty($script:OptHome)) {
            Write-DevInfo '（-Home 模式不改动执行策略）跳过'
        } else {
            Add-DevExecutionPolicy
        }
    }

    # 给了 -Home 时把 mise 的目录重定向到 -Home 下（在 mise 与 tools 步骤之前
    # 设置一次，供这两步里启动的 mise 进程读取）
    Add-DevMiseEnvironment

    # mise（步骤 mise 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'mise')) {
        Add-DevMise
    }

    # mise 工具（步骤 tools 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'tools')) {
        Add-DevMiseTool -MisePath (Get-DevMisePath) -ToolNames $script:OptTools
    }

    # PSFzf 模块（步骤 module 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'module')) {
        if (-not $IsWindows) {
            Write-DevInfo '非 Windows 系统，跳过 PSFzf 模块'
        } elseif (-not [string]::IsNullOrEmpty($script:OptHome)) {
            Write-DevInfo '（-Home 模式不改动用户的模块目录）跳过'
        } else {
            Add-DevPsfzf
        }
    }

    # 安装后钩子（步骤 hook 没被跳过时）
    if (-not (Test-DevStepSkipped -Step 'hook')) {
        Invoke-DevHook
    }

    Show-DevSummary
}


# 仅供测试：设置了环境变量 DEV_CONFIG_INSTALL_LIBRARY=1 时，本文件被点号加载后
# 只定义常量和函数、不执行安装（tests/steps-ps.test.mjs 用它在 Linux 容器里
# 直接调用各步骤函数，并用替身函数替换有副作用的操作）。
if ($env:DEV_CONFIG_INSTALL_LIBRARY -eq '1') {
    return
}

try {
    Main
    # mise install 失败就说明工具有没装上的（即使列不出具体是哪个），以退出码 1
    # 结束：其余步骤都已完成，解决后重新运行脚本即可补装（幂等）。管道模式
    # （脚本被 iex 执行，$PSCommandPath 为空）不能 exit，否则会关掉使用者的会话。
    if ($script:ToolsInstallFailed -and $PSCommandPath) {
        exit 1
    }
} catch {
    if ($script:DevStopped) {
        # 本脚本主动报的错：只打印那一行消息
        [Console]::Error.WriteLine($_.Exception.Message)
    } else {
        # 不是本脚本主动报的错：连同出错位置一起输出，便于排查
        [Console]::Error.WriteLine("install.ps1: 发生意外错误: $($_.Exception.Message)")
        [Console]::Error.WriteLine($_.ScriptStackTrace)
    }
    if ($PSCommandPath) {
        exit 1
    }
    # 管道模式（脚本文本被 iex 执行）：不能 exit，否则会关掉使用者的会话；重新抛出
    throw
}

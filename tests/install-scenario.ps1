#Requires -Version 7.0
<#
# ==============================================================================
#
#          install-scenario.ps1 —— 第 3 层：真实安装冒烟场景（PowerShell）
#
#   install-scenario.sh 的 PowerShell 对应物。把 install.ps1 真实地完整跑一遍，
#   然后在安装出来的环境里做冒烟断言（tests/smoke-assert.ps1），最后测量 pwsh
#   启动耗时。与第 2 层的隔离测试互补：这里覆盖的是
#   「mise 安装、mise 下载 CLI 工具、$PROFILE 存根、执行策略、字体与注册表」
#   等真实安装路径。
#
#   用法:
#     pwsh -NoProfile -File tests/install-scenario.ps1          # 隔离模式
#     pwsh -NoProfile -File tests/install-scenario.ps1 -Full    # 全量模式（仅 Windows）
#
#   两种模式:
#     ▸ 隔离模式（默认）: 一切都在临时目录里。安装目标是 <工作目录>/home，
#       环境变量（HOME、XDG_*、Windows 上的 LOCALAPPDATA/APPDATA/TEMP/TMP 与
#       mise 的 MISE_*）全部重定向到目标目录，可以在任何有 pwsh 的机器上运行。
#     ▸ 全量模式（-Full，仅 Windows）: 不带 -Home 运行安装脚本，会改动当前
#       用户真实的配置（$PROFILE、执行策略、PSFzf 模块、字体和注册表）。
#       只在一次性的 CI 虚拟机上用；不要在自己的日常机器上运行。
#       非 Windows 上带 -Full 直接报错退出。
#
#   它做了什么:
#     1. 建一个临时工作目录（脚本退出时由 try/finally 删除，递归删除只作用于
#        自己刚建的、名字以 dev-config-smoke- 开头的目录），把被测仓库复制到
#        工作目录下的 repo/（不含 .git；仓库可能是只读挂载的，必须先复制），
#        并在非 Windows 上先把 $env:HOME 指到工作目录下的 host-home/——pwsh
#        启动时会往 $HOME 写一些缓存，不能让它写到真实用户目录；
#     2. 准备子进程环境（隔离模式把 HOME / XDG_* / MISE_* 等重定向到安装目标
#        目录；全量模式只设 git 身份与断言用的 DEV_CONFIG_SMOKE_*）；
#     3. 第一步：真实安装——隔离模式下先用官方脚本把 mise 装进目标目录
#        （install.ps1 在非 Windows 上不自动安装 mise），再在子进程里运行
#        仓库副本里的 install.ps1（子进程的 stdin/stdout/stderr 都重定向，
#        输出原样转发）；
#     4. 第二步：冒烟断言（仅安装成功后）——同样用重定向了 stdio 的子进程，
#        隔离模式先点号加载生成的 $PROFILE 存根，再点号加载
#        tests/smoke-assert.ps1（交互式配置的显式加载与 PSReadLine 的探测都在
#        断言脚本内部完成），按其 $smoke_failed 判断成败；隔离模式下该子进程
#        的 stderr 必须为空；
#     5. 第三步：pwsh 启动耗时（3 次，仅信息输出，不作为判定条件）。
#
#   本脚本不会碰当前用户真实的 $HOME：安装目标是临时工作目录下的 home/
#   （全量模式除外——它就是设计给一次性虚拟机改真实配置用的）。
#
#   环境变量:
#     DEV_CONFIG_SRC        被测仓库的位置（默认为本脚本所在目录的上一级）
#     DEV_CONFIG_TEST_TOOLS mise 工具列表（逗号分隔，默认隔离模式
#                           starship,zoxide,fzf,atuin；全量模式再加上 node）。
#                           值为 all 时运行安装脚本不带 -Tools——安装
#                           .config/mise/config.toml 里的全部工具，即真实
#                           用户不带参数安装时的默认路径（CI 的
#                           install-full-tools 任务用它验证这条默认路径）
#
#   退出码: 0 通过，1 失败。
# ==============================================================================
#>

[CmdletBinding()]
param([switch]$Full)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest


## ☰ 辅助函数

function Show-DevSmokeStep {
    # 打印步骤分隔行（与 install-scenario.sh 的 step 一致）
    param([string]$Message)
    Write-Output ''
    Write-Output ('========== ' + $Message + ' ==========')
}

function Clear-DevSmokeWorkDir {
    # 删除本脚本自己刚建的工作目录。递归删除只作用于名字以 dev-config-smoke-
    # 开头的目录（先核对名字再删），其余一律不动
    param([string]$Path)
    if (-not (Split-Path -Leaf $Path).StartsWith('dev-config-smoke-')) { return }
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return }
    [IO.Directory]::Delete($Path, $true)
}

function Invoke-DevSmokeChild {
    # 启动一个重定向了 stdin/stdout/stderr 的子进程，等待结束后把 stdout 与
    # stderr 原样转发到本进程的控制台，返回退出码与两路输出。环境变量直接
    # 继承本进程（调用前把需要的变量设到 $env: 上）。
    # 用 ArgumentList 逐项传参（含引号的脚本文本作为单独一项，不手工拼命令行）。
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [Parameter(Mandatory = $true)]
        [string[]]$ArgumentList,
        [Parameter(Mandatory = $true)]
        [string]$WorkingDirectory
    )
    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $FilePath
    foreach ($arg in $ArgumentList) {
        $null = $startInfo.ArgumentList.Add($arg)
    }
    $startInfo.WorkingDirectory = $WorkingDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $startInfo.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    $null = $process.Start()
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $errTask = $process.StandardError.ReadToEndAsync()
    $process.StandardInput.Close()
    $process.WaitForExit()
    $stdoutText = $outTask.GetAwaiter().GetResult()
    $stderrText = $errTask.GetAwaiter().GetResult()
    [Console]::Out.Write($stdoutText)
    if (-not [string]::IsNullOrEmpty($stderrText)) {
        [Console]::Out.Write($stderrText)
    }
    return @{ ExitCode = $process.ExitCode; StdOut = $stdoutText; StdErr = $stderrText }
}


## ☰ 前置检查与临时目录

# 全量模式仅限 Windows（它改动的是当前用户真实的配置）
if ($Full -and -not $IsWindows) {
    [Console]::Error.WriteLine('install-scenario.ps1: -Full 全量模式仅支持 Windows（它会改动当前用户真实的配置，只在一次性的 CI 虚拟机上用）')
    exit 1
}

# 被测仓库的位置：DEV_CONFIG_SRC 优先，否则取本脚本所在目录的上一级
$src = [Environment]::GetEnvironmentVariable('DEV_CONFIG_SRC')
if ([string]::IsNullOrEmpty($src)) {
    $src = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
}

# 临时工作目录：脚本退出（含出错）时由 try/finally 删除
$work = Join-Path ([IO.Path]::GetTempPath()) ('dev-config-smoke-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null
# 非 Windows 上先把 $env:HOME 指到工作目录下的 host-home/：pwsh 启动时会往
# $HOME 写一些缓存，不能让它写到真实用户目录
if (-not $IsWindows) {
    $env:HOME = Join-Path $work 'host-home'
    New-Item -ItemType Directory -Path $env:HOME -Force | Out-Null
}

try {
    ## ☰ 准备：仓库副本与安装目标目录

    Show-DevSmokeStep '准备：复制仓库副本（不含 .git），建安装目标目录'
    $repo = Join-Path $work 'repo'
    $target = Join-Path $work 'home'
    New-Item -ItemType Directory -Path $repo -Force | Out-Null
    New-Item -ItemType Directory -Path $target -Force | Out-Null
    foreach ($entry in @(Get-ChildItem -LiteralPath $src -Force)) {
        if ($entry.Name -eq '.git') { continue }
        Copy-Item -LiteralPath $entry.FullName -Destination (Join-Path $repo $entry.Name) -Recurse
    }
    # $PROFILE 存根的位置（隔离模式；全量模式由 PowerShell 自己决定）
    $stub = Join-Path (Join-Path (Join-Path $target 'Documents') 'PowerShell') 'profile.ps1'

    ## ☰ 工具集与环境变量

    # 工具集：DEV_CONFIG_TEST_TOOLS（逗号分隔）覆盖；默认隔离模式是
    # starship,zoxide,fzf,atuin，全量模式再加上 node。值为 all 时不带 -Tools
    # 运行安装脚本（安装配置里的全部工具，即真实用户不带参数安装时的默认
    # 路径；其它取值的行为不变）。
    $toolList = [Environment]::GetEnvironmentVariable('DEV_CONFIG_TEST_TOOLS')
    if ([string]::IsNullOrEmpty($toolList)) {
        $toolList = if ($Full) { 'starship,zoxide,fzf,atuin,node' } else { 'starship,zoxide,fzf,atuin' }
    }
    $allTools = ($toolList -eq 'all')

    # 子进程继承本进程的环境变量，所以直接设置在 $env: 上
    if (-not $Full) {
        # 隔离模式：一切重定向到安装目标目录
        $env:HOME = $target
        if ($IsWindows) { $env:USERPROFILE = $target }
        $env:XDG_CACHE_HOME = Join-Path $target '.cache'
        $env:XDG_DATA_HOME = Join-Path $target '.local/share'
        $env:XDG_STATE_HOME = Join-Path $target '.local/state'
        if ($IsWindows) {
            $env:LOCALAPPDATA = Join-Path $target 'AppData/Local'
            $env:APPDATA = Join-Path $target 'AppData/Roaming'
            # .NET 的 GetTempPath 直接用 TEMP/TMP 的值、不会自己建目录
            New-Item -ItemType Directory -Path (Join-Path $target 'tmp') -Force | Out-Null
            $env:TEMP = Join-Path $target 'tmp'
            $env:TMP = Join-Path $target 'tmp'
        }
        $env:POWERSHELL_UPDATECHECK = 'Off'
        # 静默 mise 的进度与警告输出（隔离模式的冒烟子进程 stderr 必须为空，
        # mise 的 WARN（如解析未安装工具版本时的网络超时）不算配置加载错误，
        # 也不该让它让冒烟结果随网络抖动）
        $env:MISE_QUIET = '1'
        # mise 的目录变量与 install.ps1 的 Add-DevMiseEnvironment（-Home 模式）
        # 保持一致：安装时 mise 的数据目录被重定向到 AppData/Local（模拟
        # Windows 布局），而 Linux 上 mise 的默认目录是 XDG 目录——冒烟会话
        # 必须看到同一套目录才能找到已安装的工具
        $env:MISE_CONFIG_DIR = Join-Path $target '.config/mise'
        $env:MISE_DATA_DIR = Join-Path $target 'AppData/Local/mise'
        $env:MISE_STATE_DIR = Join-Path $target '.local/state/mise'
        $env:MISE_CACHE_DIR = Join-Path $target 'AppData/Local/mise/cache'
        $env:MISE_TMP_DIR = Join-Path $target 'AppData/Local/mise/tmp'
    }
    # git 身份：不含 @ 的假值，不指向任何真实邮箱
    $env:DEV_CONFIG_GIT_NAME = 'smoke-user'
    $env:DEV_CONFIG_GIT_EMAIL = 'addr.example.invalid'
    # 冒烟断言用的变量
    $env:DEV_CONFIG_SMOKE_GIT_NAME = 'smoke-user'
    if ($Full) {
        # 全量模式的安装目标 = 当前用户的真实 HOME
        $env:DEV_CONFIG_SMOKE_HOME = [Environment]::GetFolderPath('UserProfile')
        $env:DEV_CONFIG_SMOKE_FULL = '1'
    } else {
        $env:DEV_CONFIG_SMOKE_HOME = $target
    }
    # PATH：非 Windows 用固定的系统目录；Windows 沿用当前 PATH
    if (-not $IsWindows) {
        $env:PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
    }

    ## ☰ 第一步：安装

    Show-DevSmokeStep '第一步：运行 install.ps1 真实安装（隔离模式目标 = 临时目录 / 全量模式目标 = 真实 HOME）'
    $installOk = $true
    $pwshExe = (Get-Process -Id $PID).Path
    $installPs1 = Join-Path $repo 'install.ps1'

    if (-not $Full -and -not $IsWindows) {
        # 隔离模式、非 Windows：install.ps1 不自动安装 mise（见其 Add-DevMise
        # 的说明），先把 mise 装进目标目录（官方安装脚本）
        $misePath = Join-Path (Join-Path $target '.local/bin') 'mise'
        Show-DevSmokeStep '第一步（前置）：安装 mise 到临时目录（官方安装脚本）'
        $bootstrap = Invoke-DevSmokeChild -FilePath (Get-Command -Name bash).Source -ArgumentList @(
            '-c',
            'curl -fsSL https://mise.run | MISE_INSTALL_PATH="$1" MISE_INSTALL_HELP=0 sh',
            '-',
            $misePath
        ) -WorkingDirectory $work
        if ($bootstrap.ExitCode -ne 0) {
            # mise 引导失败时安装类步骤只能警告着跳过（install.ps1 仍会以 0
            # 退出），冒烟断言必然全线失败——这里直接判定安装步失败
            $installOk = $false
            [Console]::Error.WriteLine(('install-scenario.ps1: mise 安装失败（退出码 {0}），跳过 install.ps1' -f $bootstrap.ExitCode))
        }
    }

    # 运行安装脚本（子进程；工作目录 = 临时工作目录，不能是仓库目录里面）。
    # DEV_CONFIG_TEST_TOOLS=all 时不带 -Tools：安装配置里的全部工具
    if ($installOk) {
        $installArgs = if ($Full) {
            if ($allTools) {
                @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installPs1, '-Yes')
            } else {
                @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $installPs1, '-Yes', '-Tools', $toolList)
            }
        } else {
            if ($allTools) {
                @('-NoProfile', '-File', $installPs1, '-Home', $target, '-Yes', '-Skip', 'font')
            } else {
                @('-NoProfile', '-File', $installPs1, '-Home', $target, '-Yes', '-Tools', $toolList, '-Skip', 'font')
            }
        }
        $installResult = Invoke-DevSmokeChild -FilePath $pwshExe -ArgumentList $installArgs -WorkingDirectory $work
        if ($installResult.ExitCode -eq 0) {
            $installOk = $true
        } else {
            $installOk = $false
            [Console]::Error.WriteLine(('install-scenario.ps1: 安装失败（install.ps1 退出码 {0}）' -f $installResult.ExitCode))
        }
    }

    ## ☰ 第二步：冒烟断言（仅安装成功后执行）

    $smokeOk = $false
    if ($installOk) {
        Show-DevSmokeStep '第二步：冒烟断言（tests/smoke-assert.ps1）'
        $assertScript = Join-Path $repo 'tests/smoke-assert.ps1'
        # 冒烟子进程的 -Command 只剩三段，语句之间用换行分隔：
        #   1) 隔离模式先点号加载生成的 $PROFILE 存根（它会点号加载仓库里的
        #      配置）；全量模式不带 -NoProfile，让存根由 PowerShell 自动加载，
        #      同时验证执行策略已放宽、profile 能自动加载；
        #   2) 点号加载冒烟断言脚本——交互式配置的显式加载与 PSReadLine 的
        #      探测都在断言脚本内部完成；冒烟会话的 PATH 与真实用户打开终端
        #      时一样（非 Windows 上只有系统目录，<home>/.local/bin 由
        #      profile.ps1 自己加进去），mise 管理的工具能不能用起来，由配置
        #      自己负责；
        #   3) 按断言脚本的 $smoke_failed 退出。
        # ArgumentList 逐项传参：整段脚本文本是单独一项，不手工拼命令行
        $smokeCmdParts = [System.Collections.Generic.List[string]]::new()
        if (-not $Full) {
            $smokeCmdParts.Add(('. ''{0}''' -f $stub))
        }
        $smokeCmdParts.Add(('. ''{0}''' -f $assertScript))
        $smokeCmdParts.Add('exit $smoke_failed')
        $smokeCmd = ($smokeCmdParts -join "`n")
        if ($Full) {
            $smokeArgs = @('-NoLogo', '-Command', $smokeCmd)
        } else {
            $smokeArgs = @('-NoProfile', '-Command', $smokeCmd)
        }
        $smokeResult = Invoke-DevSmokeChild -FilePath $pwshExe -ArgumentList $smokeArgs -WorkingDirectory $work
        $smokeOk = ($smokeResult.ExitCode -eq 0)
        # 隔离模式的冒烟子进程 stderr 必须为空：加载配置是脚本式调用，
        # 不应该有任何错误输出
        if ($smokeOk -and -not $Full -and -not [string]::IsNullOrEmpty($smokeResult.StdErr)) {
            $smokeOk = $false
            [Console]::Error.WriteLine('install-scenario.ps1: 冒烟会话产生了错误输出（stderr 应为空）')
        }
        if (-not $smokeOk) {
            [Console]::Error.WriteLine('install-scenario.ps1: 冒烟断言未全部通过')
        }
    }

    ## ☰ 第三步：启动耗时（仅信息输出，不作判定）

    if ($installOk) {
        Show-DevSmokeStep '第三步：pwsh 启动耗时（3 次，仅供参考）'
        for ($i = 1; $i -le 3; $i++) {
            $timingCmd = 'exit'
            if (-not $Full) {
                # 隔离模式命令里先点号加载存根（与真实启动的 profile 路径一致）
                $timingCmd = '. ''' + $stub + '''; exit'
            }
            $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
            $null = Invoke-DevSmokeChild -FilePath $pwshExe -ArgumentList @('-NoLogo', '-Command', $timingCmd) -WorkingDirectory $work
            $stopwatch.Stop()
            Write-Output ('第 {0}/3 次: {1:F3} 秒' -f $i, $stopwatch.Elapsed.TotalSeconds)
        }
    }

    ## ☰ 汇总

    Show-DevSmokeStep '汇总'
    if ($installOk -and $smokeOk) {
        Write-Output '第 3 层安装冒烟场景（PowerShell）通过：真实安装 + 冒烟断言全部通过'
        exit 0
    }
    [Console]::Error.WriteLine(('第 3 层安装冒烟场景（PowerShell）失败: install_ok={0} smoke_ok={1}' -f $installOk, $smokeOk))
    exit 1
} finally {
    Clear-DevSmokeWorkDir -Path $work
}

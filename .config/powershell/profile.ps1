# ==============================================================================
#
#                      PowerShell 7 配置入口 (profile.ps1)
#
#   所有宿主（Windows 终端控制台、VS Code 集成终端等）都会加载本文件。
#   install.ps1 会在 $PROFILE 处放一个存根，存根最终点号加载到这里。
#   因此本文件只负责准备环境变量、定位仓库和装载各模块；
#   提示符与工具初始化一律放在 profile.interactive.ps1（仅交互式会话加载），
#   保证脚本式的非交互调用（CI、任务计划）启动快、无副作用。
#
#   模块装载顺序: aliases.ps1 -> functions/*.ps1 -> os/windows.ps1 (仅 Windows)
#                 -> profile.interactive.ps1 (仅交互式) -> local.ps1 (最后)
#
# ==============================================================================


## 一、定位仓库根目录

# 功能：解析出仓库根目录并写入 DEV_CONFIG_ROOT。
#       ▸ 原因: install.ps1 把仓库的 .config/powershell 以 junction 链接到
#         $HOME\.config\powershell，经链接访问时 $PSScriptRoot 的上一级是
#         $HOME 而不是仓库根目录。所以先用 .NET 的 DirectoryInfo.LinkTarget
#         判断本文件所在目录是否为链接，是的话用 ResolveLinkTarget($true)
#         解析出最终真实路径。
#       ▸ 真实路径是 <仓库根>\.config\powershell，向上两级才是仓库根目录
#         （.config 这一层不是仓库根）。aliases.tsv、bin/、.config/starship.toml
#         都以仓库根为基准，与 zsh 一侧的 DEV_CONFIG_ROOT 含义保持一致。
#       ▸ 同时设置 $env:DEV_CONFIG_ROOT，让 aliases.ps1 等模块和子进程都能读到。
$devProfileItem = Get-Item -LiteralPath $PSScriptRoot
if ($null -ne $devProfileItem.LinkTarget) {
    $devProfileItem = $devProfileItem.ResolveLinkTarget($true)
}
$env:DEV_CONFIG_ROOT = Split-Path -Parent (Split-Path -Parent $devProfileItem.FullName)


## 二、XDG 目录变量

# 功能：遵循 XDG 基本目录规范，与 .zshenv 里的定义保持一致。
#       已设置的值保留不动，只补默认值。
#       ▸ 仅限非 Windows: mise 在 Windows 上同样读取这些变量——数据目录取
#         XDG_DATA_HOME/mise、配置目录取 XDG_CONFIG_HOME/mise；而安装脚本
#         不带 profile 运行，mise 按它自己的默认位置把工具装进
#         %LOCALAPPDATA%\mise。profile 一旦在 Windows 上补出 XDG_DATA_HOME，
#         加载了 profile 的会话就会改去 ~/.local/share/mise 找工具，与安装
#         时的目录对不上，出现「is not a mise bin」一类的错误。Linux / macOS
#         上 XDG 变量的默认值恰好就是 mise 的默认目录，没有这个问题；
#         Windows 上让 mise 使用它自己的默认位置。
if (-not $IsWindows) {
    if ([string]::IsNullOrEmpty($env:XDG_CONFIG_HOME)) { $env:XDG_CONFIG_HOME = Join-Path $HOME '.config' }
    if ([string]::IsNullOrEmpty($env:XDG_CACHE_HOME)) { $env:XDG_CACHE_HOME = Join-Path $HOME '.cache' }
    if ([string]::IsNullOrEmpty($env:XDG_DATA_HOME)) { $env:XDG_DATA_HOME = Join-Path $HOME '.local/share' }
    # 运行时状态文件（历史等）的目录
    if ([string]::IsNullOrEmpty($env:XDG_STATE_HOME)) { $env:XDG_STATE_HOME = Join-Path $HOME '.local/state' }
}


## 三、PATH

# 功能：把 $HOME/.local/bin 加到 PATH 最前面，并对 PATH 去重。
#       ▸ 去重保留先后顺序（先出现的留下），比较时不区分大小写，
#         因为 Windows 的路径大小写不敏感。
$devLocalBin = Join-Path (Join-Path $HOME '.local') 'bin'
$devSeenPath = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$devNewPath = [System.Collections.Generic.List[string]]::new()
foreach ($devSegment in @($devLocalBin) + @($env:PATH -split [IO.Path]::PathSeparator)) {
    if (-not [string]::IsNullOrEmpty($devSegment) -and $devSeenPath.Add($devSegment)) {
        $devNewPath.Add($devSegment)
    }
}
$env:PATH = $devNewPath -join [IO.Path]::PathSeparator


## 四、Starship 配置文件位置

# 功能：把 STARSHIP_CONFIG 指向仓库里的 .config/starship.toml。
#       ▸ 原因: Windows 上 links.tsv 没有为 starship.toml 建链接（Windows 的
#         junction 只能链接目录，单个文件链不了），所以用环境变量直接指向
#         仓库里的文件。
$env:STARSHIP_CONFIG = Join-Path $env:DEV_CONFIG_ROOT '.config/starship.toml'


## 五、装载各模块

# 功能：加载别名表（aliases.tsv 的 pwsh 加载器）。
. (Join-Path $PSScriptRoot 'aliases.ps1')

# 功能：加载 functions 目录下的全部函数模块（按文件名顺序）。
foreach ($devModule in @(Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'functions') -Filter '*.ps1' -File -ErrorAction SilentlyContinue)) {
    . $devModule.FullName
}

# 功能：按系统加载专属设置（对应 zsh 的 os/darwin.zsh / os/linux.zsh）。
if ($IsWindows) {
    . (Join-Path $PSScriptRoot 'os/windows.ps1')
}


## 六、交互式会话才加载的配置

# 功能：仅在交互式会话里加载 profile.interactive.ps1（提示符、按键、工具初始化）。
#       ▸ 原因: pwsh 每次启动都会加载 profile，包括脚本式的一次性调用
#         （pwsh -Command / -File、VS Code 任务、CI）。这些调用一旦也走交互式
#         配置，会多花几百毫秒，还会把欢迎语打印进脚本输出。
#       ▸ 判定要同时满足四个条件:
#           1) 宿主是控制台 (ConsoleHost) 或 VS Code 集成终端。后者的准确宿主名是
#              'Visual Studio Code Host'（PowerShell/vscode-powershell 的
#              src/session.ts 以 -HostName 'Visual Studio Code Host' 启动它）；
#           2) [Environment]::UserInteractive 为真——处在可交互登录的会话里，
#              排除任务计划、服务等非交互会话；
#           3) 标准输入没有被重定向；4) 标准输出没有被重定向。
#              ▸ 说明: 只靠第 2 条不够。它在 stdin/stdout 都被重定向时仍可能为真
#              （Linux 上实测恒为真；Windows 上只要处在已登录的交互会话里就为真，
#              包括从终端或 VS Code 派生出的 pwsh -Command 子进程），所以必须用
#              3)、4) 把管道和文件重定向的调用排除掉。
#       ▸ 已知限制: 通过 SSH 登录 Windows 时窗口站不可见，第 2 条为假，交互式
#         配置不会自动加载；确实需要时在 local.ps1 里手动点号加载
#         profile.interactive.ps1。
if (
    @('ConsoleHost', 'Visual Studio Code Host') -contains $Host.Name -and
    [Environment]::UserInteractive -and
    -not [Console]::IsInputRedirected -and
    -not [Console]::IsOutputRedirected
) {
    . (Join-Path $PSScriptRoot 'profile.interactive.ps1')
}


## 七、本机专属配置

# 功能：加载 local.ps1（不入库，由使用者从 local.ps1.example 复制而来）。
#       ▸ 原因: local.ps1 存放本机专属配置，必须最后加载才能覆盖前面的任何设置。
$devLocalProfile = Join-Path $PSScriptRoot 'local.ps1'
if (Test-Path -LiteralPath $devLocalProfile -PathType Leaf) {
    . $devLocalProfile
}

# 功能：清理本文件用过的临时变量，保持会话环境干净。
Remove-Variable -ErrorAction SilentlyContinue -Name devProfileItem, devLocalBin, devSeenPath, devNewPath, devSegment, devModule, devLocalProfile

# ==============================================================================
# smoke-assert.ps1 —— 第 3 层冒烟断言（由 tests/install-scenario.ps1 加载）
#
# 加载上下文：install-scenario.ps1 用重定向了 stdin/stdout/stderr 的 pwsh 子进程
# 运行本文件的调用方。隔离模式：
#   pwsh -NoProfile -Command ". '<安装目标>/Documents/PowerShell/profile.ps1'; \
#     . '<repo>/tests/smoke-assert.ps1'; exit $smoke_failed"
# 先点号加载生成的 $PROFILE 存根（它会点号加载仓库里的 profile.ps1），再点号
# 加载本文件。全量模式不带 -NoProfile，由 PowerShell 自动加载存根后只点号加载
# 本文件（同时验证执行策略已放宽、profile 能自动加载）。子进程的 stdin/stdout
# 都是重定向的，所以 profile.ps1 的交互式判定不成立——脚本式会话不会自动
# 加载交互式配置：本文件先断言这一点（断言 12），然后自己显式点号加载
# profile.interactive.ps1 再做后面的断言。另外，Get-PSReadLineKeyHandler 返回
# 的处理器对象里描述文字在 Function 属性上（BriefDescription 为空），断言 15
# 按此读取。
#
# 每条断言打印 PASS/FAIL 加中文说明，并累加 $script:smoke_passed /
# $script:smoke_failed；文件末尾打印汇总。调用方以 $smoke_failed 作为退出码
# （0 = 全部通过）。$ErrorActionPreference 设为 Stop：断言过程中抛出的异常
# 由 Assert-Smoke 捕获并计为失败；显式加载交互式配置的异常记入
# $devInteractiveError，由断言 13 检查；其余位置（含本文件被点号加载的过程）
# 的异常直接抛给调用方。
# ==============================================================================

$ErrorActionPreference = 'Stop'

# 静默 mise 的进度与警告输出：冒烟子进程的 stderr 必须为空（见文件头注释），
# mise 解析未安装工具版本时的网络超时警告（WARN 级）不算配置加载错误
$env:MISE_QUIET = '1'

$script:smoke_passed = 0
$script:smoke_failed = 0

# 断言结果输出：PASS / FAIL 加说明并累加对应计数器。条件是脚本块，在它被
# 创建的会话作用域里求值（可以看到本文件的顶层变量）；求值抛出的异常计为
# 失败，异常消息附在 FAIL 行后面
function Assert-Smoke {
    param(
        [Parameter(Mandatory = $true, Position = 0)]
        [string]$Description,
        [Parameter(Mandatory = $true, Position = 1)]
        [scriptblock]$Condition
    )
    $ok = $false
    $detail = ''
    try {
        $ok = [bool](& $Condition)
    } catch {
        $detail = '（异常: ' + $_.Exception.Message + '）'
    }
    if ($ok) {
        $script:smoke_passed += 1
        Write-Output ('PASS: ' + $Description)
    } else {
        $script:smoke_failed += 1
        Write-Output ('FAIL: ' + $Description + $detail)
    }
}


## 环境变量与公共路径

$root = $env:DEV_CONFIG_ROOT                          # 本次安装链接的仓库副本根目录
$home_ = $env:DEV_CONFIG_SMOKE_HOME                   # 本次安装的目标目录
$gitName = $env:DEV_CONFIG_SMOKE_GIT_NAME             # 安装时提供的 git 用户名
$isFull = ($env:DEV_CONFIG_SMOKE_FULL -eq '1')        # 全量模式
# 本地 AppData：全量模式是真实的 %LOCALAPPDATA%，隔离模式是安装目标目录下的对应位置
$localAppData = if ($isFull) { $env:LOCALAPPDATA } else { Join-Path $home_ 'AppData/Local' }
# mise 可执行文件（Windows 上带 .exe 后缀）
$miseExeName = if ($IsWindows) { 'mise.exe' } else { 'mise' }
$mise = Join-Path (Join-Path (Join-Path $home_ '.local') 'bin') $miseExeName


## 1-5：安装产物（仓库定位 / 链接 / mise 与工具）

# 1. DEV_CONFIG_ROOT 非空，并且它下面的 bin 目录存在
Assert-Smoke '1. DEV_CONFIG_ROOT 非空且 bin 目录存在' {
    (-not [string]::IsNullOrEmpty($root)) -and
    (Test-Path -LiteralPath (Join-Path $root 'bin') -PathType Container)
}

# 2. 仓库里的 .config/powershell/profile.ps1 是文件
Assert-Smoke '2. 仓库里的 .config/powershell/profile.ps1 是文件' {
    Test-Path -LiteralPath (Join-Path $root '.config/powershell/profile.ps1') -PathType Leaf
}

# 3. <home>/.config/powershell 是链接，解析后指向仓库里的 .config/powershell
Assert-Smoke '3. <home>/.config/powershell 是指向仓库 .config/powershell 的链接' {
    $devItem = Get-Item -LiteralPath (Join-Path $home_ '.config/powershell') -Force
    $devExpected = Join-Path $root '.config/powershell'
    (-not [string]::IsNullOrEmpty($devItem.LinkType)) -and
    ($devItem.ResolveLinkTarget($true).FullName -eq $devExpected)
}

# 4. mise 可执行文件存在（隔离模式装在 <home>/.local/bin 下）
Assert-Smoke '4. mise 可执行文件存在' {
    Test-Path -LiteralPath $mise -PathType Leaf
}

# 5. starship、zoxide、fzf、atuin 都能通过 mise 找到（mise 的警告输出已被
#    上面的 MISE_QUIET 静默）
foreach ($devTool in @('starship', 'zoxide', 'fzf', 'atuin')) {
    Assert-Smoke ('5. mise 能找到 ' + $devTool) {
        $devPath = & $mise which $devTool
        (-not [string]::IsNullOrEmpty("$devPath")) -and
        (Test-Path -LiteralPath "$devPath" -PathType Leaf)
    }
}


## 6-9：别名函数与代理开关

# 6. 别名函数已定义，定义里调用对应的命令
Assert-Smoke '6. 函数 ll 已定义且定义里含 lsd' {
    $devCmd = Get-Command -Name ll -CommandType Function -ErrorAction SilentlyContinue
    ($null -ne $devCmd) -and ("$($devCmd.Definition)".Contains('lsd'))
}
Assert-Smoke '6. 函数 gs 已定义且定义里含 git status' {
    $devCmd = Get-Command -Name gs -CommandType Function -ErrorAction SilentlyContinue
    ($null -ne $devCmd) -and ("$($devCmd.Definition)".Contains('git status'))
}
Assert-Smoke '6. 函数 gpush 已定义且定义里含 git push' {
    $devCmd = Get-Command -Name gpush -CommandType Function -ErrorAction SilentlyContinue
    ($null -ne $devCmd) -and ("$($devCmd.Definition)".Contains('git push'))
}
Assert-Smoke '6. 函数 .. 已定义且定义里含 cd ..' {
    $devCmd = Get-Command -Name '..' -CommandType Function -ErrorAction SilentlyContinue
    ($null -ne $devCmd) -and ("$($devCmd.Definition)".Contains('cd ..'))
}

# 7. 这套配置没有劫持内置命令：gc 仍是 Get-Content 的内置别名；ls 不是函数。
#    ls 是 Windows pwsh 的内置别名（Get-ChildItem），Unix 的 pwsh 刻意不定义
#    它（让真正的 /bin/ls 工作），所以 Windows 上断言别名定义，其它平台只
#    断言它不是函数
Assert-Smoke '7. gc 仍是内置别名 Get-Content 且不是函数' {
    ((Get-Alias gc).Definition -eq 'Get-Content') -and
    ($null -eq (Get-Command -Name gc -CommandType Function -ErrorAction SilentlyContinue))
}
if ($IsWindows) {
    Assert-Smoke '7. ls 仍是内置别名 Get-ChildItem 且不是函数' {
        ((Get-Alias ls).Definition -eq 'Get-ChildItem') -and
        ($null -eq (Get-Command -Name ls -CommandType Function -ErrorAction SilentlyContinue))
    }
} else {
    Assert-Smoke '7. ls 不是函数（Unix 的 pwsh 没有 ls 内置别名，未被劫持）' {
        $null -eq (Get-Command -Name ls -CommandType Function -ErrorAction SilentlyContinue)
    }
}

# 8. 配置提供的函数都已定义
foreach ($devFn in @('proxy_on', 'proxy_off', 'proxy_status', 'mkcd', 'myip', 'greet_user', 'extract')) {
    Assert-Smoke ('8. 函数 ' + $devFn + ' 已定义') {
        $null -ne (Get-Command -Name $devFn -CommandType Function -ErrorAction SilentlyContinue)
    }
}

# 9. proxy_on 之后 HTTP_PROXY 非空，proxy_off 之后为空（函数自身的输出丢弃）
$null = proxy_on
Assert-Smoke '9. proxy_on 之后 HTTP_PROXY 非空' { -not [string]::IsNullOrEmpty($env:HTTP_PROXY) }
$null = proxy_off
Assert-Smoke '9. proxy_off 之后 HTTP_PROXY 为空' { [string]::IsNullOrEmpty($env:HTTP_PROXY) }


## 10-12：mkcd / starship 配置 / 交互式判定

# 10. mkcd 能创建目录并进入（在系统临时目录下建一个子目录；断言结束后回到
#     原来的目录，并删除自己刚建的 dev-config-smoke-mkcd-* 临时目录）
Assert-Smoke '10. mkcd 创建目录并进入' {
    $devOrig = (Get-Location).Path
    $devBase = Join-Path ([IO.Path]::GetTempPath()) ('dev-config-smoke-mkcd-' + [Guid]::NewGuid().ToString('N'))
    $devTarget = Join-Path $devBase 'target'
    try {
        mkcd $devTarget
        return ((Get-Location).Path -eq $devTarget)
    } finally {
        Set-Location -LiteralPath $devOrig
        if ((Split-Path -Leaf $devBase).StartsWith('dev-config-smoke-mkcd-')) {
            if (Test-Path -LiteralPath $devTarget -PathType Container) {
                [IO.Directory]::Delete($devTarget, $false)
            }
            if (Test-Path -LiteralPath $devBase -PathType Container) {
                [IO.Directory]::Delete($devBase, $false)
            }
        }
    }
}

# 11. STARSHIP_CONFIG 指向仓库里的 starship.toml，且文件存在
Assert-Smoke '11. STARSHIP_CONFIG 指向仓库里的 starship.toml 且文件存在' {
    $devExpected = Join-Path $root '.config/starship.toml'
    ("$env:STARSHIP_CONFIG" -eq $devExpected) -and
    (Test-Path -LiteralPath $devExpected -PathType Leaf)
}

# 12. 交互式配置没有被自动加载。profile.ps1 的交互式判定要求 stdin/stdout 都
#     没有被重定向（冒烟子进程两者都是重定向的），所以到这里 PSReadLine 应该
#     还没被加载——该会话里 PSReadLine 只由交互式配置导入。本条必须在下面
#     显式加载交互式配置之前求值
Assert-Smoke '12. 交互式配置没有被自动加载（profile 加载后 PSReadLine 未加载）' {
    $null -eq (Get-Module PSReadLine)
}


## 13：显式加载交互式配置并断言加载结果

# 功能：本文件自己显式点号加载交互式配置（输出丢弃，异常记入
#       $devInteractiveError，由断言 13 检查），加载动作必须排在断言 12 之后。
$devInteractiveError = ''
try {
    $null = . (Join-Path $root '.config/powershell/profile.interactive.ps1')
} catch {
    $devInteractiveError = $_.Exception.Message
}
$devLoadDesc = '13. 显式点号加载交互式配置不抛异常'
if (-not [string]::IsNullOrEmpty($devInteractiveError)) {
    $devLoadDesc = $devLoadDesc + '（异常: ' + $devInteractiveError + '）'
}
Assert-Smoke $devLoadDesc { [string]::IsNullOrEmpty($devInteractiveError) }
Assert-Smoke '13. 加载交互式配置后 MaximumHistoryCount 是 32767' { $MaximumHistoryCount -eq 32767 }


## 14：提示符链条（实测形态：zoxide 的 init 把当时的 prompt 存进全局变量
##     __zoxide_prompt_old 再定义 function global:prompt 包一层，函数体里
##     通过 $__zoxide_prompt_old 调用内层；mise 的 activate 把当时的 prompt
##     存进全局变量 __mise_pwsh_previous_prompt_function 也包一层；最内层是
##     starship 定义的 prompt，函数体里调用 starship。断言按「外 → 内」
##     逐层检查这三层包装都在）

# 14a. 最外层的 prompt 是 zoxide 的包装（定义里引用 __zoxide_prompt_old）
Assert-Smoke '14. 最外层 prompt 由 zoxide 包装（定义含 __zoxide_prompt_old）' {
    $devCmd = Get-Command -Name prompt -CommandType Function -ErrorAction SilentlyContinue
    ($null -ne $devCmd) -and ("$($devCmd.Definition)".Contains('__zoxide_prompt_old'))
}
# 14b. zoxide 存起来的内层提示符是 mise 的包装（引用 mise 的旧提示符变量）
Assert-Smoke '14. zoxide 的内层提示符是 mise 的包装（含 __mise_pwsh_previous_prompt_function）' {
    # zoxide 把当时的 prompt 存进了全局变量；用 PSVariable.GetValue 读取
    #（避免 $global: 语法触发 PSAvoidGlobalVars 告警）
    $devZoxideOld = $ExecutionContext.SessionState.PSVariable.GetValue('__zoxide_prompt_old')
    ($null -ne $devZoxideOld) -and
    ("$([string]$devZoxideOld)".Contains('__mise_pwsh_previous_prompt_function'))
}
# 14c. mise 存起来的内层提示符是 starship 的（定义里调用 starship）
Assert-Smoke '14. mise 的内层提示符是 starship 的（定义含 starship）' {
    # mise 把当时的 prompt 存进了全局变量，读取方式同上
    $devMisePrev = $ExecutionContext.SessionState.PSVariable.GetValue('__mise_pwsh_previous_prompt_function')
    ($null -ne $devMisePrev) -and ("$([string]$devMisePrev)".Contains('starship'))
}

# 15. atuin 接管了 Ctrl+r 历史搜索。Get-PSReadLineKeyHandler 返回的处理器
#     对象里描述文字在 Function 属性上（BriefDescription 为空，见文件头
#     注释），两个属性拼接后做包含判断
Assert-Smoke '15. atuin 接管了 Ctrl+r 历史搜索（处理器 Function 属性含 Atuin）' {
    $devHandlers = @(Get-PSReadLineKeyHandler -Chord Ctrl+r)
    (-join ($devHandlers | ForEach-Object { "$($_.Function) $($_.BriefDescription)" })) -like '*Atuin*'
}

# 16. greet_user 的输出含「欢迎回来」
Assert-Smoke '16. greet_user 输出含「欢迎回来」' {
    ([string]::Join("`n", @(greet_user))).Contains('欢迎回来')
}

# 17. myip --local 不联网，输出含「本地IP」。调用配置提供的函数本体（函数
#     内部会检查 node 与 DEV_CONFIG_ROOT）：当前 PATH 上没有 node 时先用 mise
#     找一次并把所在目录加进本会话的 PATH；仍找不到则按失败处理，描述里
#     写明原因
if ($null -eq (Get-Command -Name node -ErrorAction SilentlyContinue)) {
    $devNodePath = & $mise which node
    if (-not [string]::IsNullOrEmpty("$devNodePath")) {
        $env:PATH = (Split-Path -Parent "$devNodePath") + [IO.Path]::PathSeparator + $env:PATH
    }
}
$devMyipDesc = if ($null -eq (Get-Command -Name node -ErrorAction SilentlyContinue)) {
    '17. myip --local 输出含「本地IP」（失败原因: PATH 上没有 node，mise 也找不到 node）'
} else {
    '17. myip --local 输出含「本地IP」（不联网）'
}
Assert-Smoke $devMyipDesc {
    ([string]::Join("`n", @(myip --local))).Contains('本地IP')
}

# 18. git 能读到这套配置：core.autocrlf=true（os/windows.conf）、
#     user.name=安装时提供的姓名（identity.conf）、init.defaultBranch=main。
#     在系统临时目录下 git init 一个空仓库来读，不污染当前目录
Assert-Smoke ('18. git 能读到这套配置（autocrlf=true / user.name=' + $gitName + ' / defaultBranch=main）') {
    $devGitRepo = Join-Path ([IO.Path]::GetTempPath()) ('dev-config-smoke-git-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $devGitRepo -Force | Out-Null
    try {
        $null = & git -C $devGitRepo init
        if ($LASTEXITCODE -ne 0) { return $false }
        if ((& git -C $devGitRepo config core.autocrlf) -ne 'true') { return $false }
        if ((& git -C $devGitRepo config user.name) -ne $gitName) { return $false }
        return ((& git -C $devGitRepo config init.defaultBranch) -eq 'main')
    } finally {
        if ((Split-Path -Leaf $devGitRepo).StartsWith('dev-config-smoke-git-') -and
            (Test-Path -LiteralPath $devGitRepo -PathType Container)) {
            [IO.Directory]::Delete($devGitRepo, $true)
        }
    }
}

# 19. Windows Terminal 配色片段的链接存在（LocalAppData 按模式取真实值或
#     安装目标目录下的对应位置）
Assert-Smoke '19. Windows Terminal 配色片段的链接存在' {
    $devItem = Get-Item -LiteralPath (Join-Path $localAppData 'Microsoft/Windows Terminal/Fragments/dev-config') -Force
    -not [string]::IsNullOrEmpty($devItem.LinkType)
}


## 20：仅全量模式（真实 Windows 安装，改动当前用户的真实配置）

if ($isFull) {
    # 20a. 执行策略已放宽（profile 能自动加载的前提）
    Assert-Smoke '20. 执行策略是 RemoteSigned / Unrestricted / Bypass 之一' {
        @('RemoteSigned', 'Unrestricted', 'Bypass') -contains [string](Get-ExecutionPolicy)
    }
    # 20b. PSFzf 模块已安装并可加载（交互式配置在断言 13 里已 Import）
    Assert-Smoke '20. 加载交互式配置后 PSFzf 模块已加载' {
        $null -ne (Get-Module PSFzf)
    }
    # 20c. 四个字体文件在 %LOCALAPPDATA%\Microsoft\Windows\Fonts 下
    Assert-Smoke '20. 四个 Maple Mono NF CN 字体文件在 LOCALAPPDATA 的字体目录下' {
        $devFontDir = Join-Path $env:LOCALAPPDATA 'Microsoft/Windows/Fonts'
        foreach ($devFont in @(
            'MapleMono-NF-CN-Regular.ttf',
            'MapleMono-NF-CN-Italic.ttf',
            'MapleMono-NF-CN-Bold.ttf',
            'MapleMono-NF-CN-BoldItalic.ttf'
        )) {
            if (-not (Test-Path -LiteralPath (Join-Path $devFontDir $devFont) -PathType Leaf)) {
                return $false
            }
        }
        $true
    }
    # 20d. 注册表 Fonts 项存在，数据是对应字体文件的完整路径（分隔符统一成
    #     \ 后再比较；-eq 本身不区分大小写）
    Assert-Smoke '20. 注册表 Fonts 项指向四个字体文件的完整路径' {
        $devProps = Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts'
        $devFontDir = Join-Path $env:LOCALAPPDATA 'Microsoft/Windows/Fonts'
        $devExpected = [ordered]@{
            'Maple Mono NF CN (TrueType)'             = 'MapleMono-NF-CN-Regular.ttf'
            'Maple Mono NF CN Italic (TrueType)'      = 'MapleMono-NF-CN-Italic.ttf'
            'Maple Mono NF CN Bold (TrueType)'        = 'MapleMono-NF-CN-Bold.ttf'
            'Maple Mono NF CN Bold Italic (TrueType)' = 'MapleMono-NF-CN-BoldItalic.ttf'
        }
        foreach ($devName in $devExpected.Keys) {
            $devValue = $devProps.$devName
            if ([string]::IsNullOrEmpty("$devValue")) { return $false }
            $devWant = (Join-Path $devFontDir $devExpected[$devName]) -replace '/', '\'
            if (("$devValue" -replace '/', '\') -ne $devWant) { return $false }
        }
        $true
    }
}


## 汇总

Write-Output ''
Write-Output ("冒烟断言汇总: 通过 $script:smoke_passed 条, 失败 $script:smoke_failed 条")

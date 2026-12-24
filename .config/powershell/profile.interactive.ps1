# ==============================================================================
#
#                 PowerShell 7 交互式配置 (profile.interactive.ps1)
#
#   仅在交互式会话里由 profile.ps1 加载：提示符、按键与历史、各 CLI 工具的
#   初始化都在这里；脚本式的非交互调用（CI、任务计划）不会走到本文件。
#
#   加载顺序有讲究，链条是: mise hook-env（只把 mise 管理的工具路径与 mise
#   配置里的环境变量设好，不碰提示符）-> PSReadLine（按键与历史）-> PSFzf
#   （fzf 可用时接管 Tab 补全）-> starship（定义 prompt 函数）-> mise activate
#   （把当时的 prompt 包一层，用于在提示符显示时切换工具环境）-> zoxide
#   （保存当前 prompt 到 __zoxide_prompt_old 再包一层）-> atuin（接管 Ctrl+R
#   与上方向键）-> greet_user。
#   mise 出现两次是刻意的：开头的 hook-env 只负责把工具路径放进 PATH（PSFzf
#   导入时就要找到 fzf，starship 的初始化也依赖它），完整的 activate 必须排在
#   starship 之后才能包住它的 prompt。每一步都必须排在它要包装的东西之后，
#   顺序颠倒会断链。
#
#   下面的工具初始化使用 Invoke-Expression 执行「工具自己输出的初始化脚本」，
#   这是各工具官方文档要求的写法（starship / mise / zoxide / atuin）。
#   为通过 PSScriptAnalyzer 的 PSAvoidUsingInvokeExpression 规则，本文件顶部
#   用 SuppressMessageAttribute 做文件级抑制——这是 PSScriptAnalyzer 官方的
#   规则抑制机制，只作用于本文件，不改动任何全局规则配置。
# ==============================================================================
[System.Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSAvoidUsingInvokeExpression', '', Justification = '执行各工具官方文档要求的初始化脚本，脚本内容来自工具自身的 init 输出')]
param()


## 〇、让 mise 管理的工具进入 PATH（必须先于一切依赖它们的初始化）

# 功能：先执行一次 mise 的 hook-env，把它管理的工具路径（以及 mise 配置里的
#       环境变量）设好，但不碰提示符。
#       ▸ 原因: starship、fzf、zoxide、atuin 都由 mise 安装，新会话里它们不在
#         PATH 上。PSFzf 在导入时就要求能找到 fzf（找不到会直接抛错），
#         starship 的初始化又必须排在 mise activate 之前（后者会包装当时的
#         prompt）。所以先用 hook-env 把 PATH 准备好，完整的 mise activate
#         放在 starship 之后。
#       ▸ 代价: 多启动一次 mise（十几毫秒）。没有 mise 时跳过，各工具仍可通过
#         系统 PATH 上的安装正常初始化。
if (Get-Command -Name mise -ErrorAction SilentlyContinue) {
    $devMiseEnv = & mise hook-env -s pwsh
    if ($LASTEXITCODE -eq 0 -and $devMiseEnv) {
        ($devMiseEnv | Out-String) | Invoke-Expression
    }
    Remove-Variable -Name devMiseEnv -ErrorAction SilentlyContinue
}


## 一、PSReadLine：按键、历史与内联预测

# 功能：PSReadLine 可用时配置交互体验；不可用时整段跳过，不报错。
if (Get-Module -ListAvailable -Name PSReadLine) {
    Import-Module PSReadLine

    # 功能：Emacs 编辑模式。让 Ctrl+A / Ctrl+E / Ctrl+W 等快捷键和 zsh 的默认键位一致。
    Set-PSReadLineOption -EditMode Emacs

    # 功能：基于历史的灰色内联预测。对应 zsh 的 zsh-autosuggestions。
    #       ▸ 说明: 内联预测是可选功能。Windows 上当控制台输出不支持虚拟终端
    #         序列、或输出被重定向时，设置 -PredictionSource 会抛终止性错误，
    #         把后面的历史容量、starship / mise / zoxide / atuin 等初始化全部
    #         拖垮。这里用 try/catch 跳过：预测不可用时经 Write-Verbose 记录
    #         原因（-Verbose 时可见），不让异常继续抛出。
    try {
        Set-PSReadLineOption -PredictionSource History
    } catch {
        Write-Verbose "内联预测不可用，已跳过: $($_.Exception.Message)"
    }

    # 功能：历史去重、逐条落盘、容量上限。
    #       ▸ 说明: MaximumHistoryCount 是 PowerShell 的内建变量，这里取它
    #         允许的最大值 32767——PowerShell 对这个变量有硬性校验，
    #         设 100000 这类更大的值会直接被拒绝（zsh 一侧没有此限制）。
    Set-PSReadLineOption -HistoryNoDuplicates
    Set-PSReadLineOption -HistorySaveStyle SaveIncrementally
    $MaximumHistoryCount = 32767

    # 功能：以空格开头的命令不进历史（对应 zsh 的 hist_ignore_space）；
    #       去掉首尾空白后不足两个字符的也不进（单个字符没有回放价值）。
    Set-PSReadLineOption -AddToHistoryHandler {
        param([string]$line)
        if ($line.StartsWith(' ')) { return $false }
        return ($line.Trim().Length -ge 2)
    }

    # 功能：显式关闭屏幕阅读器模式。
    #       ▸ 原因: PSReadLine 2.4.5 有一个未修复的回归，会误判为屏幕阅读器
    #         模式导致内联预测不显示，见
    #         https://github.com/PowerShell/PSReadLine/issues/5116
    Set-PSReadLineOption -EnableScreenReaderMode:$false

    # 功能：内联预测用暗灰色，和 zsh-autosuggestions 的观感一致。
    #       ▸ 说明: 这个颜色只对内联预测有意义，与上面的 -PredictionSource
    #         一样包进 try/catch——预测不可用时静默跳过，不让终端报错。
    try {
        Set-PSReadLineOption -Colors @{ InlinePrediction = 'DarkGray' }
    } catch {
        Write-Verbose "内联预测颜色设置不可用，已跳过: $($_.Exception.Message)"
    }

    # 功能：Tab 补全。装了 PSFzf 模块且 PATH 上找得到 fzf 时，用 fzf 做模糊
    #       补全（对应 zsh 的 fzf-tab）；否则退回 PowerShell 自带的
    #       MenuComplete（列表式补全菜单）。
    #       ▸ 注意: PSFzf 这里只开 TabExpansion，不要让它绑定 Ctrl+R——
    #         反向历史搜索只交给 atuin。
    #       ▸ 原因: PSFzf 在导入时就要在 PATH 上找到 fzf（模块源码里的
    #         FindFzf 找不到会直接抛错），所以除了开头的 hook-env，这里导入
    #         前再确认一次 fzf 可用，导入过程整体套 try/catch 兜底——任何
    #         一步失败都退回 MenuComplete，不让终端每次启动都报错。
    if ((Get-Module -ListAvailable -Name PSFzf) -and
        (Get-Command -Name fzf -ErrorAction SilentlyContinue)) {
        try {
            Import-Module PSFzf -ErrorAction Stop
            Set-PsFzfOption -TabExpansion
        } catch {
            Set-PSReadLineKeyHandler -Key Tab -Function MenuComplete
        }
    } else {
        Set-PSReadLineKeyHandler -Key Tab -Function MenuComplete
    }
}


## 二、starship：提示符

# 功能：初始化 starship，它会在全局作用域定义 prompt 函数。
#       ▸ 依赖: 需要预先安装 starship 并配好 Nerd Font 才能完美显示图标。
if (Get-Command -Name starship -ErrorAction SilentlyContinue) {
    Invoke-Expression (&starship init powershell)
}


## 三、mise：开发工具版本管理

# 功能：初始化 mise，加载时立即把 mise 管理的工具路径写进 PATH。
#       ▸ 顺序: 必须在 starship 之后——mise activate 会保存当前的 prompt
#         函数并包一层，在每次显示提示符时检查目录、切换工具环境，
#         排在后面才能包住 starship 的 prompt。
if (Get-Command -Name mise -ErrorAction SilentlyContinue) {
    (&mise activate pwsh) | Out-String | Invoke-Expression
}


## 四、zoxide：智能 cd

# 功能：初始化 zoxide，提供 z 跳转命令。
#       ▸ 顺序: 必须在 starship 和 mise 之后——zoxide 会把当前的 prompt
#         函数保存到 __zoxide_prompt_old 再包一层，它包住的是谁，
#         决定了提示符链条能否完整。
if (Get-Command -Name zoxide -ErrorAction SilentlyContinue) {
    Invoke-Expression (& { (zoxide init powershell | Out-String) })
}


## 五、atuin：Shell 历史记录

# 功能：初始化 atuin，接管 Ctrl+R 历史搜索和上方向键回溯。
#       ▸ 注意: Ctrl+R 只让 atuin 绑定（上面的 PSFzf 没有配置反向历史快捷键）。
if (Get-Command -Name atuin -ErrorAction SilentlyContinue) {
    atuin init powershell | Out-String | Invoke-Expression
}


## 六、欢迎提示

# 功能：显示欢迎信息（与 zsh 的 .zshrc 结尾一致）。
greet_user

# ~/.config/powershell/functions/navigation.ps1
# ===================================================================
# 目录导航函数
# ===================================================================
# 行为与 .config/zsh/functions.zsh 保持一致。

# 功能：创建目录并进入（对应 zsh 版的 mkcd）。
#       ▸ 说明: 目录已存在时不报错，等价于 mkdir -p && cd。
function mkcd {
    param(
        [Parameter(Mandatory = $true, Position = 0)]
        [string]$Path
    )

    New-Item -ItemType Directory -Path $Path -Force | Out-Null
    Set-Location -LiteralPath $Path
}

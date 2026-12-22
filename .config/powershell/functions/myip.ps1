# ~/.config/powershell/functions/myip.ps1
# ===================================================================
# 网络 IP 查询函数
# ===================================================================

# 功能：一站式网络 IP 查询（对应 zsh 版的 myip）。
#       ▸ 原因: 实现在仓库的 bin/myip.mjs，是跨平台的 Node 脚本，
#         zsh 和 pwsh 都只是调用它。
function myip {
    param()

    if (-not (Get-Command -Name node -ErrorAction SilentlyContinue)) {
        Write-Output '未找到 node 命令，无法运行 myip（请先安装 Node.js）。'
        return
    }
    if ([string]::IsNullOrEmpty($env:DEV_CONFIG_ROOT)) {
        Write-Output '未设置 DEV_CONFIG_ROOT，无法定位 bin/myip.mjs。'
        return
    }
    node (Join-Path $env:DEV_CONFIG_ROOT 'bin/myip.mjs') @args
}

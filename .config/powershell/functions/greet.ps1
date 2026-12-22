# ~/.config/powershell/functions/greet.ps1
# ===================================================================
# 欢迎函数
# ===================================================================
# 行为与 .config/zsh/functions.zsh 里的 greet_user 保持一致。

# 功能：输出欢迎信息。
#       ▸ 说明: 用户名在 Windows 上取 USERNAME，其它系统取 USER；
#         都为空时显示为空。
function greet_user {
    param()

    $devUserName = ''
    if ($IsWindows -and $env:USERNAME) {
        $devUserName = $env:USERNAME
    } elseif ($env:USER) {
        $devUserName = $env:USER
    }
    Write-Output "欢迎回来, $devUserName"
    Write-Output ('现在时间: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
}

# ==============================================================================
#
#                        别名加载器 (aliases.ps1)
#
#   别名的唯一定义处是仓库根目录的 aliases.tsv，zsh 和 PowerShell 各自启动时
#   加载它。本文件只负责读取这张表，把适用于 pwsh 的条目注册为全局函数，
#   与 .config/zsh/aliases.zsh 是同一约定的两套实现。
#
#   表格式: 名称<TAB>命令<TAB>适用 shell (zsh / pwsh，省略表示两者都用)，
#   以 # 开头的行和空行会被忽略。
#
# ==============================================================================

# 功能：读取 $DEV_CONFIG_ROOT/aliases.tsv，为适用于 pwsh 的条目定义全局函数。
#       ▸ 为什么每条都是函数而不是别名: PowerShell 的别名不能带参数，
#         而表里大部分命令自带参数（ll = lsd -l --icon always 等）。
#       ▸ 为什么 .. 这样的名称要做成函数: 它们不是合法的别名调用写法，
#         但作为函数名可以直接在提示符里输入。
#       ▸ 脚本块用 [scriptblock]::Create 从命令文本创建，命令文本直接固化
#         在脚本块里，不需要闭包；& <命令> @args 把调用时的参数原样透传。
#       ▸ 整个读取过程包在脚本块里执行，读完即释放，不留下临时变量。
& {
    $devAliasTable = if ([string]::IsNullOrEmpty($env:DEV_CONFIG_ROOT)) {
        $null
    } else {
        Join-Path $env:DEV_CONFIG_ROOT 'aliases.tsv'
    }
    # 仓库根目录未知或表文件不存在时直接返回，不报错
    if ($null -eq $devAliasTable -or -not (Test-Path -LiteralPath $devAliasTable -PathType Leaf)) {
        return
    }

    foreach ($devAliasLine in @(Get-Content -LiteralPath $devAliasTable -Encoding utf8)) {
        # 按 Tab 分割成最多三段：名称、命令、适用 shell
        $devFields = $devAliasLine -split "`t", 3
        # 判断注释之前先去掉第一个字段开头的空格和 Tab；跳过空行和注释行
        $devFirst = ($devFields[0] ?? '').TrimEnd("`r").TrimStart(" `t")
        if ($devFirst -eq '' -or $devFirst.StartsWith('#')) {
            continue
        }
        # 兼容 CRLF：去掉字段末尾可能残留的 \r
        $devName = ($devFields[0] ?? '').TrimEnd("`r")
        $devCommand = ($devFields[1] ?? '').TrimEnd("`r")
        $devScope = ($devFields[2] ?? '').TrimEnd("`r")
        # 命令为空时无法定义，跳过
        if ($devCommand -eq '') {
            continue
        }
        # 只定义适用范围包含 pwsh 的条目（空、all、pwsh）；等于 zsh 时跳过
        if ($devScope -in @('', 'all', 'pwsh')) {
            Set-Item -Path "Function:global:$devName" -Value ([scriptblock]::Create("& $devCommand @args"))
        }
    }
}

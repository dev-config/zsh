# ~/.config/powershell/functions/extract.ps1
# ===================================================================
# 解压函数
# ===================================================================

# 功能：用 tar 把压缩包解压到当前目录。
#       ▸ 原因: 这是 zsh 里 OMZ extract 插件的简化替代。tar（libarchive/bsdtar）
#         一个命令就能处理 tar.gz、tar.bz2、tar.xz、zip 等格式，
#         Windows 10 以后系统自带；7z 和 rar 不在支持范围内。
function extract {
    param()

    if ($args.Count -eq 0) {
        Write-Output '用法: extract <压缩包>  （tar 支持的格式都会被解压到当前目录）'
        return
    }
    if (-not (Get-Command -Name tar -ErrorAction SilentlyContinue)) {
        Write-Output '未找到 tar 命令，无法解压。'
        return
    }
    tar -xf @args
}

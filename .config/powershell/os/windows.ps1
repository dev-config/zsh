# ~/.config/powershell/os/windows.ps1
# ===================================================================
# Windows 专属配置
# ===================================================================
# 本文件由 profile.ps1 在 $IsWindows 为真时加载，只放 Windows 专属的设置
# （对应 zsh 的 os/darwin.zsh / os/linux.zsh）。

# 功能：把控制台输出编码设为不带 BOM 的 UTF-8。
#       ▸ 原因: Windows 上控制台输出编码默认跟随系统区域设置，很多中文系统
#         是 GBK，lsd、bat、starship 输出的中文和图标会乱码。
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# -----------------------------------------------------------------------------
# 注意：这里刻意不添加 ls 的别名（lsd 只给 zsh 用，见 aliases.tsv）。
# 原因: pwsh 里 ls 是 Get-ChildItem 的内置别名，很多脚本靠它返回对象；
#       换成 lsd 会返回纯文本，让脚本出错。同理 gc、gcm、gp、ni 也只给 zsh，
#       pwsh 使用 aliases.tsv 里紧跟其后的替代名（gct / gcmt / gpush / npi 等）。
# -----------------------------------------------------------------------------

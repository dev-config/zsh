# ~/.config/zsh/os/darwin.zsh
# ===================================================================
# 🍎 macOS 专属配置
# ===================================================================
# 本文件由 .zshrc 按 $OSTYPE 自动加载 (以 darwin 开头时)，
# 只放 macOS 专属的设置。

# 功能：把 Homebrew 加入 PATH 最前面。
#       Homebrew 在 Apple Silicon (M 系列) 机器上安装在 /opt/homebrew，
#       (Intel Mac 在 /usr/local，已由 .zshrc 的通用 PATH 覆盖)。
path=(/opt/homebrew/bin $path)
export PATH

# Zsh 环境变量文件 (.zshenv)：本文件由 install.sh 软链到 ~/.zshenv。
# zsh 每次启动都会读取本文件（包括非交互式），因此只放必须全局生效的变量。

# 仓库根目录。zsh 读到的是软链路径，:A 会把它解析成真实路径
export DEV_CONFIG_ROOT="${${(%):-%x}:A:h}"
export ZDOTDIR="$HOME/.config/zsh"

# 遵循 XDG 基本目录规范，让用户目录更整洁
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
export XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
# 运行时状态文件（历史等）
export XDG_STATE_HOME="${XDG_STATE_HOME:-$HOME/.local/state}"

# zsh 的配置目录链接到仓库后，运行时文件不能落在里面。macOS 默认会往 $ZDOTDIR/.zsh_sessions 写终端会话记录，这里关掉
export SHELL_SESSIONS_DISABLE=1

# Ubuntu 的系统级 /etc/zsh/zshrc 会在用户配置之前自己调用一次 compinit，缓存写到
# ${ZDOTDIR:-$HOME}/.zcompdump——ZDOTDIR 链接到仓库，缓存就会写进仓库。这段系统
# 配置自带的关闭开关就是在 $ZDOTDIR/.zshenv 里设置 skip_global_compinit=1
# （Debian 用同一份文件，但那段逻辑只在系统标识含 ubuntu 时执行）。
# 补全初始化仍由 .zshrc 里 source 的 plugins.zsh 自己完成，不受影响。
skip_global_compinit=1

# 设置统一的语言和字符集，避免乱码问题
# ▸ 说明: LANG 已经是 UTF-8 时不改动。否则 macOS 用 en_US.UTF-8；Linux 上先看有没有
#         en_US.UTF-8，没有就退回 C.UTF-8，因为服务器的最小系统里常常只有 C.UTF-8。
#         只在需要判断时才调用 locale，避免每次启动都起子进程。
case "${LANG:-}" in
  *[Uu][Tt][Ff]8*|*[Uu][Tt][Ff]-8*) ;;
  *)
    if [[ "$OSTYPE" == darwin* ]]; then
      _dev_config_locale=en_US.UTF-8
    elif locale -a 2>/dev/null | command grep -qiEx -e 'en_US.utf-?8'; then
      _dev_config_locale=en_US.UTF-8
    elif locale -a 2>/dev/null | command grep -qiEx -e 'C.utf-?8'; then
      _dev_config_locale=C.UTF-8
    else
      _dev_config_locale=""
    fi
    if [[ -n "$_dev_config_locale" ]]; then
      export LANG="$_dev_config_locale" LC_CTYPE="$_dev_config_locale"
    fi
    unset _dev_config_locale
  ;;
esac

# 添加用户本地的二进制文件目录到 PATH
export PATH="$HOME/.local/bin:$PATH"

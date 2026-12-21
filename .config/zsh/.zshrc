# ==============================================================================
#
#                         Zsh 配置文件
#
#   此文件为 Zsh Shell 的核心配置文件。
#   其结构设计遵循以下逻辑顺序，以确保性能、稳定性和可维护性：
#   一、基础环境定义
#   二、插件加载（入口；zinit 与所有插件的实际加载见 plugins.zsh）
#   三、补全行为与视觉效果 (zstyle 配置)
#   四、核心开发环境
#   五、命令行工具集
#   六、Shell 行为与历史记录
#   七、自定义模块加载与兼容性
#   八、欢迎提示
#
# ==============================================================================


## ☰ 基础环境与路径配置
# 此部分设置 Shell 启动所需的最基础的环境变量，尤其是命令搜索路径。

# 功能：将 path, PATH, fpath, FPATH 四个数组变量标记为“唯一”，自动移除重复的路径。
typeset -U path PATH fpath FPATH

# 功能：定义命令的搜索路径 (PATH) 及其优先级 (从左到右依次降低)。
#       系统专属的路径（如 Homebrew）写在 os/<系统>.zsh，本机专属的写在 local.zsh。
path=(
  $HOME/.local/bin             # 用户通过 pip 等工具本地安装的二进制文件
  $HOME/bin                    # 用户存放个人脚本的目录
  $DEV_CONFIG_ROOT/bin         # 本仓库自带的脚本
  /usr/local/bin               # 系统级的本地二进制文件
  $ZPFX/bin                    # Zinit 自身的二进制文件目录
  $path                        # 保留并追加系统原始的 PATH
)

# 功能：注册统一的 zsh 补全脚本目录 (必须在下方 compinit 之前加入 fpath 才会生效)。
#       目录内的 _atuin、_rg、_fd 等补全文件由仓库的 bin/update-zsh-completions 生成
#       （它已在 PATH 里，直接运行 update-zsh-completions）；工具升级后重新执行即可更新。
fpath=("$HOME/.local/share/zsh/completions" $fpath)


## 🔌 插件加载
# 功能：加载 zinit、所有插件并初始化补全系统，具体内容见 plugins.zsh。
# ▸ 说明: 这些调用单独成一个文件，是因为 zinit 有一个上游缺陷：TERM 为 dumb 或
#         未设置时，zinit 首次安装插件后会重新初始化补全，其中一步对以 -v 开头的
#         命令名调用 print，zsh 报错 not an identifier。这类错误会中止「当前正在
#         被 source 的那个文件」：若全部直接写在 .zshrc 里，一出错整个 .zshrc 就
#         在那一行终止，后面的 mise、提示符、历史、别名、函数全都不生效；单独成
#         文件后，出错的只是 plugins.zsh 本身（那一次启动里排在后面的插件不再
#         加载），.zshrc 的其余部分照常生效。正常终端里 TERM 总是有值，不会触发。
[[ -r "$ZDOTDIR/plugins.zsh" ]] && source "$ZDOTDIR/plugins.zsh"


## 🎯 补全行为与视觉效果
# 这里只是用 zstyle 配置补全的外观和行为，设置在插件加载之后同样有效，因为 zstyle 的值是在补全真正发生时才被读取的。

# --- 配置补全行为与视觉效果 ---
# 此部分使用 Zsh 的 zstyle 命令，为 fzf-tab 插件和 Zsh 的原生补全系统
# 配置详细的预览行为和显示样式，以极大地提升交互体验。

# ▸ 描述: 通用文件内容预览器。
# 功能：此为 fzf-tab 的“通配符”规则，当补全任何命令的参数且该参数为文件时，
#       自动使用 bat 命令在预览窗口中显示该文件的内容（最多显示前50行）。
# 示例: 输入 `vim <TAB>` 并高亮 `index.js`，预览窗口会显示 `index.js` 的源代码。
zstyle ':fzf-tab:complete:*:*' fzf-preview 'bat --color=always --plain --line-range :50 $realpath'

# ▸ 描述: 前端项目脚本预览器。
# ▸ 依赖: 需要 jq 命令 (二进制由 mise 管理)。
# 功能：当补全 npm, yarn, 或 pnpm 的脚本时，使用 jq 解析 package.json，
#       并在预览窗口中显示该脚本实际执行的命令内容。
# 示例: 输入 `pnpm run <TAB>` 并高亮 `dev`，预览窗口会显示 `"vite --host"`。
zstyle ':fzf-tab:complete:npm:run:*' fzf-preview 'jq ".scripts[\"$word\"]" package.json'
zstyle ':fzf-tab:complete:yarn::*' fzf-preview 'jq ".scripts[\"$word\"]" package.json'
zstyle ':fzf-tab:complete:pnpm::*' fzf-preview 'jq ".scripts[\"$word\"]" package.json'

# 功能：此 if/else 结构为不同操作系统 (macOS 与 Linux) 提供专属的、
#       更美观或更兼容的命令预览，因为 `ps` 等命令在不同系统下参数有差异。
if [[ "$OSTYPE" == "darwin"* ]]; then
    # ▸ 描述: 目录内容预览 (macOS)。
    # 功能：当使用 `cd` 或 `z` 命令补全目录时，使用 `lsd` 在预览窗口中显示该目录的内容。
    # 示例: 输入 `cd <TAB>` 或 `z <TAB>` 并高亮 `~/Documents`，预览窗口会列出 `Documents` 目录下的文件。
    zstyle ':fzf-tab:complete:cd:*' fzf-preview 'lsd --color=always --icon=always $realpath'
    zstyle ':fzf-tab:complete:z:*' fzf-preview 'lsd -1 --color=always --icon=always $realpath'
    # ▸ 描述: Git 分支提交记录预览 (macOS)。
    # 功能：当使用 `git checkout` 补全分支时，使用 `git log` 在预览窗口中显示该分支的提交历史图。
    # 示例: 输入 `git checkout <TAB>` 并高亮 `feature/new-login`，预览窗口会显示其提交记录。
    zstyle ':fzf-tab:complete:git-checkout:*' fzf-preview 'git log --oneline --graph --color=always $word | head -20'
    # ▸ 描述: 进程信息预览 (macOS)。
    # 功能：当使用 `kill` 命令补全进程时，使用 `ps` 在预览窗口中显示该进程的详细信息。
    # 示例: 输入 `kill <TAB>` 并高亮一个 `node` 进程，预览窗口会显示其 PID、CPU 和内存占用。
    zstyle ':fzf-tab:complete:kill:*' fzf-preview 'ps -p $realpath[#,-1] -o pid,%cpu,%mem,comm -c' --height=20
else
    # ▸ 描述: 目录内容预览 (Linux)。
    zstyle ':fzf-tab:complete:cd:*' fzf-preview 'lsd --color=always --icon=always $realpath'
    zstyle ':fzf-tab:complete:z:*' fzf-preview 'lsd -1 --color=always --icon=always $realpath'
    # ▸ 描述: Git 分支提交记录预览 (Linux)。
    zstyle ':fzf-tab:complete:git-checkout:*' fzf-preview 'git log --oneline --graph --color=always $word | head -20'
    # ▸ 描述: 进程信息预览 (Linux)。
    zstyle ':fzf-tab:complete:kill:*' fzf-preview 'ps --pid=$realpath[#,-1] -o pid,%cpu,%mem,cmd --width=${COLUMNS} --color=always' --height=20
fi

# ▸ 描述: Zsh 原生补全菜单样式。
# 功能：配置 Zsh 的原生补全菜单（当 fzf-tab 未激活时）以列表形式展示，
#       允许使用方向键进行选择，而不是将所有选项平铺在屏幕上。
zstyle ':completion:*' menu select


## 🛠️ 核心开发环境
# 🚀 mise: 面向未来的多语言版本管理器。
# ▸ 依赖: 此工具需要你通过官方方式 (如 curl 脚本或 Homebrew) 预先安装好。
# 功能：检查 `mise` 命令是否存在，如果存在，则执行其初始化脚本以接管 Shell 环境。
# 示例: 在项目 A 中 `mise use node@20`，在项目 B 中 `mise use node@18`，当你 `cd` 目录时会自动切换。
if command -v mise >/dev/null 2>&1; then
  eval "$(mise activate zsh)"
fi


## 🧰 CLI 工具军火库
# 现代化命令行工具 (starship / fzf / atuin / zoxide / jq / lsd / bat / fd / ripgrep /
# sd / lazygit / delta / hyperfine / doggo) 的二进制文件已统一由 mise 接管，
# 版本声明见 .config/mise/config.toml 的 [tools] 段。
# pet 通过 Homebrew 安装。本区域只保留需要 shell 集成的工具初始化；由 zinit 安装的 httpstat 在 plugins.zsh 里。

# 🚀 Starship: 兼具美观、速度与信息量的跨平台提示符 (二进制由 mise 管理)。
# ▸ 依赖: 为了完美显示图标，你需要安装并配置一款 Nerd Font 字体。
# ▸ 注意: 必须位于 `mise activate` 之后，否则 mise 的 PATH 尚未生效，找不到 starship 命令。
# 示例: 开箱即用。若需自定义，请编辑 `~/.config/starship.toml` 文件。
if command -v starship >/dev/null 2>&1; then
  eval "$(starship init zsh)"
fi

# 🧠 Atuin: 拥有“魔法记忆”的 Shell 历史记录工具 (二进制由 mise 管理)。
# 功能：执行其初始化脚本，接管 `Ctrl+R` 历史搜索并自动记录命令历史。
# 示例: 按 `Ctrl+R` 启动 TUI 界面，输入 `npm run` 即可搜索所有执行过的 `npm run` 命令。
if command -v atuin >/dev/null 2>&1; then
  eval "$(atuin init zsh)"
fi

# ⚡️ Zoxide: 智能的 `cd` 命令 (二进制由 mise 管理)。
# 功能：执行其初始化脚本，提供 `z` 跳转命令。
# 示例: 输入 `z proj` 即可直接跳转到你最常访问的、包含 `proj` 的目录。
if command -v zoxide >/dev/null 2>&1; then
  eval "$(zoxide init zsh)"; unalias zi
fi


## ⚙️ Shell 基础行为与历史记录设定
# 功能：配置 Zsh 的核心交互行为，例如自动 `cd`、历史记录共享等。
setopt autocd extended_glob interactive_comments no_beep hist_ignore_all_dups hist_ignore_space
setopt hist_verify inc_append_history share_history auto_menu

# 功能：配置历史记录文件路径和大小。
#       ZDOTDIR 链接到仓库，历史不能写进去，所以放在 $XDG_STATE_HOME/zsh/。
command mkdir -p "$XDG_STATE_HOME/zsh"
export HISTFILE="$XDG_STATE_HOME/zsh/history"
export HISTSIZE=100000; export SAVEHIST=100000


## 🚀 加载自定义配置模块与兼容性配置
# 功能：定义一个包含所有自定义配置模块路径的数组。
local config_files=("$ZDOTDIR/aliases.zsh" "$ZDOTDIR/functions.zsh" "$ZDOTDIR/proxy.zsh")
# 功能：遍历数组，并安全地加载每一个存在的配置文件。
for file in "$config_files[@]"; do
  [[ -r "$file" ]] && source "$file"
done
unset file config_files # 清理临时变量，保持环境干净。

# 功能：按系统加载专属配置 (os/darwin.zsh 或 os/linux.zsh)。
_dev_config_os=""
case "$OSTYPE" in
  darwin*) _dev_config_os=darwin ;;
  linux*)  _dev_config_os=linux ;;
esac
if [[ -n "$_dev_config_os" && -r "$ZDOTDIR/os/$_dev_config_os.zsh" ]]; then
  source "$ZDOTDIR/os/$_dev_config_os.zsh"
fi
unset _dev_config_os

# 功能：加载本机专属配置 local.zsh (不入库，由使用者从 local.zsh.example 复制而来)。
#       它最后加载，所以可以覆盖前面的任何设置。
[[ -r "$ZDOTDIR/local.zsh" ]] && source "$ZDOTDIR/local.zsh"

# 功能：加载 `.profile` 文件，以兼容只识别该文件的老旧程序。
[ -f ~/.profile ] && source ~/.profile


## 👋 欢迎提示
# 功能：仅在交互式 Shell (你日常使用的终端) 中执行 `greet_user` 函数，显示欢迎信息。
[[ $- == *i* ]] && greet_user


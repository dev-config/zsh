# ==============================================================================
#
#                       Zsh 插件加载文件
#
#   本文件由 .zshrc 的「🔌 插件加载」一节 source，包含四部分内容：
#   一、Zinit 插件管理器：自动克隆 zinit、设置补全缓存路径并加载主程序；
#   二、核心 Shell 交互体验：zsh-autosuggestions / fast-syntax-highlighting /
#       zsh-you-should-use；
#   三、补全系统：compinit 初始化，以及 zsh-completions / fzf-tab / extract；
#   四、脚本工具：httpstat（mise 注册表中没有的 shell 脚本工具，由 zinit 安装）。
#
#   为什么要单独成一个文件：zinit 有一个上游缺陷——TERM 为 dumb 或未设置时，
#   zinit 首次安装插件后会重新初始化补全，其中一步对以 -v 开头的命令名调用
#   print，zsh 报错 not an identifier。这类错误会中止「当前正在被 source 的
#   那个文件」：若这些调用直接写在 .zshrc 里，一出错整个 .zshrc 就在那一行
#   终止，后面的 mise、提示符、历史、别名、函数全都不生效。单独成文件后，
#   出错的只是本文件本身（那一次启动里排在后面的插件不再加载），.zshrc 的
#   其余部分照常生效。正常终端里 TERM 总是有值，不会触发。
#
#   加载顺序约束：compinit 必须在增强补全的插件 (如 fzf-tab) 之前执行；
#   zsh-completions 在 compinit 之后加载，它提供的新补全脚本由 zinit 在插件
#   安装完成后的补全重初始化（以及下一次启动的 compinit）收进补全缓存。
#
# ==============================================================================


## 🔌 Zinit 插件管理器
# 此部分负责 Zinit 自身的加载，现在仅用于管理 zsh 插件和个别脚本工具。
# ▸ 说明: CLI 二进制工具已统一交由 mise 管理 (见 .config/mise/config.toml)，
#         因此不再需要 zinit-annex 扩展 (gh-r 下载、补丁、rust 构建等能力)。

# 功能：检查 Zinit 是否已安装。如果未安装，则自动从 GitHub 克隆。
if [[ ! -f $HOME/.local/share/zinit/zinit.git/zinit.zsh ]]; then
    print -P "%F{33} %F{220}首次运行，正在安装 Zinit 插件管理器...%f"
    command mkdir -p "$HOME/.local/share/zinit" && command chmod g-rwX "$HOME/.local/share/zinit"
    command git clone https://github.com/zdharma-continuum/zinit "$HOME/.local/share/zinit/zinit.git" && \
        print -P "%F{33} %F{34}安装成功！%f%b" || \
        print -P "%F{160} 克隆失败，请检查网络连接和 git 是否已安装。%f%b"
fi

# 功能：指定 zinit 自己调用 compinit 时使用的补全缓存路径，并提前建好缓存目录。
# ▸ 说明: zinit 自己也会调用 compinit，缓存路径取 ZINIT[ZCOMPDUMP_PATH]，
#         不设置的话默认落在 ${ZDOTDIR:-$HOME}/.zcompdump——ZDOTDIR 链接到仓库，
#         缓存就会写进仓库。必须放在加载 zinit 之前：zinit 首次运行时在加载
#         过程中就会调用 compinit，加载之后再设就晚了。
typeset -gA ZINIT
ZINIT[ZCOMPDUMP_PATH]="$XDG_CACHE_HOME/zsh/zcompdump"
command mkdir -p "$XDG_CACHE_HOME/zsh"

# 功能：加载 Zinit 的主程序脚本，使其命令可用。
source "$HOME/.local/share/zinit/zinit.git/zinit.zsh"
# 功能：注册 Zinit 的补全函数，以便 Tab 补全 Zinit 命令。
autoload -Uz _zinit
# 功能：将 Zinit 的补全函数关联到 `zinit` 命令。
(( ${+_comps} )) && _comps[zinit]=_zinit


## ✨ 核心 Shell 交互体验
# 此部分的插件主要用于增强日常的命令行交互，提升视觉效果和操作便捷性。

# --- 视觉与辅助功能 ---
# 🧠 zsh-autosuggestions: 输入命令时，以灰色文字提示历史命令。
# 功能：加载此插件，在你输入命令时，自动在光标后显示最匹配的历史命令建议。
# 示例: 只需正常输入命令，按 `→` (右箭头) 或 `End` 键即可采纳建议。
# ⚠️ 必须同步加载 (不要用 wait''turbo 模式)：
#    该插件在 source 之后的第一次 precmd (_zsh_autosuggest_start) 才绑定建议控件。
#    若 turbo 延迟加载 (在首个 prompt 之后才 source)，首行的控件尚未绑定，
#    会导致新开终端后第一次输入没有自动建议，需要按 Ctrl+C 触发下一次 precmd 才恢复。
zinit light zsh-users/zsh-autosuggestions

# 🎨 fast-syntax-highlighting: 为你输入的命令提供实时语法高亮。
# 功能：加载此插件，使命令、参数、字符串等显示不同颜色，有效防止语法错误。
# 示例: 输入 `echo "Hello"`，`echo` 和 `"Hello"` 会有不同颜色。
# ⚠️ 同步加载，理由同上 (turbo 会导致首行没有语法高亮)；且必须位于 zsh-autosuggestions 之后。
zinit light zdharma-continuum/fast-syntax-highlighting

zinit ice lucid wait'0'
# 👉 zsh-you-should-use: 当你使用了某个命令的别名时，友情提醒你。
# 功能：加载此插件，帮助你记忆和巩固自己设置的别名，养成高效习惯。
# 示例: 如果你设置了 `alias g=git`，当你输入 `git` 时，它会提示 `zsh: you should use 'g'`。
zinit light MichaelAquilina/zsh-you-should-use


# 功能：初始化 Zsh 的核心补全系统 (`compinit`)。
#       此步骤至关重要，必须在任何试图修改或增强补全功能的插件 (如 fzf-tab) 之前执行。

# ▸ 功能: 初始化 Zsh 的核心补全系统 (`compinit`)。
#         此处的 if/else 逻辑是一个标准的性能优化：它会检查补全缓存文件 (`.zcompdump`) 
#         是否比系统中的任何补全脚本都要新。只有在您安装了新工具 (从而添加了新的补全脚本) 
#         之后，它才会完整地重新生成缓存。在其他情况下，它会直接、快速地加载现有缓存。
# ▸ 说明: ZDOTDIR 链接到仓库，缓存不能写进去，所以补全缓存放在 $XDG_CACHE_HOME/zsh/。
command mkdir -p "$XDG_CACHE_HOME/zsh"
autoload -Uz compinit
if [[ -n "$XDG_CACHE_HOME/zsh/zcompdump"(#qN.mh+24) ]]; then
  compinit -i -C -d "$XDG_CACHE_HOME/zsh/zcompdump"
else
  compinit -i -d "$XDG_CACHE_HOME/zsh/zcompdump"
fi

# 🗂️ zsh-completions: 社区维护的 Zsh 补全脚本集合。
# 功能：加载此插件，为大量常用工具 (如 docker, systemctl 等) 提供了比系统默认更强大的补全支持。
# 示例: 输入 `docker <TAB>`，会补全出所有子命令和容器名称。
zinit light zsh-users/zsh-completions

# 🔎 fzf: `fzf-tab` 的核心依赖，一个通用的命令行模糊搜索工具。
# ▸ 说明: fzf 二进制由 mise 管理，fzf-tab 会在补全时自动调用它。
# 示例: `git branch | fzf | xargs git checkout`（模糊搜索并切换分支）。

# ⌨️ fzf-tab: 使用 fzf 接管并增强原生的 Tab 补全界面。
# 功能：加载此插件，提供交互式模糊搜索能力，替代 Zsh 默认的列表式补全。
# 示例: 输入 `git checkout <TAB>`，会列出所有分支供你搜索选择。
zinit light Aloxaf/fzf-tab

# 🗃️ extract: Oh My Zsh 的通用解压插件。
# 功能：加载此插件片段，提供一个 `extract` 命令，能自动识别并解压各种类型的压缩文件。
# 示例: `extract archive.tar.gz`
zinit ice lucid wait'0'
zinit snippet OMZP::extract


# 📈 httpstat: 可视化的 `curl` 统计报告。
# ▸ 说明: 这是 shell 脚本工具，mise 注册表中没有，保留由 Zinit 以 git 方式安装。
# 功能：此 Zinit 命令使用 `atpull'!git reset --hard'` 钩子，在更新时丢弃本地修改，保持插件纯净。
# 示例: `httpstat https://google.com`。
zinit ice as"program" mv="httpstat.sh -> httpstat" pick="httpstat" atpull'!git reset --hard'
zinit light b4b4r07/httpstat

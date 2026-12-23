#!/usr/bin/env bash
# ==============================================================================
#
#                         开发环境一键安装脚本
#
#   读取 links.tsv 建立软链接（部署用软链而不是复制，git pull 即更新），
#   生成本机专属文件，并按需安装 zsh / mise 等依赖。可重复运行（幂等）。
#
#   支持 macOS (darwin) 与 Linux；Windows 请使用 install.ps1。
#   兼容 macOS 自带的 bash 3.2。
#
#   两种运行方式：
#     在克隆目录内直接运行:  ./install.sh [选项]
#     通过管道运行:          curl -fsSL <url>/install.sh | bash
#
# ==============================================================================

set -euo pipefail


## ☰ 常量与运行期状态
# 此部分定义脚本的可调常量，以及各选项对应的运行期状态变量。

# 通过管道运行时，仓库克隆到的位置（相对 $HOME）
DEV_CONFIG_CLONE_DIR=".local/share/dev-config"
# 通过管道运行时使用的默认仓库地址，可被环境变量 DEV_CONFIG_REPO 或 --repo 覆盖
DEV_CONFIG_REPO_DEFAULT="https://github.com/dev-config/zsh.git"

# 本次运行统一使用的备份时间戳（备份文件名形如 <原路径>.bak.<时间戳>）
STAMP="$(date +%Y%m%d-%H%M%S)"

# 命令行选项的原始值
OPT_HOME=''
OPT_PLATFORM=''
OPT_REPO=''
OPT_TOOLS=''
OPT_SKIP=''
OPT_LINK_ONLY=0
OPT_DRY_RUN=0
OPT_UNLINK=0
OPT_YES=0
SHOW_HELP=0

# 解析后的运行期状态
INTERACTIVE=0          # 是否交互模式（能打开 /dev/tty 且没有 --yes）
DRY_RUN=0              # --dry-run：只打印将要执行的动作
UNLINK=0               # --unlink：撤销链接并恢复备份
LINK_ONLY=0            # --link-only：不联网、不安装任何东西
PLATFORM=''            # darwin 或 linux
ROOT=''                # 仓库根目录（脚本所在目录的真实路径）
TARGET_HOME=''         # 安装目标 HOME（默认 $HOME）
SKIP_ALL=''            # 合并后的跳过列表（--link-only 与 --skip 的并集）
TOOLS_ARR=()           # --tools 拆分后的 mise 工具列表
TOOLS_FAILED=()        # 没有装上的 mise 工具（每项「名字 版本」）；非空时小结里列出
TOOLS_INSTALL_FAILED=0 # mise install 以非零退出码结束（即使列不出具体工具，最后也以退出码 1 结束）

# links.tsv 解析结果与小结记录
L_SRC=(); L_DST=(); L_PLAT=()
LINKED=(); BACKED_UP=(); GENERATED=()


## ☰ 输出工具
# info / warn / die 三个函数统一输出；输出目标不是终端时自动去掉颜色。

if [[ -t 1 ]]; then
  C_GREEN=$'\033[1;32m'; C_YELLOW=$'\033[1;33m'; C_RED=$'\033[1;31m'; C_RESET=$'\033[0m'
else
  C_GREEN=''; C_YELLOW=''; C_RED=''; C_RESET=''
fi

info() { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn() { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
die()  { printf '%s%s%s\n' "$C_RED" "$*" "$C_RESET" >&2; exit 1; }

# --dry-run 下代替真正的执行动作，只打印将要执行的命令
plan() { printf '%s[dry-run] %s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }


## ☰ 通用辅助函数
# 路径解析、平台匹配、提问等与具体安装步骤无关的小工具。

# 将路径转换为绝对真实路径：路径存在时解析软链并规范化；
# 不存在时退化为「绝对路径原样返回 / 相对路径拼上 $PWD」。
realpath_sh() {
  local path=$1
  if [[ -d $path ]]; then
    local resolved
    if resolved=$(cd "$path" 2>/dev/null && pwd -P); then
      printf '%s\n' "$resolved"
      return 0
    fi
  elif [[ -e $path ]]; then
    local dir=${path%/*} base=${path##*/}
    if [[ -z $dir || $dir == "$path" ]]; then
      dir=.
    fi
    local resolved
    if resolved=$(cd "$dir" 2>/dev/null && pwd -P); then
      printf '%s/%s\n' "$resolved" "$base"
      return 0
    fi
  fi
  case $path in
    /*) printf '%s\n' "$path" ;;
    *)  printf '%s/%s\n' "$PWD" "$path" ;;
  esac
}

# 判断逗号分隔的平台列表是否包含当前平台（all 或空视为全部匹配）
platform_match() {
  # 注意：bash 3.2 会先展开同一 local 语句里的所有变量再赋值，
  # 因此 rest=$list 必须单独写成一条语句，否则 set -u 下报未绑定变量。
  local list=$1 platform=$2 item
  local rest=$list
  if [[ $list == all || -z $list ]]; then
    return 0
  fi
  while [[ -n $rest ]]; do
    item=${rest%%,*}
    if [[ $item == "$platform" ]]; then
      return 0
    fi
    case $rest in
      *,*) rest=${rest#*,} ;;
      *)   rest='' ;;
    esac
  done
  return 1
}

# 判断某步骤是否被 --skip / --link-only 跳过
skip_has() {
  local item=$1 rest=$SKIP_ALL v
  while [[ -n $rest ]]; do
    v=${rest%%,*}
    if [[ $v == "$item" ]]; then
      return 0
    fi
    case $rest in
      *,*) rest=${rest#*,} ;;
      *)   rest='' ;;
    esac
  done
  return 1
}

# 交互式提问：提示与输入都走 /dev/tty（fd 3），脚本可能从管道运行。
# 非交互模式直接返回失败，绝不卡住等输入。
# 用法: ask "提示语 [y/N] " ；返回 0 = 同意，1 = 拒绝；第 2 个参数为默认值(默认 n)
ask() {
  if [[ $INTERACTIVE != 1 ]]; then
    return 1
  fi
  local answer default=${2:-n}
  printf '%s' "$1" >&3
  IFS= read -r answer <&3 || return 1
  if [[ -z $answer ]]; then
    answer=$default
  fi
  case $answer in
    [Yy]|[Yy][Ee][Ss]) return 0 ;;
    *) return 1 ;;
  esac
}

# 生成一个不冲突的备份路径：<原路径>.bak.<时间戳>，同一秒内重名追加 .1、.2 …
backup_path() {
  local base="$1.bak.$STAMP"
  local candidate=$base n=1
  while [[ -e $candidate || -L $candidate ]]; do
    candidate="$base.$n"
    n=$((n+1))
  done
  printf '%s\n' "$candidate"
}

# 把按文件名排序最新的 <目标>.bak.* 改名回原位置（备份文件名定长，名称序即时间序）
restore_latest_backup() {
  local target=$1 newest='' f
  for f in "$target".bak.*; do
    if [[ -e $f || -L $f ]]; then
      newest=$f   # glob 按名称排序，循环结束后 $f 即最新的一个
    fi
  done
  if [[ -n $newest ]]; then
    if [[ $DRY_RUN == 1 ]]; then
      plan "mv \"$newest\" \"$target\""
    else
      mv "$newest" "$target"
      info "已恢复备份: $newest -> $target"
    fi
  fi
}


## ☰ 用法说明

usage() {
  cat <<'USAGE'
用法: install.sh [选项]

一键安装本开发环境配置（macOS / Linux；Windows 请使用 install.ps1）。
可在克隆目录内直接运行，也可通过管道运行: curl -fsSL <url>/install.sh | bash

选项:
  --home <目录>     安装到指定目录而不是 $HOME（相对路径会转为绝对路径），测试用
  --platform <p>    强制按指定平台处理（darwin 或 linux），覆盖 uname 的判断，测试用；
                    传 windows 会报错，Windows 请使用 install.ps1
  --repo <地址>     覆盖仓库克隆地址（管道模式），也可用环境变量 DEV_CONFIG_REPO
  --tools <列表>    只安装列出的 mise 工具（空格分隔），而不是配置里的全部
  --skip <列表>     跳过步骤（逗号分隔）: zsh, mise, install, brew, ghostty, personal, hook
  --link-only       只建链接、生成本机文件、处理旧 Ghostty 配置；不联网、不安装任何东西
  --dry-run         只打印将要做什么，不改动任何文件
  --unlink          撤销本脚本建立的链接并恢复备份
  --yes             不提问（非交互模式）
  -h, --help        打印本帮助

环境变量:
  DEV_CONFIG_REPO                    管道模式下的仓库地址（--repo 优先）
  DEV_CONFIG_GIT_NAME / DEV_CONFIG_GIT_EMAIL
                                     生成 identity.conf 时优先使用的 git 姓名与邮箱
USAGE
}


## ☰ 选项解析
# 每个选项同时支持 --opt value 与 --opt=value 两种写法。
# 校验 --skip 的取值在此完成，不认识的值直接报错退出。

validate_skip() {
  local rest=$OPT_SKIP v known=' zsh mise install brew ghostty personal hook '
  while [[ -n $rest ]]; do
    v=${rest%%,*}
    if [[ -z $v ]]; then
      die "--skip 含有空值 (可选: zsh, mise, install, brew, ghostty, personal, hook)"
    fi
    case $known in
      *" $v "*) ;;
      *) die "--skip 不支持的值: $v (可选: zsh, mise, install, brew, ghostty, personal, hook)" ;;
    esac
    case $rest in
      *,*) rest=${rest#*,} ;;
      *)   rest='' ;;
    esac
  done
}

# 校验需要参数的选项的值：值缺失，或以 -- 开头（把下一个选项误当成值）时
# 直接报错退出。--opt value 与 --opt=value 两种写法都先经过这里。
need_arg() {
  if [[ -z $2 || $2 == --* ]]; then
    die "选项 $1 需要一个参数"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case $1 in
      -h|--help)
        SHOW_HELP=1
        ;;
      --home=*)
        need_arg --home "${1#*=}"
        OPT_HOME=${1#*=}
        ;;
      --home)
        need_arg --home "${2:-}"
        OPT_HOME=$2
        shift
        ;;
      --platform=*)
        need_arg --platform "${1#*=}"
        OPT_PLATFORM=${1#*=}
        ;;
      --platform)
        need_arg --platform "${2:-}"
        OPT_PLATFORM=$2
        shift
        ;;
      --repo=*)
        need_arg --repo "${1#*=}"
        OPT_REPO=${1#*=}
        ;;
      --repo)
        need_arg --repo "${2:-}"
        OPT_REPO=$2
        shift
        ;;
      --tools=*)
        need_arg --tools "${1#*=}"
        OPT_TOOLS=${1#*=}
        ;;
      --tools)
        need_arg --tools "${2:-}"
        OPT_TOOLS=$2
        shift
        ;;
      --skip=*)
        need_arg --skip "${1#*=}"
        OPT_SKIP=${1#*=}
        ;;
      --skip)
        need_arg --skip "${2:-}"
        OPT_SKIP=$2
        shift
        ;;
      --link-only)
        OPT_LINK_ONLY=1
        ;;
      --dry-run)
        OPT_DRY_RUN=1
        ;;
      --unlink)
        OPT_UNLINK=1
        ;;
      --yes)
        OPT_YES=1
        ;;
      *)
        die "无法识别的选项: $1 (用 -h 查看用法)"
        ;;
    esac
    shift
  done

  validate_skip

  # --tools 按空白拆分成数组
  if [[ -n $OPT_TOOLS ]]; then
    read -r -a TOOLS_ARR <<< "$OPT_TOOLS" || true
  fi
}


## ☰ 管道模式的引导
# 脚本所在目录里没有 links.tsv，说明是通过 curl ... | bash 运行的：
# 先把仓库就位（已有克隆则 fast-forward 更新，失败只警告），再 exec 真正的脚本。

bootstrap_and_exec() {
  local repo="${DEV_CONFIG_REPO:-$DEV_CONFIG_REPO_DEFAULT}"
  if [[ -n $OPT_REPO ]]; then
    repo=$OPT_REPO
  fi
  local clone_dir="$HOME/$DEV_CONFIG_CLONE_DIR"

  if [[ -e "$clone_dir/.git" ]]; then
    info "更新已有仓库: $clone_dir"
    if ! git -C "$clone_dir" pull --ff-only; then
      warn "git pull 失败，继续使用本地已有的副本"
    fi
  else
    # 目标位置已存在但不是 git 仓库时，先改名备份，避免 clone 失败
    if [[ -e $clone_dir || -L $clone_dir ]]; then
      local bak
      bak=$(backup_path "$clone_dir")
      warn "$clone_dir 已存在但不是 git 仓库，改名为 $bak"
      mv "$clone_dir" "$bak"
    fi
    info "克隆仓库: $repo -> $clone_dir"
    if ! git clone --depth 1 "$repo" "$clone_dir"; then
      die "git clone 失败: $repo"
    fi
  fi

  exec bash "$clone_dir/install.sh" "$@"
}


## ☰ 依赖安装（非 --link-only 时）
# Linux 上确保有 zsh，再确保有 mise；最后把 mise 所在目录加入当前脚本的 PATH。

# 以合适的权限执行命令：当前是 root 就直接执行，有 sudo 就用 sudo
run_privileged() {
  if [[ $(id -u) -eq 0 ]]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "安装 zsh 需要 root 权限：当前不是 root 且没有可用的 sudo"
  fi
}

install_zsh_linux() {
  if command -v zsh >/dev/null 2>&1; then
    return 0
  fi
  info "未检测到 zsh，正在安装..."
  if command -v apt-get >/dev/null 2>&1; then
    if ! run_privileged apt-get update; then
      warn "apt-get update 失败，尝试直接安装 zsh"
    fi
    run_privileged apt-get install -y zsh
  elif command -v dnf >/dev/null 2>&1; then
    run_privileged dnf install -y zsh
  elif command -v yum >/dev/null 2>&1; then
    run_privileged yum install -y zsh
  elif command -v pacman >/dev/null 2>&1; then
    run_privileged pacman -Sy --noconfirm zsh
  elif command -v apk >/dev/null 2>&1; then
    run_privileged apk add zsh
  elif command -v zypper >/dev/null 2>&1; then
    run_privileged zypper --non-interactive install zsh
  else
    die "无法识别的包管理器，请手动安装 zsh 后重新运行本脚本"
  fi
}

install_mise() {
  info "未检测到 mise，正在安装..."
  mkdir -p "$TARGET_HOME/.local/bin"
  # HOME 与 MISE_INSTALL_PATH 指向 TARGET_HOME，保证装到目标 HOME 里
  if ! curl -fsSL https://mise.run | HOME="$TARGET_HOME" MISE_INSTALL_PATH="$TARGET_HOME/.local/bin/mise" sh; then
    die "mise 安装失败，请检查网络后重试"
  fi
}

ensure_deps() {
  if [[ $DRY_RUN == 1 ]]; then
    # dry-run 只打印计划，不联网、不安装
    if [[ $PLATFORM == linux ]] && ! skip_has zsh && ! command -v zsh >/dev/null 2>&1; then
      plan "安装 zsh（按系统选择包管理器）"
    fi
    if ! skip_has mise && ! command -v mise >/dev/null 2>&1 && [[ ! -x "$TARGET_HOME/.local/bin/mise" ]]; then
      plan "安装 mise -> $TARGET_HOME/.local/bin/mise"
    fi
    return 0
  fi

  if [[ $PLATFORM == linux ]]; then
    if ! skip_has zsh; then
      install_zsh_linux
    fi
  fi

  if ! skip_has mise; then
    # PATH 里没有 mise，且目标 HOME 下也没有时才安装；已有则直接复用
    if ! command -v mise >/dev/null 2>&1; then
      if [[ ! -x "$TARGET_HOME/.local/bin/mise" ]]; then
        install_mise
      fi
    fi
  fi

  # 把 mise 所在目录加入当前脚本的 PATH，供后续步骤使用
  if [[ -x "$TARGET_HOME/.local/bin/mise" ]]; then
    export PATH="$TARGET_HOME/.local/bin:$PATH"
  fi
}


## ☰ 建立软链接
# 逐行解析 links.tsv（源路径 <TAB> 目标路径 <TAB> 平台），先收集、校验，
# 再逐条执行，保证 dry-run 打印的计划与真实执行一致。
# 报错里的行号是文件里的物理行号（含注释行和空行）。

# 校验 links.tsv 一行的源/目标路径，不合格直接退出：
#   源路径：非空，且不以 / 开头（只允许仓库内相对路径）
#   目标路径：非空，不以 / 开头，按 / 拆分后没有任何一段是 ..
#     （否则目标可能逃出 HOME，例如把整个 HOME 或其上级目录当成备份对象）
validate_link_fields() {
  local line_no=$1 f_src=$2 f_dst=$3 seg rest
  if [[ -z $f_src ]]; then
    die "links.tsv 第 $line_no 行: 源路径为空"
  fi
  if [[ $f_src == /* ]]; then
    die "links.tsv 第 $line_no 行: 源路径必须是相对路径: $f_src"
  fi
  if [[ -z $f_dst ]]; then
    die "links.tsv 第 $line_no 行: 目标路径为空"
  fi
  if [[ $f_dst == /* ]]; then
    die "links.tsv 第 $line_no 行: 目标路径必须是相对路径: $f_dst"
  fi
  rest=$f_dst
  while [[ -n $rest ]]; do
    seg=${rest%%/*}
    if [[ $seg == '..' ]]; then
      die "links.tsv 第 $line_no 行: 目标路径不允许包含 ..: $f_dst"
    fi
    case $rest in
      */*) rest=${rest#*/} ;;
      *)   rest='' ;;
    esac
  done
}

collect_links() {
  L_SRC=(); L_DST=(); L_PLAT=()
  local line_no=0
  local f_src f_dst f_plat
  # 用单独的文件描述符读取，不占用标准输入
  while IFS=$'\t' read -r f_src f_dst f_plat <&4; do
    line_no=$((line_no+1))
    # 去掉字段末尾可能存在的 \r（文件在 Windows 编辑器里被改过时）
    f_src=${f_src%$'\r'}
    f_dst=${f_dst%$'\r'}
    f_plat=${f_plat%$'\r'}
    # 去掉第一个字段开头的空白（空格和 Tab）：
    # 缩进后写的注释行、只含空白的行同样按注释/空行跳过
    while [[ $f_src == ' '* || $f_src == $'\t'* ]]; do
      f_src=${f_src#?}
    done
    # 跳过空行和注释行
    if [[ -z $f_src || $f_src == \#* ]]; then
      continue
    fi
    # 逐行校验源/目标路径（建链接与 --unlink 两种模式都要）；
    # 校验在收集阶段全部完成，任何一行不合格都不会建出任何链接
    validate_link_fields "$line_no" "$f_src" "$f_dst"
    # 平台列为空按 all 处理
    if [[ -z $f_plat ]]; then
      f_plat=all
    fi
    # --unlink 模式收集所有行（不看平台）；其余模式按平台过滤并校验源路径
    if [[ $UNLINK != 1 ]]; then
      if ! platform_match "$f_plat" "$PLATFORM"; then
        continue
      fi
      if [[ ! -e "$ROOT/$f_src" ]]; then
        die "links.tsv 第 $line_no 行: 仓库内源路径不存在: $f_src"
      fi
    fi
    L_SRC+=("$f_src")
    L_DST+=("$f_dst")
    L_PLAT+=("$f_plat")
  done 4< "$ROOT/links.tsv"
}

make_link() {
  local src=$1 dst=$2
  local source_abs="$ROOT/$src"
  local target="$TARGET_HOME/$dst"

  # 目标已经是指向该源的软链：幂等，跳过
  if [[ -L $target ]]; then
    local cur
    cur=$(readlink "$target")
    if [[ $cur == "$source_abs" ]]; then
      info "已链接，跳过: $target"
      return 0
    fi
  fi

  # 先判断要不要备份，再动手（保证 dry-run 打印的计划和真实执行一致）
  local need_backup=0 backup=''
  if [[ -e $target || -L $target ]]; then
    need_backup=1
    backup=$(backup_path "$target")
  fi
  local parent
  parent=$(dirname "$target")

  if [[ $DRY_RUN == 1 ]]; then
    if [[ ! -d $parent ]]; then
      plan "mkdir -p \"$parent\""
    fi
    if [[ $need_backup == 1 ]]; then
      plan "mv \"$target\" \"$backup\""
    fi
    plan "ln -s \"$source_abs\" \"$target\""
    LINKED+=("$target")
    return 0
  fi

  if [[ ! -d $parent ]]; then
    mkdir -p "$parent"
  fi
  if [[ $need_backup == 1 ]]; then
    mv "$target" "$backup"
    BACKED_UP+=("$target -> $backup")
    info "已备份: $target -> $backup"
  fi
  ln -s "$source_abs" "$target"
  LINKED+=("$target")
  info "已链接: $target"
}

do_links() {
  local n=0 total=${#L_SRC[@]}
  while (( n < total )); do
    make_link "${L_SRC[$n]}" "${L_DST[$n]}"
    n=$((n+1))
  done
}


## ☰ 撤销链接（--unlink）
# 遍历 links.tsv 的所有行（不看平台）：删除指向仓库对应源的软链（只删链接本身，
# rm 不加 -r），再把按文件名排序最新的 .bak.* 备份改名回原位置。
# 安装脚本生成的本机文件（local.zsh、identity.conf 等）保留不动。

unlink_one() {
  local src=$1 dst=$2
  local source_abs="$ROOT/$src"
  local target="$TARGET_HOME/$dst"
  local removed=0

  if [[ -L $target ]]; then
    local cur
    cur=$(readlink "$target")
    if [[ $cur == "$source_abs" ]]; then
      if [[ $DRY_RUN == 1 ]]; then
        plan "rm \"$target\""
      else
        rm "$target"
        info "已撤销链接: $target"
      fi
      removed=1
    fi
  fi

  # 删除了本脚本的链接、或目标位置已空时，恢复最新备份；别的情况不动
  if [[ $removed == 1 ]]; then
    restore_latest_backup "$target"
  elif [[ ! -e $target && ! -L $target ]]; then
    restore_latest_backup "$target"
  fi
}

do_unlink() {
  local n=0 total=${#L_SRC[@]}
  while (( n < total )); do
    unlink_one "${L_SRC[$n]}" "${L_DST[$n]}"
    n=$((n+1))
  done
  info "撤销完成：链接已移除，备份（如有）已恢复。"
}


## ☰ macOS 专属：处理旧版 Ghostty 配置
# macOS 上的 Ghostty 会优先读取 Application Support 里的配置；
# 不把它移走的话，仓库里的配置不会生效。

fix_ghostty_legacy() {
  local dir="$TARGET_HOME/Library/Application Support/com.mitchellh.ghostty"
  local name target backup
  for name in config config.ghostty; do
    target="$dir/$name"
    # 是软链（含悬空软链）或不存在时无需处理
    if [[ -L $target || ! -e $target ]]; then
      continue
    fi
    backup=$(backup_path "$target")
    # 非交互且没有 --yes 时真实运行不会动它；dry-run 打印同样的跳过计划，
    # 保证计划与真实执行一致
    if [[ $OPT_YES != 1 && $INTERACTIVE != 1 ]]; then
      if [[ $DRY_RUN == 1 ]]; then
        plan "跳过旧 Ghostty 配置: $target（非交互模式且未加 --yes）"
      else
        warn "检测到旧 Ghostty 配置 $target; 当前为非交互模式且未加 --yes，已跳过改名（该位置优先级高于仓库配置，建议手动移走）"
      fi
      continue
    fi
    if [[ $DRY_RUN == 1 ]]; then
      plan "mv \"$target\" \"$backup\""
      BACKED_UP+=("$target -> $backup")
      continue
    fi
    if [[ $INTERACTIVE == 1 ]]; then
      if ! ask "检测到旧 Ghostty 配置 $target -> 改名为 $backup? [y/N] "; then
        warn "已跳过旧 Ghostty 配置: $target"
        continue
      fi
    fi
    mkdir -p "$dir"
    mv "$target" "$backup"
    BACKED_UP+=("$target -> $backup")
    info "已备份旧 Ghostty 配置: $target -> $backup"
  done
}


## ☰ 生成本机专属文件
# 一律通过 $TARGET_HOME 下的路径写入：真实安装时 $TARGET_HOME/.config/... 本身
# 是指向仓库的软链，文件会自然落进仓库目录（它们都在 .gitignore 里）；
# 测试时 TARGET_HOME 是独立目录，不会污染仓库。

copy_example() {
  local example=$1 target=$2
  # example 文件不存在就跳过这一项
  if [[ ! -f $example ]]; then
    return 0
  fi
  if [[ -e $target || -L $target ]]; then
    info "已存在，保留: $target"
    return 0
  fi
  local parent
  parent=$(dirname "$target")
  if [[ $DRY_RUN == 1 ]]; then
    plan "cp \"$example\" \"$target\""
    GENERATED+=("$target")
    return 0
  fi
  if [[ ! -d $parent ]]; then
    mkdir -p "$parent"
  fi
  cp "$example" "$target"
  GENERATED+=("$target")
  info "已生成: $target"
}

generate_os_conf() {
  # 对应平台的 os 配置不存在就不生成 os.conf
  if [[ ! -f "$ROOT/.config/git/os/$PLATFORM.conf" ]]; then
    return 0
  fi
  local target="$TARGET_HOME/.config/git/os.conf"
  local content
  # 注意：$(...) 会吃掉尾部换行，写入时用 printf '%s\n' 补回
  content=$(printf '[include]\n\tpath = ~/.config/git/os/%s.conf' "$PLATFORM")

  if [[ -e $target && ! -f $target ]]; then
    warn "$target 已存在且不是普通文件，跳过 os.conf 生成"
    return 0
  fi
  # 每次运行都确保内容正确，已经一致就不重写
  if [[ -f $target ]] && [[ "$(cat "$target" 2>/dev/null)" == "$content" ]]; then
    info "已存在且内容一致，跳过: $target"
    return 0
  fi
  if [[ $DRY_RUN == 1 ]]; then
    plan "写入 $target"
    GENERATED+=("$target")
    return 0
  fi
  local parent
  parent=$(dirname "$target")
  if [[ ! -d $parent ]]; then
    mkdir -p "$parent"
  fi
  printf '%s\n' "$content" > "$target"
  GENERATED+=("$target")
  info "已生成: $target"
}

generate_identity_conf() {
  local target="$TARGET_HOME/.config/git/identity.conf"
  # 已存在就保留不动
  if [[ -e $target || -L $target ]]; then
    info "已存在，保留: $target"
    return 0
  fi

  # 姓名和邮箱依次取：环境变量 -> git 全局配置（git 可用时）-> 交互模式提问
  local name='' email='' ans=''
  name=${DEV_CONFIG_GIT_NAME:-}
  email=${DEV_CONFIG_GIT_EMAIL:-}
  if [[ -z $name ]] && command -v git >/dev/null 2>&1; then
    name=$(git config --global user.name 2>/dev/null || true)
  fi
  if [[ -z $email ]] && command -v git >/dev/null 2>&1; then
    email=$(git config --global user.email 2>/dev/null || true)
  fi
  if [[ $INTERACTIVE == 1 ]]; then
    if [[ -z $name ]]; then
      printf '请输入 git 用户名（直接回车跳过）: ' >&3
      IFS= read -r ans <&3 || ans=''
      name=$ans
    fi
    if [[ -z $email ]]; then
      printf '请输入 git 邮箱（直接回车跳过）: ' >&3
      ans=''
      IFS= read -r ans <&3 || ans=''
      email=$ans
    fi
  fi

  # 没拿到的项写成被注释掉的空行
  local name_line email_line
  if [[ -n $name ]]; then
    name_line=$(printf '\tname = %s' "$name")
  else
    name_line=$'#\tname ='
  fi
  if [[ -n $email ]]; then
    email_line=$(printf '\temail = %s' "$email")
  else
    email_line=$'#\temail ='
  fi

  if [[ $DRY_RUN == 1 ]]; then
    plan "写入 $target"
    GENERATED+=("$target")
    return 0
  fi
  {
    printf '# 由 install.sh 生成，不入库\n'
    printf '[user]\n'
    printf '%s\n' "$name_line"
    printf '%s\n' "$email_line"
  } > "$target"
  GENERATED+=("$target")
  info "已生成: $target"
}

generate_local_files() {
  copy_example "$ROOT/.config/zsh/local.zsh.example" "$TARGET_HOME/.config/zsh/local.zsh"
  copy_example "$ROOT/.config/git/local.conf.example" "$TARGET_HOME/.config/git/local.conf"
  generate_os_conf
  generate_identity_conf
}


## ☰ 安装 mise 工具
# 必须在子 shell 里设置 HOME=$TARGET_HOME 并先 cd 出仓库目录，
# 否则 mise 会把仓库里的 .config/mise/config.toml 当成项目配置加载。

install_mise_tools() {
  if ! command -v mise >/dev/null 2>&1; then
    warn "mise 不可用，跳过工具安装（可稍后手动执行: mise install）"
    return 0
  fi
  if [[ $DRY_RUN == 1 ]]; then
    if (( ${#TOOLS_ARR[@]} > 0 )); then
      plan "cd $TARGET_HOME && HOME=$TARGET_HOME mise install ${TOOLS_ARR[*]}"
    else
      plan "cd $TARGET_HOME && HOME=$TARGET_HOME mise install"
    fi
    return 0
  fi
  info "正在通过 mise 安装 CLI 工具..."
  local rc=0
  (
    export HOME="$TARGET_HOME"
    cd "$TARGET_HOME"
    if (( ${#TOOLS_ARR[@]} > 0 )); then
      mise install "${TOOLS_ARR[@]}"
    else
      mise install
    fi
  ) || rc=$?
  if (( rc == 0 )); then
    return 0
  fi
  # 个别工具装不上不该让整个安装半途而废：mise 已经把能装的都装了，这里记下
  # 没装上的工具，继续后面的步骤；小结里列出，最后以退出码 1 结束。
  TOOLS_INSTALL_FAILED=1
  collect_failed_tools
  if (( ${#TOOLS_FAILED[@]} > 0 )); then
    warn "有 ${#TOOLS_FAILED[@]} 个工具没有装上（原因见上方 mise 的输出）: ${TOOLS_FAILED[*]}"
  else
    warn "mise install 以退出码 $rc 结束，但没有列出没装上的工具；原因见上方 mise 的输出"
  fi
}

# 问 mise 哪些工具还没装上（mise ls --missing），把「名字 版本」记进
# TOOLS_FAILED。给了 --tools 时只保留这次要装的那几个（配置里没被点名的工具
# 本来就不装）。这一步自己也失败时 TOOLS_FAILED 保持为空，由调用方给出笼统的提示。

collect_failed_tools() {
  local line name version rest item tool matched seen
  TOOLS_FAILED=()
  while IFS= read -r line; do
    line=$(printf '%s' "$line" | sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g')
    read -r name version rest <<< "$line"
    # read 把空白合并后，「(missing)」是第三个词（rest 以它开头）
    [[ ${rest:-} == "(missing)"* ]] || continue
    if (( ${#TOOLS_ARR[@]} > 0 )); then
      # 只保留被点名的工具：tool 等于 name、或以 name@ 开头
      # （npm:@scope/pkg 这种名字里本来就含 @，不能用「去掉 @ 后面的部分」来比较）
      matched=0
      for tool in "${TOOLS_ARR[@]}"; do
        if [[ $tool == "$name" || $tool == "$name@"* ]]; then
          matched=1
          break
        fi
      done
      if (( matched == 0 )); then
        continue
      fi
    fi
    item="$name $version"
    seen=0
    # bash 3.2 下 set -u 会把空数组的展开当成未绑定变量，先检查长度
    if (( ${#TOOLS_FAILED[@]} > 0 )); then
      for tool in "${TOOLS_FAILED[@]}"; do
        if [[ $tool == "$item" ]]; then
          seen=1
          break
        fi
      done
    fi
    if (( seen == 0 )); then
      TOOLS_FAILED+=("$item")
    fi
  done < <(
    export HOME="$TARGET_HOME"
    cd "$TARGET_HOME"
    mise ls --missing 2>/dev/null || true
  )
}


## ☰ macOS 专属：Homebrew Bundle
# 只负责字体和图形应用；CLI 工具由 mise 管理。

install_brew_bundle() {
  if ! command -v brew >/dev/null 2>&1; then
    warn "未检测到 brew，请先手动安装 Homebrew: /bin/bash -c \"\$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\""
    return 0
  fi
  if [[ ! -f "$ROOT/Brewfile" ]]; then
    warn "未找到 $ROOT/Brewfile，跳过 brew bundle"
    return 0
  fi
  if [[ $DRY_RUN == 1 ]]; then
    plan "brew bundle --file=\"$ROOT/Brewfile\" --no-upgrade"
    return 0
  fi
  info "正在通过 Homebrew 安装字体与应用..."
  brew bundle --file="$ROOT/Brewfile" --no-upgrade
}


## ☰ 安装后钩子
# 仓库里的 local/ 目录不入库（见 .gitignore），用于放置本机专属的收尾脚本。

run_after_install_hook() {
  local hook="$ROOT/local/after-install.sh"
  if [[ -x $hook ]]; then
    if [[ $DRY_RUN == 1 ]]; then
      plan "运行安装后钩子: $hook"
      return 0
    fi
    info "运行安装后钩子: $hook"
    "$hook"
  fi
}


## ☰ 小结
# 打印链接了哪些、备份了哪些、生成了哪些，以及下一步提示。

print_summary() {
  local item
  info "────────────────────────────────────────"
  if (( ${#LINKED[@]} > 0 )); then
    for item in "${LINKED[@]}"; do
      info "  链接: $item"
    done
  fi
  if (( ${#BACKED_UP[@]} > 0 )); then
    for item in "${BACKED_UP[@]}"; do
      info "  备份: $item"
    done
  fi
  if (( ${#GENERATED[@]} > 0 )); then
    for item in "${GENERATED[@]}"; do
      info "  生成: $item"
    done
  fi
  if (( ${#TOOLS_FAILED[@]} > 0 )); then
    warn "以下工具没有装上（退出码将为 1；解决后重新运行安装脚本即可补装）:"
    for item in "${TOOLS_FAILED[@]}"; do
      warn "  $item"
    done
  fi
  if (( TOOLS_INSTALL_FAILED == 1 )); then
    info "其余步骤已完成。下一步：重新打开终端以加载新配置。"
  else
    info "完成。下一步：重新打开终端以加载新配置。"
  fi
  if [[ $PLATFORM == linux ]]; then
    info "可选：把 zsh 设为默认 shell —— chsh -s \"\$(command -v zsh)\""
  fi
}


## ☰ 主流程
# 步骤顺序：定位目录 -> [--unlink] -> 依赖 -> 建链接 -> 旧 Ghostty 配置 ->
# 本机文件 -> mise 工具 -> brew bundle -> 安装后钩子 -> 小结。

main() {
  parse_args "$@"

  if [[ $SHOW_HELP == 1 ]]; then
    usage
    exit 0
  fi

  # 仓库根目录 = 脚本所在目录的真实路径
  local script_path="${BASH_SOURCE[0]:-$0}"
  ROOT=$(cd -- "$(dirname -- "$script_path")" 2>/dev/null && pwd -P) || ROOT=$PWD

  # 通过管道运行（脚本所在目录没有 links.tsv）时，先就位仓库再 exec
  if [[ ! -f "$ROOT/links.tsv" ]]; then
    bootstrap_and_exec "$@"
  fi

  # 确定平台：--platform 优先，否则看 uname -s
  if [[ -n $OPT_PLATFORM ]]; then
    case $OPT_PLATFORM in
      darwin|linux)
        PLATFORM=$OPT_PLATFORM
        ;;
      windows)
        die "--platform windows 不受支持：Windows 请使用 install.ps1 安装"
        ;;
      *)
        die "无法识别的平台: $OPT_PLATFORM (可选: darwin, linux)"
        ;;
    esac
  else
    local uname_s
    uname_s=$(uname -s)
    case $uname_s in
      Darwin) PLATFORM=darwin ;;
      Linux)  PLATFORM=linux ;;
      *)
        die "无法识别的操作系统: $uname_s (可用 --platform 强制指定 darwin 或 linux)"
        ;;
    esac
  fi

  # 交互模式检测：能打开 /dev/tty 且没有 --yes 才算交互；
  # 提问一律对 /dev/tty 读写（脚本可能从管道运行）。
  # 注意重定向从左到右生效，须用分组把 2>/dev/null 套在 exec 外面才能挡住失败报错。
  if [[ $OPT_YES != 1 ]]; then
    if { exec 3<>/dev/tty; } 2>/dev/null; then
      INTERACTIVE=1
    fi
  fi

  DRY_RUN=$OPT_DRY_RUN
  UNLINK=$OPT_UNLINK
  LINK_ONLY=$OPT_LINK_ONLY

  # --link-only 等价于跳过所有联网与安装类步骤
  if [[ $LINK_ONLY == 1 ]]; then
    SKIP_ALL="zsh,mise,install,brew,hook"
  fi
  if [[ -n $OPT_SKIP ]]; then
    SKIP_ALL="${SKIP_ALL:+$SKIP_ALL,}$OPT_SKIP"
  fi

  # 目标 HOME：默认 $HOME，取真实绝对路径
  if [[ -n $OPT_HOME ]]; then
    TARGET_HOME=$(realpath_sh "$OPT_HOME")
  else
    TARGET_HOME=$(realpath_sh "$HOME")
  fi

  # --unlink：撤销后直接退出，不做其它步骤
  if [[ $UNLINK == 1 ]]; then
    collect_links
    do_unlink
    exit 0
  fi

  # 依赖（zsh / mise）
  if [[ $LINK_ONLY != 1 ]]; then
    ensure_deps
  fi

  # 按链接清单建立软链接
  collect_links
  do_links

  # macOS 专属：移走旧版 Ghostty 配置（--link-only 模式也要处理）
  if [[ $PLATFORM == darwin ]]; then
    if ! skip_has ghostty; then
      fix_ghostty_legacy
    fi
  fi

  # 生成本机专属文件
  if ! skip_has personal; then
    generate_local_files
  fi

  if [[ $LINK_ONLY != 1 ]]; then
    if ! skip_has install; then
      install_mise_tools
    fi
    if [[ $PLATFORM == darwin ]]; then
      if ! skip_has brew; then
        install_brew_bundle
      fi
    fi
    if ! skip_has hook; then
      run_after_install_hook
    fi
  fi

  print_summary

  # mise install 以非零结束就说明工具有没装上的（即使列不出具体是哪个），
  # 以退出码 1 结束：配置链接、本机文件、安装后钩子等已完成，人与自动化都能
  # 从退出码发现问题；解决后重新运行脚本即可补装（幂等）
  if (( TOOLS_INSTALL_FAILED == 1 )); then
    exit 1
  fi
}

main "$@"

#!/usr/bin/env bash
# ==============================================================================
# install-scenario.sh —— 第 3 层：真实安装冒烟场景
#
# 用途:
#   在目标机（Linux 容器或 GitHub 托管 runner）上把 install.sh 真实地完整跑一遍，
#   然后做 TERM=dumb 的首次启动检查（tests/smoke-first-start.zsh），再用安装出来
#   的环境启动交互式 zsh 做冒烟断言（tests/smoke-assert.zsh），最后测量 zsh 启动
#   耗时。与第 2 层的链接测试互补：这里覆盖的是
#   「sudo 安装 zsh、安装 mise、mise 下载 CLI 工具、zinit 克隆插件、补全生成」
#   等真实安装路径。
#
# 用法:
#   bash tests/install-scenario.sh
#   容器里由 tests/container-entry.sh 调用；CI 里由 install job 直接执行。
#   不要在自己的日常机器上运行本脚本。
#
# 它做了什么:
#   1. 建一个临时工作目录（脚本退出时由 trap 自动删除），把被测仓库复制到
#      工作目录下的 repo/（仓库可能是只读挂载的，必须先复制再安装），并在
#      工作目录下建 home/ 作为安装目标；
#   2. 用干净的环境变量（只有 HOME / PATH / DEV_CONFIG_GIT_NAME /
#      DEV_CONFIG_GIT_EMAIL）在仓库副本之外运行 repo/ 里的 install.sh，
#      参数为 --home <临时 HOME> --yes --tools <工具集> --skip brew；
#   3. 用干净的环境变量（HOME=临时 HOME，PATH=/usr/local/bin:/usr/bin:/bin，
#      TERM=dumb）启动交互式 zsh，source tests/smoke-first-start.zsh——
#      这是该临时 HOME 的第一次交互式启动，插件第一次安装，会触发 zinit 在
#      TERM=dumb 下的上游缺陷，要验证的是 .zshrc 仍然走到了末尾；
#   4. 用干净的环境变量（HOME=临时 HOME，PATH=/usr/local/bin:/usr/bin:/bin，
#      TERM=xterm-256color）启动交互式 zsh，source tests/smoke-assert.zsh，
#      按其 smoke_failed 计数判断成败；
#   5. 连续 3 次执行 zsh -i -c exit，用 bash 的 time 打印每次秒数（仅作
#      信息输出，不作为判定条件）。
#
# 本脚本不会碰当前用户真实的 $HOME：安装目标是临时工作目录下的 home/，
# 所有可能写文件的命令都以该临时 HOME 运行。
#
# 环境变量:
#   DEV_CONFIG_SRC          被测仓库的位置（默认为本脚本所在目录的上一级）
#   DEV_CONFIG_TEST_TOOLS   mise 工具列表（空格分隔，默认 starship zoxide
#                           fzf atuin jq lsd bat ripgrep fd sd node）
#
# 兼容 macOS 自带的 bash 3.2。退出码: 0 通过，1 失败。
# ==============================================================================

set -eu

# 被测仓库的位置：DEV_CONFIG_SRC 优先，否则取本脚本所在目录的上一级
SRC=${DEV_CONFIG_SRC:-$(cd "$(dirname "$0")/.." && pwd -P)}
# mise 工具集：环境变量 DEV_CONFIG_TEST_TOOLS（空格分隔）。
# install.sh 的 --tools 接收单个参数，整体加引号传递。
TOOLS=${DEV_CONFIG_TEST_TOOLS:-starship zoxide fzf atuin jq lsd bat ripgrep fd sd node}

# --- 临时工作目录：脚本退出（含中断）时删除 ------------------------------------
WORK=$(mktemp -d "${TMPDIR:-/tmp}/dev-config-smoke.XXXXXXXX")
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT
trap 'cleanup; trap - EXIT; exit 130' INT TERM

REPO="$WORK/repo"     # 仓库副本：安装只对它运行
HOME_T="$WORK/home"   # 安装目标 HOME（绝不是当前用户真实的 $HOME）

step() { printf '\n========== %s ==========\n' "$*"; }

mkdir -p "$REPO" "$HOME_T"
# 仓库可能是只读挂载的，先完整复制一份再安装
cp -R "$SRC/." "$REPO/"

# --- 第一步：真实安装 ----------------------------------------------------------
# 环境变量只有 HOME（临时 HOME）、PATH（沿用当前 PATH）和两个 git 身份变量
# （用不含 @ 的假值，不指向任何真实邮箱）。
step '第一步：运行 install.sh 真实安装（目标 = 临时 HOME）'
install_ok=0
if (
  cd "$WORK" &&
  env -i \
    HOME="$HOME_T" \
    PATH="$PATH" \
    DEV_CONFIG_GIT_NAME=smoke-user \
    DEV_CONFIG_GIT_EMAIL=addr.example.invalid \
    bash "$REPO/install.sh" --home "$HOME_T" --yes --tools "$TOOLS" --skip brew
); then
  install_ok=1
else
  printf 'install-scenario: 安装失败（install.sh 退出码非 0）\n' >&2
fi

# --- 第二步：TERM=dumb 的首次启动检查（仅安装成功后执行）----------------------
# 用与冒烟断言相同的方式启动交互式 zsh，区别只在 TERM=dumb，且 source 的是
# tests/smoke-first-start.zsh。这是该临时 HOME 的第一次交互式启动：此时插件是
# 第一次安装，TERM 为 dumb 会触发 zinit 的上游缺陷（说明见 smoke-first-start.zsh
# 的文件头与 .config/zsh/plugins.zsh）；要验证的是 .zshrc 仍然走到了末尾。
# 每条断言打印 PASS/FAIL，脚本以 smoke_failed 作为退出码。本步失败则整个场景
# 失败，后面的步骤不再执行。
first_start_ok=0
if [ "$install_ok" -eq 1 ]; then
  step '第二步：TERM=dumb 的首次启动检查（tests/smoke-first-start.zsh）'
  if (
    cd "$WORK" &&
    env -i \
      HOME="$HOME_T" \
      PATH=/usr/local/bin:/usr/bin:/bin \
      TERM=dumb \
      DEV_CONFIG_SMOKE="$REPO/tests/smoke-first-start.zsh" \
      zsh -i -c 'source "$DEV_CONFIG_SMOKE"; exit $smoke_failed'
  ); then
    first_start_ok=1
  else
    printf 'install-scenario: TERM=dumb 的首次启动检查未通过\n' >&2
  fi
fi

# --- 第三步：冒烟断言（仅首次启动检查通过后执行）------------------------------
# 交互式 zsh 加载 tests/smoke-assert.zsh：此时 .zshenv 与 .zshrc 已完整加载，
# 每条断言打印 PASS/FAIL，脚本以 smoke_failed 作为退出码。
smoke_ok=0
if [ "$install_ok" -eq 1 ] && [ "$first_start_ok" -eq 1 ]; then
  step '第三步：交互式 zsh 冒烟断言（tests/smoke-assert.zsh）'
  # TERM=xterm-256color：这是 zinit 的一个上游缺陷。zinit 首次安装插件后会重新
  # 初始化补全，其中一步用 print 打印被遗忘的命令名；TERM 为 dumb 或未设置时
  # zinit 不输出颜色，命令名顶在最前面，而 zsh-completions 的 _cmake 登记的命令名
  # 以 -v 开头（-value-,CMAKE_GENERATOR,-default-），被当成了 print 的 -v 选项，
  # 报错 not an identifier，正在被 source 的 plugins.zsh 随之中止（模板已把
  # zinit 调用隔离进 plugins.zsh，见 .config/zsh/plugins.zsh 的文件头说明）。
  # 该缺陷只在 TERM 为 dumb 或未设置、并且有插件是首次安装时触发；真实终端里
  # TERM 总是有值，所以测试也设置 TERM（下文第四步同理）。
  if (
    cd "$WORK" &&
    env -i \
      HOME="$HOME_T" \
      PATH=/usr/local/bin:/usr/bin:/bin \
      TERM=xterm-256color \
      DEV_CONFIG_SMOKE="$REPO/tests/smoke-assert.zsh" \
      zsh -i -c 'source "$DEV_CONFIG_SMOKE"; exit $smoke_failed'
  ); then
    smoke_ok=1
  else
    printf 'install-scenario: 冒烟断言未全部通过\n' >&2
  fi
fi

# --- 第四步：启动耗时（仅信息输出，不作为判定条件）----------------------------
if [ "$install_ok" -eq 1 ] && [ "$first_start_ok" -eq 1 ] && [ "$smoke_ok" -eq 1 ]; then
  step '第四步：交互式 zsh 启动耗时（3 次，仅供参考）'
  i=1
  while [ "$i" -le 3 ]; do
    printf '第 %d/3 次: ' "$i"
    # TERM=xterm-256color：原因见第三步的注释（zinit 上游缺陷，真实终端里
    # TERM 总是有值，测试同样设置）。首次安装已在第二步完成，这里不再是首次
    # 触发路径，但保持与冒烟断言一致的环境。
    # time 输出走 stderr，重定向到 stdout；TIMEFORMAT 控制显示格式
    { TIMEFORMAT='%R 秒'; time env -i \
      HOME="$HOME_T" \
      PATH=/usr/local/bin:/usr/bin:/bin \
      TERM=xterm-256color \
      zsh -i -c exit; } 2>&1 || true
    i=$((i + 1))
  done
fi

# --- 汇总 ----------------------------------------------------------------------
step '汇总'
if [ "$install_ok" -eq 1 ] && [ "$first_start_ok" -eq 1 ] && [ "$smoke_ok" -eq 1 ]; then
  printf '第 3 层安装冒烟场景通过：真实安装 + TERM=dumb 首次启动检查 + 冒烟断言全部通过\n'
  exit 0
fi
printf '第 3 层安装冒烟场景失败: install_ok=%s first_start_ok=%s smoke_ok=%s\n' \
  "$install_ok" "$first_start_ok" "$smoke_ok" >&2
exit 1

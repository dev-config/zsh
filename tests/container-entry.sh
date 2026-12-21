#!/usr/bin/env bash
# ==============================================================================
# container-entry.sh —— 第 3 层（真实安装冒烟）的容器入口，以 root 运行
#
# 用途:
#   在纯净的 ubuntu / debian 基础镜像里为目标发行版补齐第 3 层的前置条件
#   （sudo / curl / git / ca-certificates；刻意不装 zsh——zsh 必须由
#   install.sh 自己通过 sudo 安装，这正是第 3 层要验证的路径），
#   然后创建普通用户 tester 并降权执行 tests/install-scenario.sh。
#
# 用法（由宿主机上的 tests/run.sh --install 启动）:
#   docker run --rm -v "<仓库>:/src:ro" <发行版镜像> bash /src/tests/container-entry.sh
# ==============================================================================

set -eu

export DEBIAN_FRONTEND=noninteractive

# 前置条件：sudo（install.sh 用它装 zsh）、curl（下载 mise）、
# git（zinit 克隆插件）、ca-certificates（HTTPS）、libatomic1（mise 安装的
# node 26+ 官方 Linux 二进制依赖 libatomic.so.1，最小化基础镜像里没有）。
# --no-install-recommends 最小化安装。刻意不装 zsh：zsh 必须由 install.sh
# 自己通过 sudo 安装，这正是第 3 层要验证的路径。
apt-get update
apt-get install -y --no-install-recommends sudo curl git ca-certificates libatomic1
rm -rf /var/lib/apt/lists/*

# 测试用户 tester：建 home 目录，shell 为 /bin/bash，配置免密码 sudo
# （install.sh 的 sudo apt-get 必须能非交互执行；先删除旧配置保证幂等）
if ! id tester >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash tester
fi
printf '%s\n' 'tester ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/tester
chmod 440 /etc/sudoers.d/tester

# 降权到 tester 执行安装场景；su 的退出码（即场景的退出码）作为本脚本退出码
exec su -l tester -c 'DEV_CONFIG_SRC=/src bash /src/tests/install-scenario.sh'

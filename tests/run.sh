#!/usr/bin/env bash
# ==============================================================================
# 本地测试入口（在宿主机上运行，兼容 macOS 自带的 bash 3.2）
#
# 所有测试都在 Docker 容器里执行，宿主机上只负责构建镜像和启动容器：
#   - 第 1 层  tests/static.test.mjs       静态检查（语法 / 清单格式 / 机密扫描等）
#              tests/profile-init.test.mjs profile.interactive.ps1 初始化顺序的
#                                          回归测试（mise hook-env 必须先于
#                                          starship 等工具初始化；没有 pwsh
#                                          或 script 时跳过）
#   - 第 2 层  tests/link.test.mjs         隔离的链接测试（install.sh 只在容器内的
#                                          临时目录副本上运行，绝不碰真实 $HOME）
#              tests/link-ps.test.mjs      同上，对应 Windows 的 install.ps1
#                                          （没有 pwsh 的环境整组自动跳过）
#              tests/install-ps.test.mjs   install.ps1 的 $PROFILE 接入与本机
#                                          文件生成测试（同样没有 pwsh 时跳过）
#              tests/steps-ps.test.mjs     install.ps1 各步骤函数的单元测试
#                                          （DEV_CONFIG_INSTALL_LIBRARY=1 只加载
#                                          函数；没有 pwsh / python3 时跳过）
#   - 第 3 层  tests/install-scenario.sh   真实安装冒烟场景（加 --install 运行：
#                                          在 ubuntu / debian 基础镜像里真实安装
#                                          zsh / mise / CLI 工具并做冒烟断言，
#                                          需要联网，比较慢）
#              tests/install-scenario.ps1  同上，对应 Windows 的 install.ps1
#                                          （加 --install 运行：用测试镜像本身跑，
#                                          镜像里有 pwsh 与 node；需要联网）
#
# 用法:
#   tests/run.sh [选项]
#
# 选项:
#   --build     构建镜像时不使用缓存（--no-cache）
#   --install   除第 1、2 层外，再依次在每个基础镜像里运行第 3 层
#               （需要联网，比较慢；任何一个镜像失败则最终退出码为 1，
#               但两个镜像都会跑完）
#   -h, --help  打印本帮助
#
# 环境变量:
#   DEV_CONFIG_TEST_IMAGE           测试镜像名（默认 dev-config-test:local）
#   DEV_CONFIG_TEST_INSTALL_IMAGES  第 3 层的基础镜像列表（空格分隔，
#                                   默认 "ubuntu:24.04 debian:12"）
#
# 退出码: 第 1、2 层（node --test）与所有第 3 层容器全部成功才为 0。
# ==============================================================================

set -eu

usage() {
  cat <<'USAGE'
用法: tests/run.sh [选项]

在 Docker 容器里运行本仓库的全部本地测试（宿主机只构建镜像和启动容器，
仓库以只读方式挂载进容器，不会改动宿主机上的任何文件）。

选项:
  --build     构建镜像时不使用缓存（--no-cache）
  --install   除第 1、2 层外，再依次在每个基础镜像里运行 zsh 的第 3 层（真实
              安装冒烟场景，需要联网，比较慢），最后在测试镜像里运行 PowerShell
              的第 3 层（install-scenario.ps1，需要联网）
  -h, --help  打印本帮助

环境变量:
  DEV_CONFIG_TEST_IMAGE           测试镜像名（默认 dev-config-test:local）
  DEV_CONFIG_TEST_INSTALL_IMAGES  第 3 层的基础镜像列表（空格分隔，
                                  默认 "ubuntu:24.04 debian:12"）
USAGE
}

# --- 解析选项 ---
no_cache=0
run_install=0
for arg in "$@"; do
  case $arg in
    --build)   no_cache=1 ;;
    --install) run_install=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      printf 'tests/run.sh: 无法识别的选项: %s (用 -h 查看用法)\n' "$arg" >&2
      exit 1
      ;;
  esac
done

# --- 前置检查：没有 docker 直接报错退出 ---
if ! command -v docker >/dev/null 2>&1; then
  printf 'tests/run.sh: 未找到 docker 命令，请先安装并启动 Docker。\n' >&2
  exit 1
fi

# 仓库根目录 = 本脚本所在目录的上一级
ROOT=$(cd "$(dirname "$0")/.." && pwd -P)
# 镜像名与 DEV_CONFIG_SRC 无关，只看 DEV_CONFIG_TEST_IMAGE
IMAGE=${DEV_CONFIG_TEST_IMAGE:-dev-config-test:local}

# --- 构建镜像（构建上下文只用 tests/ 目录，Dockerfile 不需要仓库其它文件）---
if [ "$no_cache" -eq 1 ]; then
  docker build --no-cache -t "$IMAGE" "$ROOT/tests"
else
  docker build -t "$IMAGE" "$ROOT/tests"
fi

# --- 运行第 1、2 层测试 ---
# 仓库以只读方式挂载到 /src，容器里以 node 用户跑 node --test；
# install.sh / install.ps1 相关测试会在容器内部先把 /src 复制到临时目录再运行。
# 刻意不传 DEV_CONFIG_SRC，与 CI 的 node --test 保持一致：本地入口和 CI 走
# 同一条仓库根目录解析路径（tests/lib.mjs 的 SRC，没有环境变量时取本文件的
# 上一级目录）。第 3 层的场景脚本自己要读 DEV_CONFIG_SRC，仍单独传该变量。
exit_code=0
docker run --rm --user node -v "$ROOT:/src:ro" "$IMAGE" \
  node --test /src/tests/static.test.mjs /src/tests/link.test.mjs /src/tests/link-ps.test.mjs /src/tests/install-ps.test.mjs /src/tests/steps-ps.test.mjs /src/tests/profile-init.test.mjs || exit_code=$?

# --- 运行第 3 层（真实安装冒烟场景，可选）---
# 依次在每个基础镜像里启动全新的容器：container-entry.sh 以 root 补齐前置条件
# （sudo / curl / git；zsh 由 install.sh 自己装），再降权到 tester 用户执行
# tests/install-scenario.sh。仓库以只读方式挂载在 /src。
install_exit=0
if [ "$run_install" -eq 1 ]; then
  # 基础镜像列表可被环境变量覆盖（空格分隔）；下面 $install_images
  # 是刻意的空格分隔展开，shellcheck 见 SC2086
  install_images=${DEV_CONFIG_TEST_INSTALL_IMAGES:-ubuntu:24.04 debian:12}
  # shellcheck disable=SC2086
  for img in $install_images; do
    printf '\n===== 第 3 层（真实安装冒烟）: %s =====\n' "$img"
    if docker run --rm -v "$ROOT:/src:ro" "$img" \
      bash /src/tests/container-entry.sh; then
      printf '===== 第 3 层通过: %s =====\n' "$img"
    else
      printf '===== 第 3 层失败: %s =====\n' "$img" >&2
      install_exit=1
    fi
  done

  # PowerShell 一侧的第 3 层：用测试镜像本身跑（镜像里有 pwsh 与 node），
  # 不需要 container-entry.sh 补前置条件。需要联网（下载 mise 与 CLI 工具）。
  printf '\n===== 第 3 层（PowerShell / install.ps1，在测试镜像里运行） =====\n'
  if docker run --rm --user node -v "$ROOT:/src:ro" -e DEV_CONFIG_SRC=/src "$IMAGE" \
    pwsh -NoProfile -File /src/tests/install-scenario.ps1; then
    printf '===== 第 3 层（PowerShell）通过 =====\n'
  else
    printf '===== 第 3 层（PowerShell）失败 =====\n' >&2
    install_exit=1
  fi
fi

# 任何一层失败，最终退出码都为 1
if [ "$exit_code" -ne 0 ] || [ "$install_exit" -ne 0 ]; then
  exit 1
fi
exit 0

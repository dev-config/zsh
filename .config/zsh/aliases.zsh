# ==============================================================================
#
#                       ✨ 别名加载器 (aliases.zsh) ✨
#
#   别名的唯一定义处是仓库根目录的 aliases.tsv，zsh 和 PowerShell 各自启动时
#   加载它。本文件只负责读取这张表，把适用于 zsh 的条目注册为别名。
#
#   表格式: 名称<TAB>命令<TAB>适用 shell (zsh / pwsh，省略表示两者都用)，
#   以 # 开头的行和空行会被忽略。
#
# ==============================================================================

# 功能：读取 $DEV_CONFIG_ROOT/aliases.tsv，为适用于 zsh 的条目定义别名。
#       ▸ 用单独的文件描述符 (3<) 读取，不占用标准输入。
#       ▸ 兼容 CRLF：去掉字段末尾可能存在的 \r。
#       ▸ scope 为空、all 或 zsh 时定义；等于 pwsh 时跳过 (pwsh 那边自行加载)。
#       ▸ 用匿名函数封装，读完即释放，不在环境里留下临时函数和变量。
() {
  local table="$DEV_CONFIG_ROOT/aliases.tsv"
  # 仓库根目录未知或表文件不存在时直接返回，不报错
  [[ -n "$table" && -r "$table" ]] || return 0

  local name cmd scope
  while IFS=$'\t' read -r name cmd scope <&3; do
    # 跳过空行和 # 开头的注释行
    [[ -z "$name" || "$name" == \#* ]] && continue
    # 去掉字段末尾可能存在的 \r (Windows 换行符残留)
    name="${name%$'\r'}"
    cmd="${cmd%$'\r'}"
    scope="${scope%$'\r'}"
    # 只定义适用范围包含 zsh 的条目
    if [[ -z "$scope" || "$scope" == all || "$scope" == zsh ]]; then
      alias "$name=$cmd"
    fi
  done 3< "$table"
}

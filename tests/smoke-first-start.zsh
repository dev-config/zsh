# ==============================================================================
# smoke-first-start.zsh —— 第 3 层 TERM=dumb 的首次启动检查
#（由 tests/install-scenario.sh 在安装之后、冒烟断言之前加载）
#
# 加载上下文：install-scenario.sh 用干净的环境变量（HOME=临时 HOME，
# PATH=/usr/local/bin:/usr/bin:/bin，TERM=dumb，另有 DEV_CONFIG_SMOKE 指向本文件）
# 启动 zsh -i -c 'source "$DEV_CONFIG_SMOKE"; exit $smoke_failed'，且这是该
# 临时 HOME 的第一次交互式启动。
#
# 用途与原因：此时插件是第一次安装，TERM 为 dumb 会触发 zinit 的一个上游缺陷
# （zinit 首次安装插件后重新初始化补全，其中一步对以 -v 开头的命令名调用
# print，zsh 报错 not an identifier，中止正在被 source 的文件）。模板已把
# zinit 的调用隔离进 plugins.zsh，所以出错的只是 plugins.zsh 本身；本文件
# 要验证的正是：出错时 .zshrc 仍然走到了末尾——即排在 plugins.zsh 之后的
# mise、别名、函数、历史等配置全部生效。
#
# 每条断言打印 PASS/FAIL 加中文说明，并累加 smoke_passed / smoke_failed；
# 调用方以 $smoke_failed 作为退出码（0 = 全部通过）。
# ==============================================================================

typeset -i smoke_passed=0 smoke_failed=0

# 断言结果输出：PASS / FAIL 加说明并累加对应计数器
smoke_pass() {
  print -r -- "PASS: $1"
  (( smoke_passed += 1 ))
}
smoke_fail() {
  print -r -- "FAIL: $1"
  (( smoke_failed += 1 ))
}

smoke_first_start_main() {
  # 1. greet_user 是函数（functions.zsh 在 plugins.zsh 之后加载）
  if (( $+functions[greet_user] )); then
    smoke_pass "1. 函数 greet_user 已定义"
  else
    smoke_fail "1. 函数 greet_user 已定义"
  fi

  # 2. aliases[ls] 已定义（aliases.zsh 在 plugins.zsh 之后加载）
  if [[ -n "${aliases[ls]:-}" ]]; then
    smoke_pass "2. aliases[ls] 已定义 (${aliases[ls]})"
  else
    smoke_fail "2. aliases[ls] 已定义 (实际: '$(alias ls 2>/dev/null)')"
  fi

  # 3. proxy_on、proxy_off 是函数（proxy.zsh 在 plugins.zsh 之后加载）
  for name in proxy_on proxy_off; do
    if (( $+functions[$name] )); then
      smoke_pass "3. 函数 $name 已定义"
    else
      smoke_fail "3. 函数 $name 已定义"
    fi
  done

  # 4. HISTFILE 已设置且非空（历史配置在 plugins.zsh 之后执行）
  if [[ -n "$HISTFILE" ]]; then
    smoke_pass "4. HISTFILE 已设置且非空 ($HISTFILE)"
  else
    smoke_fail "4. HISTFILE 已设置且非空 (实际: '${HISTFILE:-}')"
  fi

  # 5. mise 是 shell 函数（说明 .zshrc 里的 mise activate 执行到了）
  if (( $+functions[mise] )); then
    smoke_pass "5. mise 是 shell 函数（mise activate 已执行）"
  else
    smoke_fail "5. mise 是 shell 函数（mise activate 未生效，.zshrc 可能未走到末尾）"
  fi
}

smoke_first_start_main

print -r -- ''
print -r -- "TERM=dumb 首次启动检查汇总: 通过 $smoke_passed 条, 失败 $smoke_failed 条"

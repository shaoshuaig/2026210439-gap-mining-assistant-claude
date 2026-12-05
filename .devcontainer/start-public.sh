#!/usr/bin/env bash
# 在 GitHub Codespaces 中以公网模式启动 06-MVP。
# 作者 key 等配置来自仓库的 Codespaces secrets（ANTHROPIC_API_KEY、LLM_PROVIDER、LLM_BASE_URL、EXTRACT_MODEL、SYNTH_MODEL），不写在代码里。
cd "$(dirname "$0")/../06-MVP" || exit 1
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "PDF 解析需要 Node.js 24 或以上，请按 devcontainer 配置重建运行环境。" >&2
  exit 1
fi
if curl -fs -o /dev/null http://127.0.0.1:3100/; then echo "服务已在运行"; exit 0; fi
# 生命周期脚本和 ssh 会话中可能没有注入 secrets：从 Codespaces 的 secrets 文件补读（值为 base64 编码）
SECRETS=/workspaces/.codespaces/shared/.env-secrets
if [ -f "$SECRETS" ]; then
  while IFS='=' read -r k v; do
    case "$k" in
      ANTHROPIC_API_KEY|OPENAI_API_KEY|LLM_PROVIDER|LLM_BASE_URL|EXTRACT_MODEL|SYNTH_MODEL|DAILY_BUDGET_CNY|MAX_CONCURRENT_JOBS)
        if [ -z "${!k}" ]; then export "$k=$(printf '%s' "$v" | base64 -d 2>/dev/null)"; fi ;;
    esac
  done < "$SECRETS"
fi
mkdir -p /tmp/gap-public
export PUBLIC_MODE=1 PORT=3100 DATA_DIR=/tmp/gap-public
export DAILY_BUDGET_CNY="${DAILY_BUDGET_CNY:-50}" MAX_CONCURRENT_JOBS="${MAX_CONCURRENT_JOBS:-2}"
nohup setsid node server.js > /tmp/gap-public.log 2>&1 < /dev/null &
disown || true
for ((attempt=0; attempt<30; attempt++)); do
  if curl -fsS -o /dev/null http://127.0.0.1:3100/api/settings 2>/dev/null; then break; fi
  sleep 1
done
if ! curl -fsS -o /dev/null http://127.0.0.1:3100/api/settings; then
  echo "启动失败，请检查 /tmp/gap-public.log" >&2
  exit 1
fi
echo "已启动：端口 3100，日志 /tmp/gap-public.log"

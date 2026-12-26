#!/usr/bin/env bash
# WorkBoard 一键部署：拉代码 → 校验配置与语法 → 备份 → 同步 → 重启服务 → 健康检查（失败自动回滚）
# 用法：cd <仓库目录> && bash deploy/deploy.sh
# 首次部署会自动 clone 缺失内容；后续只需重跑本脚本。
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${WB_APP_DIR:-/home/admin/workboard}"     # 后端运行目录
WEB_DIR="${WB_WEB_DIR:-/opt/workboard/www}"        # nginx 读取的页面目录
SERVICE="workboard"
PORT="${WB_PORT:-8100}"
NODE_BIN="${WB_NODE_BIN:-$(command -v /usr/local/node22/bin/node || command -v node || true)}"
TS="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${APP_DIR}/backups/${TS}"
HEALTH_TMP="$(mktemp /tmp/wb_health.XXXXXX.json)"
trap 'rm -f "$HEALTH_TMP"' EXIT

rollback() {
  echo "    ⚠️  触发自动回滚（恢复到备份 ${BACKUP_DIR}）..."
  if [ -f "${BACKUP_DIR}/server.js" ] && [ "$REPO/server.js" != "$APP_DIR/server.js" ]; then
    cp "${BACKUP_DIR}/server.js" "$APP_DIR/server.js"
  fi
  if [ -f "${BACKUP_DIR}/index.html" ]; then
    sudo cp "${BACKUP_DIR}/index.html" "$WEB_DIR/index.html"
  fi
  sudo systemctl restart "$SERVICE" || true
  echo "    ⚠️  已尝试回滚并重启服务，请检查 journalctl -u $SERVICE"
}

echo "==> [1/7] 拉取最新代码"
cd "$REPO"
git fetch --quiet origin
git pull --quiet --ff-only origin "$(git rev-parse --abbrev-ref HEAD)"
echo "    当前版本: $(git rev-parse --short HEAD)  $(git log -1 --format=%s)"

echo "==> [2/7] 校验配置文件与语法"
if [ ! -f "$APP_DIR/config/workboard.env" ]; then
  echo "    ⚠️  缺少 $APP_DIR/config/workboard.env"
  echo "    请先: cp $REPO/deploy/workboard.env.example $APP_DIR/config/workboard.env"
  echo "    并填入真实密码与 JWT_SECRET（chmod 600）"
  exit 1
fi
if grep -q '^WB_ADMIN_PASSWORD=CHANGE_ME' "$APP_DIR/config/workboard.env"; then
  echo "    ⚠️  workboard.env 的 WB_ADMIN_PASSWORD 仍是占位密码，请先修改"
  exit 1
fi
if grep -q '^WB_JWT_SECRET=CHANGE_ME' "$APP_DIR/config/workboard.env"; then
  echo "    ⚠️  workboard.env 的 WB_JWT_SECRET 仍是占位密钥，请先修改（openssl rand -hex 32）"
  exit 1
fi
if [ -n "$NODE_BIN" ]; then
  "$NODE_BIN" -c "$REPO/server.js"
  for f in "$REPO"/lib/*.js; do
    [ -f "$f" ] && "$NODE_BIN" -c "$f"
  done
  "$NODE_BIN" "$REPO/scripts/lint_prompts.js"
  echo "    server.js、lib/*.js 语法及提示词 Lint 预检通过 ($("$NODE_BIN" -v))"
else
  echo "    ⚠️  未找到 node 可执行文件，无法执行语法预检"
  exit 1
fi

echo "==> [3/7] 部署前备份"
mkdir -p "$BACKUP_DIR"
if [ -f "$APP_DIR/server.js" ]; then
  cp "$APP_DIR/server.js" "${BACKUP_DIR}/server.js"
fi
if [ -f "$WEB_DIR/index.html" ]; then
  cp "$WEB_DIR/index.html" "${BACKUP_DIR}/index.html"
fi
if [ -f "$APP_DIR/data/workboard.db" ]; then
  cp "$APP_DIR/data/workboard.db" "${BACKUP_DIR}/workboard.db"
fi
echo "    已备份至 $BACKUP_DIR"

echo "==> [4/7] 同步后端代码"
if [ "$REPO/server.js" = "$APP_DIR/server.js" ]; then
  echo "    仓库即运行目录，server.js 无需复制"
else
  cp "$REPO/server.js" "$APP_DIR/server.js"
  echo "    server.js 已更新"
fi

echo "==> [5/7] 同步 H5 页面"
sudo mkdir -p "$WEB_DIR"
sudo cp "$REPO/web/workboard.html" "$WEB_DIR/index.html"
sudo chmod -R a+rX "$WEB_DIR"
echo "    页面已部署到 $WEB_DIR/index.html"

echo "==> [6/7] 同步 systemd 单元并重启服务"
if [ -f "$REPO/deploy/workboard.service" ] && [ -d /etc/systemd/system ]; then
  sudo cp "$REPO/deploy/workboard.service" "/etc/systemd/system/${SERVICE}.service"
  sudo systemctl daemon-reload
fi
if systemctl is-active --quiet "$SERVICE" 2>/dev/null; then
  sudo systemctl restart "$SERVICE"
else
  sudo systemctl enable --now "$SERVICE"
fi
sleep 2
if ! systemctl is-active --quiet "$SERVICE"; then
  echo "    ❌ 服务启动失败，最近日志："
  sudo journalctl -u "$SERVICE" -n 20 --no-pager
  rollback
  exit 1
fi
echo "    服务运行中"

echo "==> [7/7] 健康检查"
for i in 1 2 3 4 5; do
  if curl -fsS "http://127.0.0.1:${PORT}/api/healthz" >"$HEALTH_TMP" 2>/dev/null; then
    echo "    ✅ $(cat "$HEALTH_TMP")"
    echo
    echo "部署完成。版本 $(git rev-parse --short HEAD)，地址 https://2566.online/workboard/"
    exit 0
  fi
  sleep 1
done
echo "    ❌ 健康检查失败，最近日志："
sudo journalctl -u "$SERVICE" -n 20 --no-pager
rollback
exit 1

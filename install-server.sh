#!/usr/bin/env bash
# 酒馆快照服务端安装脚本
# 用法：sudo bash install-server.sh [酒馆目录，默认 /opt/SillyTavern]
# 可用环境变量 ST_SNAPSHOT_REPO 覆盖仓库地址。

set -euo pipefail

REPO_URL="${ST_SNAPSHOT_REPO:-__REPO_URL__}"
ST_DIR="${1:-/opt/SillyTavern}"
PLUGIN_DIR="$ST_DIR/plugins/st-snapshot"
SERVICE="${ST_SNAPSHOT_SERVICE:-sillytavern}"

if [ "$REPO_URL" = "__REPO_URL__" ]; then
    echo "请先设置 ST_SNAPSHOT_REPO 为仓库地址，例如："
    echo "  sudo ST_SNAPSHOT_REPO=https://github.com/you/st-snapshot.git bash install-server.sh"
    exit 1
fi

if [ ! -d "$ST_DIR" ]; then
    echo "找不到酒馆目录：$ST_DIR"
    exit 1
fi

if ! command -v git >/dev/null 2>&1; then
    echo "缺少 git，请先安装"
    exit 1
fi

if [ -d "$PLUGIN_DIR/.git" ]; then
    echo "更新已有插件：$PLUGIN_DIR"
    git -C "$PLUGIN_DIR" pull --ff-only
elif [ -d "$PLUGIN_DIR" ]; then
    echo "目录已存在且不是 git 仓库：$PLUGIN_DIR（请先手动备份/移走）"
    exit 1
else
    echo "克隆到：$PLUGIN_DIR"
    git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
fi

OWNER="$(stat -c '%U' "$ST_DIR" 2>/dev/null || echo root)"
chown -R "$OWNER":"$OWNER" "$PLUGIN_DIR"

if command -v systemctl >/dev/null 2>&1; then
    echo "重启服务：$SERVICE"
    systemctl restart "$SERVICE"
else
    echo "未找到 systemctl，请手动重启酒馆"
fi

echo "完成。刷新酒馆页面，扩展设置里会出现「酒馆快照」。"

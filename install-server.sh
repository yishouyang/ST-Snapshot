#!/usr/bin/env bash
# 酒馆快照 / ST-Snapshot 服务端一键安装
# 用法：
#   sudo bash install-server.sh                      # 默认安装到 /opt/SillyTavern
#   sudo bash install-server.sh /path/to/SillyTavern # 指定酒馆目录
#   sudo bash install-server.sh --no-restart         # 装完不重启
set -euo pipefail

REPO_URL="${ST_SNAPSHOT_REPO:-https://github.com/yishouyang/ST-Snapshot.git}"
PLUGIN_NAME="st-snapshot"
UI_NAME="st-snapshot-ui"
RESTART=1

ST_DIR=""
for arg in "$@"; do
    case "$arg" in
        --no-restart) RESTART=0 ;;
        -h|--help)
            sed -n '2,9p' "$0"
            exit 0
            ;;
        *)
            ST_DIR="$arg"
            ;;
    esac
done

log() { printf '\033[1;32m[快照]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[快照]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[快照]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "请用 root 运行：sudo bash $0"

command -v git >/dev/null 2>&1 || die "缺少 git，请先安装：apt install -y git"
command -v node >/dev/null 2>&1 || warn "未找到 node（酒馆自带运行时，可忽略）"

# 自动定位酒馆目录
if [ -z "$ST_DIR" ]; then
    for candidate in /opt/SillyTavern /root/SillyTavern /home/*/SillyTavern /var/lib/SillyTavern; do
        if [ -f "$candidate/server.js" ]; then ST_DIR="$candidate"; break; fi
    done
fi
[ -n "$ST_DIR" ] || die "找不到酒馆目录，请显式传入：sudo bash $0 /path/to/SillyTavern"
[ -f "$ST_DIR/server.js" ] || die "$ST_DIR 下没有 server.js，不像酒馆根目录"
ST_DIR="$(cd "$ST_DIR" && pwd)"
log "酒馆目录：$ST_DIR"

# 运行用户：优先 systemd 里的配置，其次目录属主，最后 root
RUN_USER=""
UNIT=""
if command -v systemctl >/dev/null 2>&1; then
    UNIT="$(systemctl list-units --type=service --all --no-legend 2>/dev/null \
        | awk '/sillytavern/ {print $1; exit}')"
    if [ -n "$UNIT" ]; then
        RUN_USER="$(systemctl show "$UNIT" -p User --value 2>/dev/null || true)"
    fi
fi
if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
    RUN_USER="$(stat -c '%U' "$ST_DIR" 2>/dev/null || echo root)"
fi
log "运行用户：$RUN_USER"

PLUGIN_DIR="$ST_DIR/plugins/$PLUGIN_NAME"
mkdir -p "$ST_DIR/plugins"

if [ -d "$PLUGIN_DIR/.git" ]; then
    log "已存在，拉取更新"
    git -C "$PLUGIN_DIR" fetch --depth 1 origin main
    git -C "$PLUGIN_DIR" reset --hard origin/main
else
    if [ -d "$PLUGIN_DIR" ]; then
        warn "目录已存在但不是 git 仓库，先备份为 $PLUGIN_DIR.bak"
        mv "$PLUGIN_DIR" "$PLUGIN_DIR.bak.$(date +%s)"
    fi
    log "克隆 $REPO_URL"
    git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
fi

chown -R "$RUN_USER" "$PLUGIN_DIR" 2>/dev/null || warn "chown 失败，请手动执行：chown -R $RUN_USER $PLUGIN_DIR"

# 前端面板：插件启动时会自动部署，这里先放一份，避免首次进入页面时看不到
UI_DIR="$ST_DIR/public/scripts/extensions/third-party/$UI_NAME"
mkdir -p "$UI_DIR"
for f in manifest.json extension.js style.css; do
    if [ -f "$PLUGIN_DIR/$f" ]; then
        cp -f "$PLUGIN_DIR/$f" "$UI_DIR/$f"
    fi
done
chown -R "$RUN_USER" "$UI_DIR" 2>/dev/null || true

# 服务端插件需要显式开启
if grep -q '^enableServerPlugins:' "$ST_DIR/config.yaml" 2>/dev/null; then
    if grep -q '^enableServerPlugins: *false' "$ST_DIR/config.yaml" 2>/dev/null; then
        warn "config.yaml 里 enableServerPlugins 为 false，正在改为 true"
        sed -i 's/^enableServerPlugins: *false/enableServerPlugins: true/' "$ST_DIR/config.yaml"
    fi
else
    warn "config.yaml 没有 enableServerPlugins，请手动加上：enableServerPlugins: true"
fi

if [ "$RESTART" -eq 1 ]; then
    if command -v systemctl >/dev/null 2>&1 && [ -n "$UNIT" ] && systemctl is-active --quiet "$UNIT"; then
        log "重启 $UNIT"
        systemctl restart "$UNIT"
        sleep 6
        systemctl is-active --quiet "$UNIT" || die "重启后服务未运行，请查看：journalctl -u $UNIT -n 50"
        log "服务已重启"
    else
        warn "没有找到正在运行的 sillytavern 服务，请手动重启酒馆"
    fi
else
    log "按 --no-restart 跳过重启，请手动重启酒馆"
fi

log "安装完成。刷新酒馆 → 扩展设置 → 「酒馆快照」"
log "若面板没出现，确认 config.yaml 已开启 enableServerPlugins: true"

#!/usr/bin/env bash
# 酒馆快照 / ST-Snapshot 服务端安装 & 更新一体脚本
# 用法：
#   bash install-server.sh                      # 自动定位酒馆目录（含 Termux / 用户目录）
#   bash install-server.sh /path/to/SillyTavern # 指定酒馆目录
#   bash install-server.sh --no-restart         # 装完不重启
#   curl -fsSL https://raw.githubusercontent.com/yishouyang/ST-Snapshot/main/install-server.sh | bash
#
# 不强制 root：只有酒馆目录属于 root 时才需要 sudo；Termux / 普通用户直接跑。
# 已装过的任何布局都能更新：plugins 里是 git 仓库 / 前端「安装扩展」仓库 + 服务端复制件 / 纯复制件。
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
            sed -n '2,11p' "$0" 2>/dev/null || true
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

command -v git >/dev/null 2>&1 || die "缺少 git，请先安装（Debian: apt install git / Termux: pkg install git）"

# 目录属主（GNU / BSD stat 兼容）
owner_of() {
    stat -c '%U' "$1" 2>/dev/null || stat -f '%Su' "$1" 2>/dev/null || echo root
}

# 以仓库属主身份跑 git：root 直接操作别人的仓库会留下 root 属主对象，
# 之后酒馆自己的自动更新（git pull）就会因权限失败。
git_as_owner() {
    local dir="$1"; shift
    local owner
    owner="$(owner_of "$dir")"
    if [ "$(id -u)" -eq 0 ] && [ "$owner" != "root" ]; then
        if command -v runuser >/dev/null 2>&1; then
            runuser -u "$owner" -- git -C "$dir" "$@"
            return
        elif command -v sudo >/dev/null 2>&1; then
            sudo -u "$owner" git -C "$dir" "$@"
            return
        fi
        git config --global --add safe.directory "$dir" 2>/dev/null || true
    fi
    git -C "$dir" "$@"
}

# ---------- 定位酒馆目录 ----------
# 1) 显式参数 2) 脚本本身在酒馆里（从 plugins/ 或 third-party/ 往上找 server.js） 3) 常见路径
if [ -z "$ST_DIR" ]; then
    SELF="$(readlink -f "$0" 2>/dev/null || echo "$0")"
    PROBE="$(dirname "$SELF")"
    while [ "$PROBE" != "/" ] && [ -n "$PROBE" ]; do
        if [ -f "$PROBE/server.js" ]; then ST_DIR="$PROBE"; break; fi
        PROBE="$(dirname "$PROBE")"
    done
fi
if [ -z "$ST_DIR" ]; then
    for candidate in /opt/SillyTavern "$HOME/SillyTavern" /root/SillyTavern /home/*/SillyTavern /var/lib/SillyTavern "$HOME"/SillyTavern*; do
        if [ -f "$candidate/server.js" ]; then ST_DIR="$candidate"; break; fi
    done
fi
[ -n "$ST_DIR" ] || die "找不到酒馆目录，请显式传入：bash $0 /path/to/SillyTavern"
[ -f "$ST_DIR/server.js" ] || die "$ST_DIR 下没有 server.js，不像酒馆根目录"
ST_DIR="$(cd "$ST_DIR" && pwd)"
log "酒馆目录：$ST_DIR"

# 写权限检查：非 root 且写不动才要求提权（Termux / 用户自建酒馆不受影响）
if [ "$(id -u)" -ne 0 ] && [ ! -w "$ST_DIR/plugins" ] && [ ! -w "$ST_DIR" ]; then
    die "当前用户写不了 $ST_DIR，请用酒馆的运行用户执行，或加 sudo"
fi

# 运行用户：systemd 配置优先，其次目录属主
RUN_USER=""
UNIT=""
if command -v systemctl >/dev/null 2>&1; then
    UNIT="$(systemctl list-units --type=service --all --no-legend 2>/dev/null \
        | awk '/sillytavern/ {print $1; exit}' || true)"
    if [ -n "$UNIT" ]; then
        RUN_USER="$(systemctl show "$UNIT" -p User --value 2>/dev/null || true)"
    fi
fi
if [ -z "$RUN_USER" ] || [ "$RUN_USER" = "root" ]; then
    RUN_USER="$(owner_of "$ST_DIR")"
fi
log "运行用户：$RUN_USER"

PLUGIN_DIR="$ST_DIR/plugins/$PLUGIN_NAME"
THIRD_PARTY="$ST_DIR/public/scripts/extensions/third-party"
mkdir -p "$ST_DIR/plugins"

# ---------- 找 git 管理的前端仓库（「安装扩展」装的，目录名不定，认 manifest） ----------
UI_REPO=""
if [ -d "$THIRD_PARTY" ]; then
    for d in "$THIRD_PARTY"/*/; do
        [ -d "$d/.git" ] || continue
        if grep -q '"display_name"[[:space:]]*:[[:space:]]*"酒馆快照"' "$d/manifest.json" 2>/dev/null; then
            UI_REPO="${d%/}"
            break
        fi
    done
fi

# ---------- 安装 / 更新 ----------
if [ -d "$PLUGIN_DIR/.git" ]; then
    log "服务端是 git 仓库，拉取更新"
    git_as_owner "$PLUGIN_DIR" fetch --depth 1 origin main
    git_as_owner "$PLUGIN_DIR" reset --hard origin/main
elif [ -n "$UI_REPO" ]; then
    log "检测到前端扩展仓库：$UI_REPO"
    log "更新前端仓库，并把服务端文件同步到 plugins/$PLUGIN_NAME"
    git_as_owner "$UI_REPO" pull --ff-only || warn "前端仓库拉取失败（可能有本地改动），按当前内容同步服务端"
    mkdir -p "$PLUGIN_DIR"
    find "$UI_REPO" -maxdepth 1 -type f -exec cp -f {} "$PLUGIN_DIR/" \;
else
    if [ -d "$PLUGIN_DIR" ]; then
        warn "目录已存在但不是 git 仓库，先备份为 $PLUGIN_DIR.bak.*"
        mv "$PLUGIN_DIR" "$PLUGIN_DIR.bak.$(date +%s)"
    fi
    log "克隆 $REPO_URL"
    git clone --depth 1 "$REPO_URL" "$PLUGIN_DIR"
fi

# root 安装时把属主交给运行用户，避免酒馆自动更新权限错位
if [ "$(id -u)" -eq 0 ] && [ "$RUN_USER" != "root" ]; then
    chown -R "$RUN_USER" "$PLUGIN_DIR" 2>/dev/null || warn "chown 失败，请手动执行：chown -R $RUN_USER $PLUGIN_DIR"
    if [ -n "$UI_REPO" ]; then
        chown -R "$RUN_USER" "$UI_REPO" 2>/dev/null || true
    fi
fi

# ---------- 前端预部署 ----------
# 已有 git 管理的前端仓库时跳过，避免出现两个同名面板；
# 否则部署完整四件套（必须含 guard.js，缺它前端 import 直接失败、面板不出现）。
if [ -z "$UI_REPO" ]; then
    UI_DIR="$THIRD_PARTY/$UI_NAME"
    mkdir -p "$UI_DIR"
    for f in manifest.json extension.js guard.js style.css; do
        if [ -f "$PLUGIN_DIR/$f" ]; then
            cp -f "$PLUGIN_DIR/$f" "$UI_DIR/$f"
        fi
    done
    if [ "$(id -u)" -eq 0 ] && [ "$RUN_USER" != "root" ]; then
        chown -R "$RUN_USER" "$UI_DIR" 2>/dev/null || true
    fi
else
    log "前端由扩展仓库管理，跳过重复部署"
fi

# ---------- 服务端插件开关 ----------
if grep -q '^enableServerPlugins:' "$ST_DIR/config.yaml" 2>/dev/null; then
    if grep -q '^enableServerPlugins: *false' "$ST_DIR/config.yaml" 2>/dev/null; then
        warn "config.yaml 里 enableServerPlugins 为 false，正在改为 true"
        sed -i 's/^enableServerPlugins: *false/enableServerPlugins: true/' "$ST_DIR/config.yaml"
    fi
else
    warn "config.yaml 没有 enableServerPlugins，请手动加上：enableServerPlugins: true"
fi

# ---------- 重启 ----------
if [ "$RESTART" -eq 1 ]; then
    if command -v systemctl >/dev/null 2>&1 && [ -n "$UNIT" ] && systemctl is-active --quiet "$UNIT"; then
        if [ "$(id -u)" -eq 0 ]; then
            log "重启 $UNIT"
            systemctl restart "$UNIT"
            sleep 6
            systemctl is-active --quiet "$UNIT" || die "重启后服务未运行，请查看：journalctl -u $UNIT -n 50"
            log "服务已重启"
        else
            warn "非 root 无法重启服务，请手动执行：sudo systemctl restart $UNIT"
        fi
    else
        warn "没有检测到 systemd 酒馆服务（Termux / 手动启动属正常），请手动重启酒馆进程"
    fi
else
    log "按 --no-restart 跳过重启，请手动重启酒馆"
fi

log "完成。刷新酒馆页面 → 扩展设置 → 「酒馆快照」"
log "若面板没出现，确认 config.yaml 已开启 enableServerPlugins: true 并重启过酒馆"
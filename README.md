# 酒馆快照 / ST-Snapshot

SillyTavern 的**按账号独立**快照插件：服务端打包 + 前端可视化面板，恢复只覆盖当前账号，不会把其他用户的数据一起回滚。

## 它保存什么

每个账号的数据根是 `data/<handle>/`，按分类打包：

| 分类 | 内容 |
|---|---|
| chats | 聊天 JSONL，包含 `chat_metadata.variables`、`chat_metadata.baibai_book` 等扩展状态 |
| worlds | 世界书 |
| characters | 角色卡 |
| settings | `settings.json`、预设、主题、快捷回复等 |
| extensions | 扩展配置与脚本 |
| baibaoku | 柏宝库 SQLite（柏宝书表格、向量、预设备份） |
| media | 背景、头像、缩略图 |
| backups | 酒馆自带聊天备份（默认关闭，通常几百 MB） |
| other | 其余用户数据 |

SQLite 不是直接拷文件：打包前用 `node:sqlite` 的 `serialize()` 生成一致副本，再写入归档，避免 WAL 正在写入时拿到半个数据库。归档里不会带 `-wal` / `-shm`。

## 性能

- `nice` + `ionice` 以最低 IO 优先级调用 `tar`，gzip 用 `-1` 档。
- 所有账号的快照任务**全局串行**，不会出现多人同时打包抢磁盘。
- 自动快照带空闲检测：默认只有最近 45 秒没有聊天/数据库写入才打包；如果已经拖过一个完整间隔，会强制补一份，避免一直不存。
- 普通文件用硬链接进暂存目录，不额外复制数据；只有 SQLite 会生成一致副本。

## 安装

### 方式 A：服主一条命令（推荐，前后端一起装）

```bash
git clone https://github.com/yishouyang/ST-Snapshot.git /opt/SillyTavern/plugins/st-snapshot
chown -R sillytavern:sillytavern /opt/SillyTavern/plugins/st-snapshot
systemctl restart sillytavern
```

插件启动后会自动把前端面板部署到 `public/scripts/extensions/third-party/st-snapshot-ui/`，刷新酒馆即可在扩展设置里看到「酒馆快照」。

> 也可以直接运行仓库里的 `install-server.sh`（自动克隆到 `/opt/SillyTavern/plugins/st-snapshot` 并部署面板）。
>
> 仓库同时带 `manifest.json`，所以它也可以被酒馆的「安装扩展」直接克隆；但酒馆原生只支持一键安装**前端扩展**，服务端插件仍需上面这条 `git clone`（或运行 `install-server.sh`）。

### 方式 B：酒馆内一键装前端，再补服务端

1. 酒馆 → 扩展 → 安装扩展 → 填 `https://github.com/yishouyang/ST-Snapshot`（勾选 global）。
2. 面板会提示“服务端组件未安装”，按提示把仓库克隆到 `plugins/st-snapshot` 并重启。
3. 如果服务端已经按方式 A 装过，**不要再点安装扩展**，否则会出现两个同名面板。

### 方式 C：只手动复制

把仓库根目录复制到 `plugins/st-snapshot/`；面板文件在 `manifest.json` / `extension.js` / `style.css`。

## 面板

- 可折叠，展开状态记在浏览器本地。
- 自动快照开关、间隔、空闲秒数、保留份数、容量上限。
- 分类勾选、立即快照、列表（恢复 / 下载 / 删除）。
- 顶部徽章显示状态：已启用 / 正在备份 / 服务未就绪。

## 恢复行为

1. 解包到 `.restore-tmp-<时间>`，确认归档可用。
2. 自动创建 `pre-restore` 快照。
3. 当前账号同名目录移到 `.restore-old-<时间>`。
4. 快照内容放回原位。

恢复 `baibaoku` / `settings.json` / `extensions` 后**必须重启酒馆**：运行中的进程还持有旧 SQLite 文件句柄，不重启会继续写旧文件。

## API

`/api/plugins/st-snapshot/v1`

- `GET /status`
- `POST /config`
- `POST /create`
- `POST /list`
- `POST /restore` `{ id }`
- `POST /delete` `{ id }`
- `GET /download?id=`

POST 需要酒馆 CSRF 头，前端已通过 `getRequestHeaders()` 处理。

## 限制

- 快照与酒馆同盘，整机/磁盘损坏会一起丢；重要数据请定期下载到本地。
- 恢复是整目录替换，不合并新消息。
- 自动快照依赖文件 mtime 判断空闲；如果别的程序持续触碰 `chats/`，可能被判定为活跃。

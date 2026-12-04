# 酒馆快照 / ST-Snapshot

SillyTavern 的**按账号独立**快照插件：服务端打包 + 前端可视化面板，恢复只覆盖当前账号，不会把其他用户的数据一起回滚。

v1.4 起内置**聊天守护**：整包快照之外，再给聊天记录加一层「防丢消息」保险（思路参考 [箱装辣白菜](https://github.com/Yuyayun/boxed-lllllabc)）。

## 聊天守护（v1.4）

整包快照只能还原「磁盘上已有的内容」；界面上已出现、但还没写进聊天文件的消息，它救不回来。聊天守护补的就是这一段：

- **自动另存副本**：监听发消息、收消息、编辑、删楼、切换候选回复等事件，聊天一变就把当前内容另存两份——浏览器 IndexedDB 一份、服务器 `data/<账号>/chat-guard/` 一份。酒馆自己的保存失败不影响这两份。
- **保存状态核对**：用酒馆原生 `/api/chats/get` 读回聊天文件，与页面逐楼比对（正文 + 候选回复 + 当前候选），面板显示「已保存 / N 层未写入文件 / X 层内容不一致」。
- **检查与保存分开**：「检查保存状态」只核对不保存；「请求酒馆保存」走酒馆自己的保存逻辑，保存后再核对。
- **合并式恢复，先预览再确认**：
  - 补回未保存楼层：只把文件缺失的末尾楼层补进去，已有楼层不动；
  - 还原楼层内容：逐层勾选，用页面版本覆盖文件版本；
  - 恢复守护历史 / 手动快照：整体覆盖当前聊天，弹窗先列出差异。
- **滚动历史**：每个聊天保留最近 10 份内容变化副本，内容没变不重复存。
- **手动聊天快照**：剧情节点存档，含全部楼层、候选回复与 chat_metadata；不参与任何自动清理。
- 守护副本不进整包快照（高频变化，避免每小时重复打包）；守护目录上限 300 个聊天，淘汰最旧的，但有手动快照的聊天永不淘汰。

守护开关在面板「聊天守护（防丢消息）」折叠块里，默认开启。恢复走酒馆原生保存端点（`force:false`），文件被其他会话改动时酒馆会拒绝写入，不会静默覆盖。

## 它保存什么

每个账号的数据根是 `data/<handle>/`，按分类打包：

| 分类 | 内容 |
|---|---|
| chats | 聊天 JSONL，包含 `chat_metadata.variables`（MVU/状态栏变量）、`chat_metadata.baibai_book`、柏宝绘写进楼层的配图记录 |
| characters | 角色卡 PNG，包含卡内嵌的正则、`tavern_helper` 脚本、`depth_prompt` 等作者数据 |
| worlds | 世界书 |
| characters | 角色卡 |
| settings | `settings.json`、预设、主题、快捷回复等，含柏宝砚/柏宝绘的配置 |
| extensions | 扩展配置与脚本 |
| baibaoku | 柏宝库 SQLite（柏宝书表格、向量、预设备份） |
| media | 背景、头像、缩略图，以及 `user/images` 下柏宝绘生成的图片 |
| backups | 酒馆自带聊天备份（默认关闭，通常几百 MB） |
| other | 其余用户数据 |

SQLite 不是直接拷文件：打包前用 `node:sqlite` 的 `serialize()` 生成一致副本，再写入归档，避免 WAL 正在写入时拿到半个数据库。归档里不会带 `-wal` / `-shm`。

### 柏宝系列覆盖情况

面板顶部会显示检测到的模块（未安装的会标“未装”）：

| 模块 | 存放位置 | 是否随快照备份 |
|---|---|---|
| 柏宝书 | 聊天 `chat_metadata`、`baibaoku/databases/*.sqlite` | 是 |
| 柏宝箱 | `settings.json`、`baibaoku` | 是 |
| 柏宝砚 | `settings.json`、`extensions/`；部分界面状态在浏览器 localStorage | 服务器端数据是，localStorage 否 |
| 柏宝绘 | 聊天楼层的配图、`user/images`、`settings.json` | 是 |
| 柏宝库 | `baibaoku/databases/*.sqlite` | 是（SQLite 热备份） |

柏宝阁是 Android 保活客户端，本身不产生服务器数据，无需备份。

## 性能

- 探测到 `nice`/`ionice` 时以最低 IO 优先级调用 `tar`（按 PATH 查找；Termux 等环境探测不到或启动失败时自动降级为普通优先级），gzip 用 `-1` 档。
- 所有账号的快照任务**全局串行**，不会出现多人同时打包抢磁盘。
- 自动快照带空闲检测：默认只有最近 45 秒没有聊天/数据库写入才打包；如果已经拖过一个完整间隔，会强制补一份，避免一直不存。
- 自动快照默认每 6 小时一次（v1.5.5 起，原 60 分钟），失败后退避重试（30→60→120 分钟封顶），不会反复打包；手机本地酒馆（Android/Termux）新装默认关闭自动快照，建议手动快照。
- 普通文件用硬链接进暂存目录，不额外复制数据；只有 SQLite 会生成一致副本。

## 安装

### 方式 A：服主一条命令（推荐，前后端一起装）

```bash
# 推荐：安装/更新一体脚本（自动找酒馆目录、装/更前后端、按需重启；Termux 与普通用户可直接跑）
curl -fsSL https://raw.githubusercontent.com/yishouyang/ST-Snapshot/main/install-server.sh | bash

# 或手动（路径与运行用户按自己环境改）：
git clone https://github.com/yishouyang/ST-Snapshot.git /opt/SillyTavern/plugins/st-snapshot
chown -R sillytavern:sillytavern /opt/SillyTavern/plugins/st-snapshot
systemctl restart sillytavern
```

以后更新再跑一遍同一条 curl 命令即可：无论当初是脚本装的、「安装扩展」装的还是手动复制的，脚本都会把前端和服务端一起更到位。

插件启动后会自动把前端面板部署到 `public/scripts/extensions/third-party/st-snapshot-ui/`，刷新酒馆即可在扩展设置里看到「酒馆快照」。之后升级插件（`git pull` + 重启）面板会自动同步，不用手动覆盖。

如果你用酒馆的「安装扩展」装过本仓库，面板目录是 git 管理的，插件不会去改它，更新请走酒馆的扩展更新。

一键脚本（自动找酒馆目录、克隆、部署面板、重启服务）：

```bash
curl -fsSL https://raw.githubusercontent.com/yishouyang/ST-Snapshot/main/install-server.sh | sudo bash
```

也可以先下载再执行，支持指定目录和跳过重启：`sudo bash install-server.sh /opt/SillyTavern --no-restart`。
>
> 仓库同时带 `manifest.json`，所以它也可以被酒馆的「安装扩展」直接克隆；但酒馆原生只支持一键安装**前端扩展**，服务端插件仍需上面这条 `git clone`（或运行 `install-server.sh`）。

### 方式 B：酒馆内一键装前端，再补服务端

1. 酒馆 → 扩展 → 安装扩展 → 填 `https://github.com/yishouyang/ST-Snapshot`（勾选 global）。
2. 面板会提示“服务端组件未安装”，按提示把仓库克隆到 `plugins/st-snapshot` 并重启。
3. 如果服务端已经按方式 A 装过，**不要再点安装扩展**，否则会出现两个同名面板。

### 方式 C：只手动复制

把仓库根目录复制到 `plugins/st-snapshot/`；面板文件在 `manifest.json` / `extension.js` / `style.css`。

## 面板

- 用酒馆原生 `inline-drawer` 结构，外观与其他扩展一致，展开状态记在浏览器本地。
- 顶部显示柏宝系列模块检测与数据量。
- 自动快照开关、间隔、空闲秒数、保留份数、容量上限。
- 分类勾选、立即快照、列表（恢复 / 下载 / 删除）。
- 徽章显示状态：已启用 / 正在备份 / 服务未就绪。
- 手机窄屏下按钮自动堆成整行，不会被挤成竖排。

## 恢复行为

1. 解包到 `.restore-tmp-<时间>`，确认归档可用。
2. 自动创建 `pre-restore` 快照。
3. 当前账号同名目录移到 `.restore-old-<时间>`。
4. 快照内容放回原位。
5. 中途任何一步失败会自动回滚，避免半恢复状态。

恢复只接受快照自己写出的顶层条目，会拒绝 `snapshots`、点开头目录和路径穿越的条目。

恢复 `baibaoku` / `settings.json` / `extensions` 后**必须重启酒馆**：运行中的进程还持有旧 SQLite 文件句柄，不重启会继续写旧文件。

## 更新通告

插件自带更新检查，不依赖第三方服务：

- 后端 `GET/POST /update` 对比当前版本与 GitHub 最新 Release，同时读取仓库根目录的 `notice.json`，取两者里更高的版本；结果缓存 6 小时（检查失败缓存 10 分钟），超时 8 秒自动放弃。
- 前端启动 4 秒后静默检查一次；发现新版本时在悬浮面板标题栏显示「新版本 vX」，魔法棒入口加红点，并在同一版本上只弹一次提示。
- 面板「更新通告」区显示版本对比、发布时间、更新内容和「打开发布页 / 重新检查」；抽屉入口也显示一行版本状态。

**发公告的两种方式**（二选一）：

1. 发 GitHub Release（推荐），`tag_name` 写 `v1.5.2` 这种格式，正文会自动作为更新内容。
2. 直接改仓库根目录的 `notice.json` 并推到 main，格式：

```json
{
  "version": "1.5.2",
  "title": "v1.5.2 更新通告",
  "publishedAt": "2026-11-29T14:10:00Z",
  "url": "https://github.com/yishouyang/ST-Snapshot/releases",
  "notes": "更新内容，支持多行"
}
```

版本号必须大于当前插件版本才会提示。只访问 `api.github.com` 与 `raw.githubusercontent.com`，不上传任何数据；不需要更新提示可在 `manifest` 里删掉对应面板区块，或直接忽略（每次会话最多一次提示）。

## API

`/api/plugins/st-snapshot/v1`

- `GET /status`
- `POST /config`
- `POST /create`
- `POST /list`
- `POST /restore` `{ id }`
- `POST /delete` `{ id }`
- `GET /download?id=`
- `GET /update` 或 `POST /update { force }`

POST 需要酒馆 CSRF 头，前端已通过 `getRequestHeaders()` 处理。

## 限制

- 快照与酒馆同盘，整机/磁盘损坏会一起丢；重要数据请定期下载到本地。
- 恢复是整目录替换，不合并新消息。
- 自动快照依赖文件 mtime 判断空闲；如果别的程序持续触碰 `chats/`，可能被判定为活跃。
- 柏宝砚放在浏览器 localStorage 里的界面状态不在服务端快照范围内。
- 柏宝书在“未安装柏宝库、降级到浏览器 IndexedDB”时，向量数据同样不在服务端快照范围内。
- 快照目录里残留的 `.snap-stage-*` / `.restore-tmp-*` / `.restore-old-*` 会在 1 小时后自动清理。

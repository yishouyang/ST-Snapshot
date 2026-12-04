// 酒馆快照 / SillyTavern Snapshot
// 服务端插件 + 前端面板（同一仓库双用途）。
// v1.2：柏宝系列识别（书/箱/砚/绘/库）、恢复回滚、临时目录自清理、原生面板外观。
// v1.4：聊天守护——未保存变更副本、滚动历史、手动聊天快照（参考箱装辣白菜）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(SERVER_DIR, 'data');
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');
const UI_TARGET = path.join(PUBLIC_DIR, 'scripts', 'extensions', 'third-party', 'st-snapshot-ui');

const PLUGIN_ID = 'st-snapshot';
const VERSION = '1.5.5';
const IMPORT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
const TICK_MS = 30_000;
const SNAP_PREFIX = 'snap-';
const MAX_KEEP_HARD = 1000;

// v1.5.4：nice/ionice 改为按 PATH 查找（Termux 的 bin 不在 /usr/bin），找不到静默降级
function findOnPath(bin) {
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
        try {
            if (fs.existsSync(path.join(dir, bin))) return true;
        } catch { /* ignore */ }
    }
    return false;
}
let hasNice = findOnPath('nice');
let hasIonice = findOnPath('ionice');
const IS_ANDROID = process.platform === 'android' || fs.existsSync('/data/data/com.termux');

// v1.5.4：自动快照失败退避（30 → 60 → 120 分钟封顶），防止失败后每 30 秒重打包
const AUTO_RETRY_BASE_MIN = 30;
const AUTO_RETRY_CAP_MIN = 120;
const autoFailure = new Map(); // userRoot -> { failCount, nextRetryAt, lastError }

// v1.5.4：/status 昂贵字段缓存（60 秒），写操作后主动失效
const STAT_TTL_MS = 60_000;
const statCache = new Map(); // userKey -> { at, value }
// v1.5.5：tick 每 30 秒不再重复读盘——快照列表以目录 mtime 失效，config 以文件 mtime 失效
const snapListCache = new Map(); // userKey -> { mtimeMs, list }
const cfgCache = new Map(); // userKey -> { mtimeMs, cfg }
// API 传入的 root 可能是相对路径（酒馆 user.directories.root），tick 用绝对路径；统一成绝对路径做键
function userKey(root) { return path.resolve(root); }

export const info = {
    id: PLUGIN_ID,
    name: '酒馆快照',
    description: '按用户独立的本地快照：定时打包 data/<用户>（含柏宝书/柏宝库 SQLite），可查看、下载、恢复，恢复不会影响其他账号。',
};

const CATEGORIES = {
    chats: '聊天记录（含 MVU/状态栏变量、柏宝书 baibai_book、柏宝绘配图）',
    worlds: '世界书',
    characters: '角色卡（含卡内嵌正则/脚本数据）',
    settings: '设置与预设（含柏宝砚/柏宝绘配置）',
    extensions: '扩展配置与脚本',
    baibaoku: '柏宝库数据库（柏宝书表格/向量/预设）',
    media: '背景、头像与生成图片',
    backups: '酒馆自带聊天备份',
    other: '其他数据',
};

const DEFAULT_CATEGORIES = {
    chats: true,
    worlds: true,
    characters: true,
    settings: true,
    extensions: true,
    baibaoku: true,
    media: true,
    backups: false,
    other: true,
};

const DEFAULT_CONFIG = {
    // 手机本地酒馆（Termux/Android）默认关自动快照；已有 config.json 的账号不受影响
    enabled: !IS_ANDROID,
    // v1.5.5：全平台默认 6 小时一次（原 60 分钟）；只影响从未保存过设置的账号
    intervalMinutes: 360,
    idleSeconds: 45,
    retention: 24,
    maxTotalMB: 2048,
    categories: { ...DEFAULT_CATEGORIES },
};

const CATEGORY_BY_NAME = new Map([
    ['chats', 'chats'],
    ['worlds', 'worlds'],
    ['characters', 'characters'],
    ['settings.json', 'settings'],
    ['OpenAI Settings', 'settings'],
    ['context', 'settings'],
    ['instruct', 'settings'],
    ['sysprompt', 'settings'],
    ['themes', 'settings'],
    ['QuickReplies', 'settings'],
    ['reasoning', 'settings'],
    ['NovelAI Settings', 'settings'],
    ['TextGen Settings', 'settings'],
    ['KoboldAI Settings', 'settings'],
    ['movingUI', 'settings'],
    ['extensions', 'extensions'],
    ['baibaoku', 'baibaoku'],
    ['backgrounds', 'media'],
    ['user', 'media'],
    ['User Avatars', 'media'],
    ['thumbnails', 'media'],
    ['backups', 'backups'],
]);

const inflight = new Map();
let queueTail = Promise.resolve();
let queueDepth = 0;
let timer = null;
let DatabaseSyncCtor = null;

function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function isDir(p) {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function classify(name) {
    return CATEGORY_BY_NAME.get(name) || 'other';
}

function snapRoot(userRoot) {
    return path.join(userRoot, 'snapshots');
}

function configPath(userRoot) {
    return path.join(snapRoot(userRoot), 'config.json');
}

function normalizeConfig(raw) {
    const cfg = clone(DEFAULT_CONFIG);
    if (!raw || typeof raw !== 'object') return cfg;

    if (typeof raw.enabled === 'boolean') cfg.enabled = raw.enabled;

    const interval = Number(raw.intervalMinutes);
    if (Number.isFinite(interval)) cfg.intervalMinutes = Math.min(1440, Math.max(5, Math.round(interval)));

    const idle = Number(raw.idleSeconds);
    if (Number.isFinite(idle)) cfg.idleSeconds = Math.min(600, Math.max(0, Math.round(idle)));

    const retention = Number(raw.retention);
    if (Number.isFinite(retention)) cfg.retention = Math.min(MAX_KEEP_HARD, Math.max(1, Math.round(retention)));

    const maxMB = Number(raw.maxTotalMB);
    if (Number.isFinite(maxMB)) cfg.maxTotalMB = Math.min(10240, Math.max(50, Math.round(maxMB)));

    if (raw.categories && typeof raw.categories === 'object') {
        for (const key of Object.keys(DEFAULT_CATEGORIES)) {
            if (typeof raw.categories[key] === 'boolean') cfg.categories[key] = raw.categories[key];
        }
    }
    return cfg;
}

async function loadConfig(userRoot) {
    const key = userKey(userRoot);
    let mtimeMs = 0;
    try {
        mtimeMs = (await fsp.stat(configPath(userRoot))).mtimeMs;
    } catch {
        cfgCache.delete(key);
        return normalizeConfig(null); // 无配置文件：走默认值（不缓存，保证默认值改动即时生效）
    }
    const hit = cfgCache.get(key);
    if (hit && hit.mtimeMs === mtimeMs) return clone(hit.cfg);
    try {
        const raw = JSON.parse(await fsp.readFile(configPath(userRoot), 'utf8'));
        const cfg = normalizeConfig(raw);
        cfgCache.set(key, { mtimeMs, cfg });
        return clone(cfg);
    } catch {
        return normalizeConfig(null);
    }
}

async function saveConfig(userRoot, cfg) {
    const normalized = normalizeConfig(cfg);
    await fsp.mkdir(snapRoot(userRoot), { recursive: true });
    const tmp = `${configPath(userRoot)}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(normalized, null, 2), 'utf8');
    await fsp.rename(tmp, configPath(userRoot));
    autoFailure.delete(userKey(userRoot)); // 改过配置视为人工干预，退避清零
    statCache.delete(userKey(userRoot));
    cfgCache.delete(userKey(userRoot));
    return normalized;
}

function tarCommand(args) {
    if (hasIonice && hasNice) return ['ionice', '-c', '3', 'nice', '-n', '10', 'tar', ...args];
    if (hasIonice) return ['ionice', '-c', '3', 'tar', ...args];
    if (hasNice) return ['nice', '-n', '10', 'tar', ...args];
    return ['tar', ...args];
}

function spawnTar(cmd) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
            if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        child.on('error', reject);
        child.on('close', (code) => {
            // GNU tar 退出码 1 = 读取期间文件发生变化，对在线快照属正常
            if (code === 0 || code === 1) resolve({ code, stderr });
            else reject(new Error(`tar exited with ${code}: ${stderr.slice(0, 800)}`));
        });
    });
}

async function runTar(args) {
    const usePrefix = hasIonice || hasNice;
    try {
        return await spawnTar(usePrefix ? tarCommand(args) : ['tar', ...args]);
    } catch (error) {
        // nice/ionice 找到但跑不起来（ENOENT / 126 不可执行 / 127 找不到）→ 降级为普通 tar 重试一次
        const spawnMissing = error?.code === 'ENOENT';
        const prefixBroken = usePrefix && /tar exited with (126|127)/.test(error?.message || '');
        if (!usePrefix || (!spawnMissing && !prefixBroken)) throw error;
        hasNice = false;
        hasIonice = false;
        console.warn('[Snapshot] nice/ionice 不可用，已降级为普通优先级 tar');
        return await spawnTar(['tar', ...args]);
    }
}

// 只列出压缩包条目，不落盘，用于导入前校验路径是否安全
function listTarEntries(file) {
    return new Promise((resolve, reject) => {
        const child = spawn('tar', ['-tzf', file], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => {
            stdout += chunk.toString();
            if (stdout.length > 8_000_000) child.kill('SIGKILL');
        });
        child.stderr.on('data', (chunk) => {
            stderr += chunk.toString();
            if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        child.on('error', reject);
        child.on('close', (code) => {
            if (code === 0) resolve(stdout.split('\n').map((line) => line.trim()).filter(Boolean));
            else reject(new Error(`不是有效的 tar.gz：${stderr.slice(0, 300) || `exit ${code}`}`));
        });
    });
}

function normalizeEntry(entry) {
    let name = entry.replace(/\\/g, '/');
    while (name.startsWith('./')) name = name.slice(2);
    return name.replace(/\/+$/, '');
}

// 导入的压缩包来自外部，必须和恢复流程一样严格：不许绝对路径、不许 ..、不许隐藏目录
function validateImportEntries(entries) {
    const tops = new Set();
    for (const raw of entries) {
        const name = normalizeEntry(raw);
        if (!name) continue;
        if (name.startsWith('/')) throw new Error(`压缩包包含绝对路径：${name}`);
        const parts = name.split('/');
        if (parts.some((part) => part === '..')) throw new Error(`压缩包包含路径穿越：${name}`);
        if (parts[0] === 'snapshots') throw new Error('压缩包包含 snapshots 目录，不能导入');
        if (parts[0].startsWith('.')) throw new Error(`压缩包包含隐藏目录：${name}`);
        tops.add(parts[0]);
    }
    if (!tops.size) throw new Error('压缩包是空的');
    return Array.from(tops);
}

function collectEntries(userRoot, cfg) {
    const entries = [];
    let names = [];
    try {
        names = fs.readdirSync(userRoot);
    } catch {
        return entries;
    }
    for (const name of names) {
        if (name === 'snapshots') continue;
        if (name === 'chat-guard') continue; // 守护副本高频变化，不进整包快照，避免每小时重复打包
        if (name.startsWith('.')) continue;
        const category = classify(name);
        if (!cfg.categories[category]) continue;
        entries.push(name);
    }
    return entries;
}

function randomSuffix() {
    return Math.random().toString(36).slice(2, 6);
}

function stamp(date = new Date()) {
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function safeSize(p) {
    try {
        return fs.statSync(p).size;
    } catch {
        return 0;
    }
}

// ---------- 快照暂存：硬链接普通文件 + SQLite 一致化 ----------

function linkTree(src, dst) {
    const st = fs.lstatSync(src);
    if (st.isDirectory()) {
        fs.mkdirSync(dst, { recursive: true });
        for (const name of fs.readdirSync(src)) {
            linkTree(path.join(src, name), path.join(dst, name));
        }
        return;
    }
    if (st.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
        return;
    }
    try {
        fs.linkSync(src, dst);
    } catch {
        fs.copyFileSync(src, dst);
    }
}

async function loadDatabaseCtor() {
    if (DatabaseSyncCtor !== null) return DatabaseSyncCtor;
    try {
        const mod = await import('node:sqlite');
        DatabaseSyncCtor = mod.DatabaseSync || false;
    } catch {
        DatabaseSyncCtor = false;
    }
    return DatabaseSyncCtor;
}

async function serializeDatabase(file, dst) {
    const Ctor = await loadDatabaseCtor();
    if (!Ctor) throw new Error('node:sqlite 不可用');
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        let db = null;
        try {
            db = new Ctor(file, { readOnly: true });
            if (typeof db.serialize === 'function') {
                const data = db.serialize();
                await fsp.writeFile(dst, Buffer.from(data));
                return true;
            }
            // 老版 node:sqlite 没有 serialize()：改用 VACUUM INTO 生成一致副本
            db.close();
            db = new Ctor(file);
            const esc = dst.replace(/'/g, "''");
            db.exec(`VACUUM INTO '${esc}'`);
            return true;
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
        } finally {
            try { db?.close(); } catch { /* ignore */ }
        }
    }
    throw lastError;
}

async function stageBaibaoku(src, dst) {
    const st = fs.lstatSync(src);
    if (st.isDirectory()) {
        await fsp.mkdir(dst, { recursive: true });
        for (const name of fs.readdirSync(src)) {
            await stageBaibaoku(path.join(src, name), path.join(dst, name));
        }
        return;
    }
    if (st.isSymbolicLink()) {
        fs.symlinkSync(fs.readlinkSync(src), dst);
        return;
    }
    if (/\.sqlite-wal$/.test(src) || /\.sqlite-shm$/.test(src)) {
        // SQLite 主文件已经序列化为一致副本，WAL/SHM 不再需要
        return;
    }
    if (/\.sqlite$/.test(src)) {
        try {
            await serializeDatabase(src, dst);
            return;
        } catch (error) {
            console.warn(`[Snapshot] SQLite 序列化失败，改为原样复制: ${src} (${error?.message || error})`);
            for (const suffix of ['', '-wal', '-shm']) {
                const part = `${src}${suffix}`;
                const target = `${dst}${suffix}`;
                if (fs.existsSync(part)) {
                    try { fs.linkSync(part, target); } catch { fs.copyFileSync(part, target); }
                }
            }
            return;
        }
    }
    try {
        fs.linkSync(src, dst);
    } catch {
        fs.copyFileSync(src, dst);
    }
}

async function buildStage(userRoot, entries, stageDir) {
    await fsp.mkdir(stageDir, { recursive: true });
    for (const name of entries) {
        const src = path.join(userRoot, name);
        const dst = path.join(stageDir, name);
        if (name === 'baibaoku') {
            await stageBaibaoku(src, dst);
        } else {
            linkTree(src, dst);
        }
    }
}

function listDatabases(stageDir) {
    const dir = path.join(stageDir, 'baibaoku', 'databases');
    let names = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    return names.filter((n) => n.endsWith('.sqlite')).map((n) => ({
        name: n,
        bytes: safeSize(path.join(dir, n)),
    }));
}

// ---------- 活跃度 ----------

function newestMtime(dir, depth = 2) {
    let newest = 0;
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return newest;
    }
    for (const entry of entries) {
        const p = path.join(dir, entry.name);
        try {
            const m = fs.statSync(p).mtimeMs;
            if (m > newest) newest = m;
            if (entry.isDirectory() && depth > 0) {
                const inner = newestMtime(p, depth - 1);
                if (inner > newest) newest = inner;
            }
        } catch { /* ignore */ }
    }
    return newest;
}

function lastActivityMs(userRoot) {
    let newest = 0;
    for (const rel of ['settings.json', 'chats', path.join('baibaoku', 'databases')]) {
        const p = path.join(userRoot, rel);
        try {
            const m = fs.statSync(p).mtimeMs;
            if (m > newest) newest = m;
            if (isDir(p)) {
                const inner = newestMtime(p, 2);
                if (inner > newest) newest = inner;
            }
        } catch { /* ignore */ }
    }
    return newest;
}

// ---------- 快照列表 ----------

async function listSnapshots(userRoot) {
    const dir = snapRoot(userRoot);
    const key = userKey(userRoot);
    // 目录 mtime 只在增删快照时变化；meta.json 一次写入后不再改，所以 mtime 一致即可复用列表。
    // 创建中的快照（目录已建、meta 未写）由 createSnapshot 成功后的显式失效兜底。
    let dirMtime = 0;
    try {
        dirMtime = (await fsp.stat(dir)).mtimeMs;
    } catch {
        snapListCache.delete(key);
        return [];
    }
    const hit = snapListCache.get(key);
    if (hit && hit.mtimeMs === dirMtime) return hit.list.slice();
    let names = [];
    try {
        names = await fsp.readdir(dir);
    } catch {
        snapListCache.delete(key);
        return [];
    }
    const out = [];
    for (const name of names) {
        if (!name.startsWith(SNAP_PREFIX) || name.startsWith('.')) continue;
        try {
            const meta = JSON.parse(await fsp.readFile(path.join(dir, name, 'meta.json'), 'utf8'));
            const archive = path.join(dir, name, 'data.tar.gz');
            out.push({
                id: name,
                createdAt: meta.createdAt,
                trigger: meta.trigger || 'auto',
                bytes: safeSize(archive),
                entries: meta.entries || 0,
                items: meta.items || [],
                databases: meta.databases || [],
                version: meta.version || '',
                durationMs: meta.durationMs || 0,
            });
        } catch {
            // 未完成或损坏的快照目录跳过
        }
    }
    out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    snapListCache.set(key, { mtimeMs: dirMtime, list: out });
    return out.slice();
}

async function latestSnapshotAt(userRoot) {
    const list = await listSnapshots(userRoot);
    return list[0]?.createdAt || null;
}

async function cleanupSnapshots(userRoot, cfg, protectId = null) {
    const dir = snapRoot(userRoot);
    const list = await listSnapshots(userRoot);
    const keep = Math.max(1, Math.min(MAX_KEEP_HARD, cfg.retention));
    const totalLimit = cfg.maxTotalMB * 1024 * 1024;

    let total = list.reduce((sum, item) => sum + item.bytes, 0);
    const deleted = [];

    for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item.id === protectId) continue;
        const overCount = i >= keep;
        const overSize = total > totalLimit && i > 0;
        if (!overCount && !overSize) continue;
        try {
            await fsp.rm(path.join(dir, item.id), { recursive: true, force: true });
            total -= item.bytes;
            deleted.push(item.id);
        } catch (error) {
            console.warn(`[Snapshot] 清理 ${item.id} 失败:`, error?.message || error);
        }
    }
    return deleted;
}

function enqueue(task) {
    queueDepth++;
    const run = queueTail.then(task, task);
    queueTail = run.catch(() => {}).finally(() => { queueDepth--; });
    return run;
}

async function createSnapshot(userRoot, handle, trigger = 'auto', protectId = null) {
    if (inflight.has(handle)) return inflight.get(handle);

    const task = enqueue(async () => {
        const cfg = await loadConfig(userRoot);
        const entries = collectEntries(userRoot, cfg);
        if (entries.length === 0) {
            // 没有数据（新账号/分类全关）是「跳过」，不是故障，不进入失败退避
            const error = new Error('没有可备份的数据（请检查分类开关）');
            error.code = 'STS_EMPTY';
            throw error;
        }

        const dir = snapRoot(userRoot);
        await fsp.mkdir(dir, { recursive: true });

        const id = `${SNAP_PREFIX}${stamp()}-${randomSuffix()}`;
        const snapDir = path.join(dir, id);
        await fsp.mkdir(snapDir, { recursive: false });

        const stageDir = path.join(userRoot, `.snap-stage-${id}`);
        const tmp = path.join(snapDir, 'data.tar.gz.tmp');
        const archive = path.join(snapDir, 'data.tar.gz');
        const started = Date.now();

        try {
            await buildStage(userRoot, entries, stageDir);
            const databases = listDatabases(stageDir);
            await runTar(['-cf', tmp, '-I', 'gzip -1', '-C', stageDir, ...entries]);
            await fsp.rename(tmp, archive);
            await fsp.rm(stageDir, { recursive: true, force: true });

            const meta = {
                id,
                handle,
                createdAt: new Date().toISOString(),
                trigger,
                bytes: safeSize(archive),
                entries: entries.length,
                items: entries.slice(0, 50),
                databases,
                version: VERSION,
                durationMs: Date.now() - started,
            };
            await fsp.writeFile(path.join(snapDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

            await cleanupSnapshots(userRoot, cfg, protectId);
            autoFailure.delete(userKey(userRoot));
            statCache.delete(userKey(userRoot));
            snapListCache.delete(userKey(userRoot)); // meta 写完时目录 mtime 已不再变化，显式失效兜底
            console.log(`[Snapshot] ${handle} ${id} ${(meta.bytes / 1048576).toFixed(1)}MB ${databases.length}db (${trigger})`);
            return { ...meta, id };
        } catch (error) {
            await fsp.rm(snapDir, { recursive: true, force: true }).catch(() => {});
            throw error;
        } finally {
            await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
    }).finally(() => {
        inflight.delete(handle);
    });

    inflight.set(handle, task);
    return task;
}

async function restoreSnapshot(userRoot, handle, id) {
    if (!/^snap-\d{8}-\d{6}-[a-z0-9]{2,8}$/.test(id)) {
        throw new Error('快照 ID 不合法');
    }
    const snapDir = path.join(snapRoot(userRoot), id);
    const meta = JSON.parse(await fsp.readFile(path.join(snapDir, 'meta.json'), 'utf8'));
    if (meta.handle && meta.handle !== handle) {
        throw new Error('这份快照不属于当前账号');
    }
    const archive = path.join(snapDir, 'data.tar.gz');
    if (!fs.existsSync(archive)) throw new Error('快照文件缺失');

    const ts = stamp();
    const tmpDir = path.join(userRoot, `.restore-tmp-${ts}`);
    const oldDir = path.join(userRoot, `.restore-old-${ts}`);
    await fsp.mkdir(tmpDir, { recursive: true });

    // 先解包到临时目录，确认快照可用后再动线上数据
    await runTar(['-xzf', archive, '-C', tmpDir]);

    // 再给当前状态留一份“恢复前快照”，恢复错了还能退回来（保护正在恢复的这份不被清理）
    const safety = await createSnapshot(userRoot, handle, 'pre-restore', id).catch((error) => {
        console.warn('[Snapshot] 恢复前快照失败:', error?.message || error);
        return null;
    });

    // 只接受快照自己写出的顶层条目，拒绝 snapshots / 点开头目录 / 路径穿越
    const items = (await fsp.readdir(tmpDir)).filter((item) => {
        if (!item || item.startsWith('.') || item === 'snapshots') return false;
        if (item.includes('/') || item.includes('\\')) return false;
        const resolved = path.resolve(tmpDir, item);
        return resolved.startsWith(path.resolve(tmpDir) + path.sep);
    });
    if (!items.length) {
        await fsp.rm(tmpDir, { recursive: true, force: true });
        throw new Error('快照内容为空或不合法');
    }

    await fsp.mkdir(oldDir, { recursive: true });

    let restored = 0;
    const moved = [];
    try {
        for (const item of items) {
            const source = path.join(tmpDir, item);
            const target = path.join(userRoot, item);
            if (fs.existsSync(target)) {
                await fsp.rename(target, path.join(oldDir, item));
                moved.push(item);
            }
            await fsp.rename(source, target);
            restored++;
        }
    } catch (error) {
        // 中途失败：把已经挪走的旧数据放回去，避免半恢复状态
        console.warn('[Snapshot] 恢复中断，开始回滚:', error?.message || error);
        for (const item of moved) {
            try {
                const back = path.join(oldDir, item);
                const target = path.join(userRoot, item);
                if (fs.existsSync(back)) {
                    await fsp.rm(target, { recursive: true, force: true });
                    await fsp.rename(back, target);
                }
            } catch (rollbackError) {
                console.error(`[Snapshot] 回滚 ${item} 失败:`, rollbackError?.message || rollbackError);
            }
        }
        throw new Error(`恢复中断，已回滚：${error?.message || error}`);
    }

    await fsp.rm(tmpDir, { recursive: true, force: true });

    return {
        id,
        restored,
        items,
        safetySnapshot: safety?.id || null,
        oldDataDir: oldDir,
        restartRequired: items.includes('baibaoku') || items.includes('settings.json') || items.includes('extensions'),
    };
}

// 把外部 .tar.gz 收进来，变成当前账号的一份快照；路径校验在落盘前完成
async function importSnapshot(userRoot, handle, tmpFile, sourceName = '') {
    const entries = await listTarEntries(tmpFile);
    const items = validateImportEntries(entries);

    const dir = snapRoot(userRoot);
    await fsp.mkdir(dir, { recursive: true });

    const id = `${SNAP_PREFIX}${stamp()}-${randomSuffix()}`;
    const snapDir = path.join(dir, id);
    await fsp.mkdir(snapDir, { recursive: false });
    const archive = path.join(snapDir, 'data.tar.gz');

    try {
        await fsp.rename(tmpFile, archive);
        const meta = {
            id,
            handle,
            createdAt: new Date().toISOString(),
            trigger: 'import',
            bytes: safeSize(archive),
            entries: items.length,
            items: items.slice(0, 50),
            databases: [],
            version: VERSION,
            durationMs: 0,
            sourceName,
        };
        await fsp.writeFile(path.join(snapDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
        await cleanupSnapshots(userRoot, await loadConfig(userRoot), id);
        console.log(`[Snapshot] ${handle} 导入 ${id} ${(meta.bytes / 1048576).toFixed(1)}MB (${sourceName || '未知文件'})`);
        return meta;
    } catch (error) {
        await fsp.rm(snapDir, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

// ---------- API ----------

function handleUser(req) {
    const user = req.user;
    if (!user?.directories?.root) {
        const error = new Error('未登录或无法确定用户目录');
        error.status = 401;
        throw error;
    }
    return {
        root: user.directories.root,
        handle: user.profile?.handle || path.basename(user.directories.root),
    };
}

function ok(res, data) {
    res.json({ ok: true, data });
}

function wrap(fn) {
    return async (req, res) => {
        try {
            await fn(req, res);
        } catch (error) {
            const status = error?.status || 500;
            console.warn('[Snapshot] API 错误:', error?.message || error);
            res.status(status).json({ ok: false, error: error?.message || String(error) });
        }
    };
}

const BAIBAI_EXTENSIONS = [
    { key: 'book', label: '柏宝书', dirs: ['ST-BaiBai-Book', 'ST-BaiBai-Book-main'] },
    { key: 'tools', label: '柏宝箱', dirs: ['ST-BaiBai-Tools', 'ST-BaiBai-Tools-main'] },
    { key: 'inkwell', label: '柏宝砚', dirs: ['ST-BaiBai-Inkwell', 'ST-BaiBai-Inkwell-main'] },
    { key: 'image', label: '柏宝绘', dirs: ['ST-BaiBai-Image', 'ST-BaiBai-Image-main'] },
];

const THIRD_PARTY_DIR = path.join(PUBLIC_DIR, 'scripts', 'extensions', 'third-party');

// 识别已安装的柏宝系列，告诉面板“这次备份到底覆盖了谁”
function detectModules(userRoot) {
    let installed = [];
    try {
        installed = fs.readdirSync(THIRD_PARTY_DIR);
    } catch { /* ignore */ }
    const modules = BAIBAI_EXTENSIONS.map((mod) => {
        const found = mod.dirs.find((d) => installed.includes(d));
        let dataBytes = 0;
        if (found && mod.key === 'inkwell') {
            dataBytes = dirSize(path.join(userRoot, 'extensions'));
        }
        return { key: mod.key, label: mod.label, installed: !!found, dataBytes };
    });

    const baibaokuInstalled = isDir(path.join(SERVER_DIR, 'plugins', 'baibaoku'));
    const dbs = databaseInfo(userRoot);
    modules.push({
        key: 'baibaoku',
        label: '柏宝库',
        installed: baibaokuInstalled,
        dataBytes: dbs.bytes,
        databases: dbs.count,
    });

    const inkwell = modules.find((m) => m.key === 'inkwell');
    if (inkwell?.installed) inkwell.note = '部分界面状态存在浏览器 localStorage，不随快照备份';

    return modules;
}

function dirSize(dir) {
    let total = 0;
    let entries = [];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const entry of entries) {
        const p = path.join(dir, entry.name);
        try {
            if (entry.isDirectory()) total += dirSize(p);
            else total += fs.statSync(p).size;
        } catch { /* ignore */ }
    }
    return total;
}

// 清理历史遗留的暂存/恢复临时目录（点开头目录不会被打包，但会占磁盘）
async function cleanupTempDirs(userRoot) {
    const removed = [];
    let names = [];
    try {
        names = await fsp.readdir(userRoot);
    } catch {
        return removed;
    }
    const now = Date.now();
    for (const name of names) {
        if (!/^\.(snap-stage|restore-tmp|restore-old)-/.test(name)) continue;
        const p = path.join(userRoot, name);
        try {
            const st = await fsp.stat(p);
            // 只清理超过 1 小时的残留，正在进行的恢复不受影响
            if (now - st.mtimeMs < 3600_000) continue;
            await fsp.rm(p, { recursive: true, force: true });
            removed.push(name);
        } catch (error) {
            console.warn(`[Snapshot] 清理临时目录失败 ${name}:`, error?.message || error);
        }
    }
    if (removed.length) console.log(`[Snapshot] 已清理残留临时目录 ${removed.length} 个`);
    return removed;
}

function databaseInfo(userRoot) {
    const dir = path.join(userRoot, 'baibaoku', 'databases');
    let names = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return { count: 0, bytes: 0, names: [] };
    }
    const databases = names.filter((n) => n.endsWith('.sqlite')).map((n) => ({
        name: n,
        bytes: safeSize(path.join(dir, n)),
    }));
    return {
        count: databases.length,
        bytes: databases.reduce((sum, x) => sum + x.bytes, 0),
        names: databases.map((x) => x.name),
    };
}

// ---------- 聊天守护（v1.4） ----------
// 目录：data/<账号>/chat-guard/<chatKey 的 sha1>/
//   meta.json      聊天标识
//   pending.json   最新守护副本
//   history/*.json 滚动历史（保留 GUARD_HISTORY_KEEP 份）
//   snapshots/*.json 手动聊天快照（永不自动清理）

const GUARD_HISTORY_KEEP = 10;
const GUARD_CHAT_KEEP = 300;
const GUARD_PAYLOAD_LIMIT = 32 * 1024 * 1024;

function guardRoot(userRoot) {
    return path.join(userRoot, 'chat-guard');
}

function guardKeyHash(chatKey) {
    const key = String(chatKey || '');
    if (!key || key.length > 500) throw new Error('聊天标识不合法');
    return crypto.createHash('sha1').update(key).digest('hex').slice(0, 20);
}

function guardChatDir(userRoot, chatKey) {
    return path.join(guardRoot(userRoot), guardKeyHash(chatKey));
}

function guardIdValid(kind, id) {
    if (kind === 'history') return /^h-\d{8}-\d{6}-[a-z0-9]{2,8}$/.test(id);
    if (kind === 'snapshot') return /^s-\d{8}-\d{6}-[a-z0-9]{2,8}$/.test(id);
    return false;
}

async function guardWriteJson(file, data) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${randomSuffix()}`;
    await fsp.writeFile(tmp, JSON.stringify(data), 'utf8');
    await fsp.rename(tmp, file);
}

async function guardReadJson(file) {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
}

function guardPayload(req) {
    const { chatKey, label, chat, metadata } = req.body || {};
    if (!Array.isArray(chat) || !chat.length) throw new Error('聊天内容为空');
    const raw = JSON.stringify(chat);
    if (raw.length > GUARD_PAYLOAD_LIMIT) {
        const error = new Error('聊天超过 32MB 守护上限');
        error.status = 413;
        throw error;
    }
    return {
        chatKey: String(chatKey),
        label: String(label || '').slice(0, 200),
        chat,
        metadata: metadata && typeof metadata === 'object' ? metadata : {},
    };
}

function listSqliteNames(dir) {
    const out = [];
    let names = [];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return out;
    }
    for (const name of names) {
        const p = path.join(dir, name);
        try {
            if (fs.statSync(p).isDirectory()) out.push(...listSqliteNames(p));
            else if (name.endsWith('.sqlite')) out.push(name);
        } catch { /* ignore */ }
    }
    return out;
}

async function guardListDir(dir, prefix) {
    let names = [];
    try {
        names = await fsp.readdir(dir);
    } catch {
        return [];
    }
    const out = [];
    for (const name of names) {
        if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
        try {
            const data = await guardReadJson(path.join(dir, name));
            out.push({
                id: name.replace(/\.json$/, ''),
                name: data.name || '',
                capturedAt: data.capturedAt || null,
                floors: Array.isArray(data.chat) ? data.chat.length : 0,
                bytes: safeSize(path.join(dir, name)),
                baibaoku: data.baibaoku || null,
            });
        } catch { /* 坏文件跳过 */ }
    }
    out.sort((a, b) => String(b.capturedAt).localeCompare(String(a.capturedAt)));
    return out;
}

async function guardTrimHistory(dir) {
    const list = await guardListDir(dir, 'h-');
    for (const item of list.slice(GUARD_HISTORY_KEEP)) {
        await fsp.rm(path.join(dir, `${item.id}.json`), { force: true }).catch(() => {});
    }
}

// 聊天目录太多时淘汰最旧的（有手动快照的目录永不淘汰）
async function guardTrimChats(userRoot) {
    const base = guardRoot(userRoot);
    let names = [];
    try {
        names = await fsp.readdir(base);
    } catch {
        return;
    }
    if (names.length <= GUARD_CHAT_KEEP) return;
    const entries = [];
    for (const name of names) {
        const dir = path.join(base, name);
        try {
            const meta = await guardReadJson(path.join(dir, 'meta.json'));
            const snaps = await fsp.readdir(path.join(dir, 'snapshots')).catch(() => []);
            if (snaps.some((n) => n.endsWith('.json'))) continue;
            entries.push({ dir, updatedAt: meta.updatedAt || '' });
        } catch { /* ignore */ }
    }
    entries.sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
    for (const item of entries.slice(0, Math.max(0, names.length - GUARD_CHAT_KEEP))) {
        await fsp.rm(item.dir, { recursive: true, force: true }).catch(() => {});
    }
}

async function guardSave(userRoot, payload) {
    const dir = guardChatDir(userRoot, payload.chatKey);
    // v1.5.5：哈希覆盖 chat + metadata（原先只算 chat，元数据单独变化会被误判「没变」而跳过）
    const hash = crypto.createHash('sha1')
        .update(JSON.stringify(payload.chat))
        .update('\u0000')
        .update(JSON.stringify(payload.metadata ?? {}))
        .digest('hex');
    let prev = null;
    try {
        prev = await guardReadJson(path.join(dir, 'pending.json'));
    } catch { /* 首次 */ }
    const now = new Date().toISOString();
    await guardWriteJson(path.join(dir, 'meta.json'), {
        chatKey: payload.chatKey, label: payload.label, updatedAt: now,
    });
    if (prev?.hash === hash) return { changed: false, capturedAt: prev.capturedAt };
    const record = { ...payload, hash, capturedAt: now, floors: payload.chat.length };
    await guardWriteJson(path.join(dir, 'pending.json'), record);
    await guardWriteJson(path.join(dir, 'history', `h-${stamp()}-${randomSuffix()}.json`), record);
    await guardTrimHistory(path.join(dir, 'history'));
    await guardTrimChats(userRoot);
    return { changed: true, capturedAt: now };
}

function registerGuardApi(router) {
    router.post('/v1/guard/save', wrap(async (req, res) => {
        const { root } = handleUser(req);
        ok(res, await guardSave(root, guardPayload(req)));
    }));

    router.post('/v1/guard/status', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const dir = guardChatDir(root, req.body?.chatKey);
        let pending = null;
        try {
            const p = await guardReadJson(path.join(dir, 'pending.json'));
            pending = { capturedAt: p.capturedAt, floors: p.chat?.length || 0 };
        } catch { /* 无副本 */ }
        ok(res, {
            pending,
            history: await guardListDir(path.join(dir, 'history'), 'h-'),
            snapshots: await guardListDir(path.join(dir, 'snapshots'), 's-'),
        });
    }));

    router.post('/v1/guard/get', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const { chatKey, kind, id } = req.body || {};
        const dir = guardChatDir(root, chatKey);
        let file;
        if (kind === 'pending') file = path.join(dir, 'pending.json');
        else if (guardIdValid(kind, String(id || ''))) file = path.join(dir, kind === 'history' ? 'history' : 'snapshots', `${id}.json`);
        else throw new Error('备份 ID 不合法');
        ok(res, { ...(await guardReadJson(file)), id: kind === 'pending' ? 'pending' : id, kind });
    }));

    router.post('/v1/guard/snapshot', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const payload = guardPayload(req);
        const name = String(req.body?.name || '未命名快照').slice(0, 80);
        const withBaibaoku = req.body?.withBaibaoku === true;
        const dir = guardChatDir(root, payload.chatKey);
        const id = `s-${stamp()}-${randomSuffix()}`;
        await guardWriteJson(path.join(dir, 'meta.json'), {
            chatKey: payload.chatKey, label: payload.label, updatedAt: new Date().toISOString(),
        });

        // 柏宝库：SQLite 热备份，和聊天快照放在一起，恢复剧情节点时记忆/表格一并回滚
        let baibaoku = null;
        const src = path.join(root, 'baibaoku');
        if (withBaibaoku && isDir(src)) {
            const dst = path.join(dir, 'snapshots', `${id}.baibaoku`);
            try {
                await stageBaibaoku(src, dst);
                baibaoku = { count: listSqliteNames(dst).length, bytes: dirSize(dst) };
            } catch (error) {
                await fsp.rm(dst, { recursive: true, force: true }).catch(() => {});
                console.warn('[Snapshot] 柏宝库快照失败:', error?.message || error);
            }
        }

        await guardWriteJson(path.join(dir, 'snapshots', `${id}.json`), {
            ...payload, name, capturedAt: new Date().toISOString(), baibaoku,
        });
        ok(res, { id, name, baibaoku });
    }));

    // 把某份剧情快照里的柏宝库数据库回滚回去（先整目录备份，供回退）
    router.post('/v1/guard/restore-baibaoku', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const { chatKey, id } = req.body || {};
        if (!guardIdValid('snapshot', String(id || ''))) throw new Error('快照 ID 不合法');
        const dir = guardChatDir(root, chatKey);
        const src = path.join(dir, 'snapshots', `${id}.baibaoku`);
        if (!isDir(src)) throw new Error('这份快照没有包含柏宝库');

        const target = path.join(root, 'baibaoku');
        const old = path.join(root, `.restore-old-${stamp()}-${randomSuffix()}`);
        if (isDir(target)) await fsp.rename(target, old);
        try {
            await fsp.cp(src, target, { recursive: true });
            const pending = path.join(root, '.restore-old-pending.json');
            await guardWriteJson(pending, { old, at: new Date().toISOString(), id });
        } catch (error) {
            await fsp.rm(target, { recursive: true, force: true }).catch(() => {});
            if (isDir(old)) await fsp.rename(old, target).catch(() => {});
            throw error;
        }
        ok(res, { restored: listSqliteNames(target).length, backup: old, restartRequired: true });
    }));

    router.post('/v1/guard/delete', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const { chatKey, kind, id } = req.body || {};
        if (!guardIdValid(kind, String(id || ''))) throw new Error('备份 ID 不合法');
        const dir = guardChatDir(root, chatKey);
        await fsp.rm(path.join(dir, kind === 'history' ? 'history' : 'snapshots', `${id}.json`), { force: true });
        if (kind === 'snapshot') {
            await fsp.rm(path.join(dir, 'snapshots', `${id}.baibaoku`), { recursive: true, force: true }).catch(() => {});
        }
        ok(res, { id });
    }));

    router.post('/v1/guard/catalog', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const base = guardRoot(root);
        let names = [];
        try {
            names = await fsp.readdir(base);
        } catch { /* 还没有守护数据 */ }
        const chats = [];
        for (const name of names) {
            try {
                const meta = await guardReadJson(path.join(base, name, 'meta.json'));
                const snaps = await guardListDir(path.join(base, name, 'snapshots'), 's-');
                chats.push({ chatKey: meta.chatKey, label: meta.label, updatedAt: meta.updatedAt, snapshots: snaps.length });
            } catch { /* ignore */ }
        }
        chats.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
        ok(res, { chats });
    }));
}

// ---------- 更新通告 ----------

const REPO_SLUG = 'yishouyang/ST-Snapshot';
const UPDATE_TTL_OK = 6 * 60 * 60 * 1000;   // 成功结果缓存 6 小时
const UPDATE_TTL_FAIL = 10 * 60 * 1000;     // 失败结果缓存 10 分钟
let updateCache = null;

function versionParts(v) {
    return String(v || '').replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
}

function compareVersion(a, b) {
    const pa = versionParts(a);
    const pb = versionParts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || 0;
        const y = pb[i] || 0;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

async function fetchJson(url, headers) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const res = await fetch(url, { headers, signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

async function fetchRelease() {
    const data = await fetchJson(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
        'User-Agent': `ST-Snapshot/${VERSION}`,
        Accept: 'application/vnd.github+json',
    });
    return {
        latest: String(data.tag_name || data.name || '').replace(/^v/i, ''),
        title: String(data.name || data.tag_name || '').slice(0, 120),
        url: String(data.html_url || `https://github.com/${REPO_SLUG}/releases`),
        publishedAt: data.published_at || null,
        notes: String(data.body || '').slice(0, 4000),
        source: 'release',
    };
}

async function fetchNotice() {
    const data = await fetchJson(`https://raw.githubusercontent.com/${REPO_SLUG}/main/notice.json`, {
        'User-Agent': `ST-Snapshot/${VERSION}`,
    });
    return {
        latest: String(data.version || '').replace(/^v/i, ''),
        title: String(data.title || '').slice(0, 120),
        url: String(data.url || `https://github.com/${REPO_SLUG}/releases`),
        publishedAt: data.publishedAt || null,
        notes: String(data.notes || '').slice(0, 4000),
        source: 'notice',
    };
}

async function fetchLatestRelease() {
    const [release, notice] = await Promise.allSettled([fetchRelease(), fetchNotice()]);
    const list = [release, notice].filter((x) => x.status === 'fulfilled' && x.value.latest);
    if (!list.length) {
        const err = release.status === 'rejected' ? release.reason : notice.reason;
        throw new Error(String(err?.message || err || '无可用更新源'));
    }
    return list.map((x) => x.value).sort((a, b) => compareVersion(b.latest, a.latest))[0];
}

function registerUpdateApi(router) {
    const handler = wrap(async (req, res) => {
        const force = Boolean(req.body?.force);
        const ttl = updateCache?.error ? UPDATE_TTL_FAIL : UPDATE_TTL_OK;
        const fresh = updateCache && (Date.now() - updateCache.at) < ttl;
        if (force || !fresh) {
            try {
                updateCache = { at: Date.now(), ...(await fetchLatestRelease()), error: null };
            } catch (error) {
                updateCache = { at: Date.now(), error: String(error?.message || error) };
            }
        }
        const latest = updateCache?.latest || null;
        ok(res, {
            current: VERSION,
            latest,
            hasUpdate: Boolean(latest) && compareVersion(latest, VERSION) > 0,
            title: updateCache?.title || null,
            url: updateCache?.url || `https://github.com/${REPO_SLUG}/releases`,
            publishedAt: updateCache?.publishedAt || null,
            notes: updateCache?.notes || '',
            checkedAt: new Date(updateCache?.at || Date.now()).toISOString(),
            error: updateCache?.error || null,
        });
    });
    router.get('/v1/update', handler);
    router.post('/v1/update', handler);
}

// /status 的昂贵字段（递归 stat / 目录遍历 / 磁盘查询 / 临时目录清理）按账号缓存 60 秒。
// 快照列表、busy、config 仍实时读取；创建/恢复/删除/导入/改配置后主动失效。
async function expensiveStatus(userRoot) {
    const hit = statCache.get(userKey(userRoot));
    if (hit && Date.now() - hit.at < STAT_TTL_MS) return hit.value;
    await cleanupTempDirs(userRoot).catch(() => {});
    let disk = null;
    try {
        const st = fs.statfsSync(userRoot);
        disk = { free: st.bavail * st.bsize, total: st.blocks * st.bsize };
    } catch { /* ignore */ }
    const value = {
        disk,
        active: lastActivityMs(userRoot),
        databaseInfo: databaseInfo(userRoot),
        modules: detectModules(userRoot),
    };
    statCache.set(userKey(userRoot), { at: Date.now(), value });
    return value;
}

function registerApi(router) {
    registerUpdateApi(router);
    router.get('/v1/status', wrap(async (req, res) => {
        const { root, handle } = handleUser(req);
        const cfg = await loadConfig(root);
        const list = await listSnapshots(root);
        const latestAt = list[0]?.createdAt || null;
        const now = Date.now();
        const failure = autoFailure.get(userKey(root)) || null;
        const retryAt = failure && failure.nextRetryAt > now ? failure.nextRetryAt : 0;
        const dueAt = cfg.enabled
            ? Math.max(now, (latestAt ? Date.parse(latestAt) : now) + cfg.intervalMinutes * 60000, retryAt)
            : null;
        const nextRunAt = dueAt ? new Date(dueAt).toISOString() : null;
        const heavy = await expensiveStatus(root);

        ok(res, {
            installed: true,
            version: VERSION,
            handle,
            android: IS_ANDROID,
            config: cfg,
            categories: CATEGORIES,
            defaults: DEFAULT_CONFIG,
            snapshots: list,
            totalBytes: list.reduce((sum, x) => sum + x.bytes, 0),
            latestAt,
            nextRunAt,
            autoRetry: failure ? {
                failCount: failure.failCount,
                nextRetryAt: new Date(failure.nextRetryAt).toISOString(),
                lastError: failure.lastError,
            } : null,
            disk: heavy.disk,
            busy: inflight.has(handle),
            queueDepth,
            lastActivityAt: heavy.active ? new Date(heavy.active).toISOString() : null,
            databaseInfo: heavy.databaseInfo,
            modules: heavy.modules,
        });
    }));

    router.post('/v1/config', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const cfg = await saveConfig(root, req.body || {});
        ok(res, { config: cfg });
    }));

    router.post('/v1/create', wrap(async (req, res) => {
        const { root, handle } = handleUser(req);
        const snap = await createSnapshot(root, handle, 'manual');
        ok(res, snap);
    }));

    router.post('/v1/list', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const list = await listSnapshots(root);
        ok(res, { snapshots: list });
    }));

    router.post('/v1/restore', wrap(async (req, res) => {
        const { root, handle } = handleUser(req);
        const id = String(req.body?.id || '');
        const result = await restoreSnapshot(root, handle, id);
        statCache.delete(userKey(root));
        ok(res, result);
    }));

    router.post('/v1/delete', wrap(async (req, res) => {
        const { root } = handleUser(req);
        const id = String(req.body?.id || '');
        if (!/^snap-\d{8}-\d{6}-[a-z0-9]{2,8}$/.test(id)) throw new Error('快照 ID 不合法');
        await fsp.rm(path.join(snapRoot(root), id), { recursive: true, force: true });
        statCache.delete(userKey(root));
        ok(res, { id });
    }));

    router.get('/v1/download', wrap(async (req, res) => {
        const { root, handle } = handleUser(req);
        const id = String(req.query?.id || '');
        if (!/^snap-\d{8}-\d{6}-[a-z0-9]{2,8}$/.test(id)) throw new Error('快照 ID 不合法');
        const snapDir = path.join(snapRoot(root), id);
        const meta = JSON.parse(await fsp.readFile(path.join(snapDir, 'meta.json'), 'utf8'));
        if (meta.handle && meta.handle !== handle) throw new Error('这份快照不属于当前账号');
        const archive = path.join(snapDir, 'data.tar.gz');
        if (!fs.existsSync(archive)) throw new Error('快照文件缺失');
        res.setHeader('Content-Type', 'application/gzip');
        res.setHeader('Content-Disposition', `attachment; filename="${id}.tar.gz"`);
        fs.createReadStream(archive).pipe(res);
    }));

    // 导入：接收原始二进制流（前端用 application/octet-stream），流式落盘，避免占内存
    router.post('/v1/import', wrap(async (req, res) => {
        const { root, handle } = handleUser(req);
        const declared = Number(req.headers['content-length'] || 0);
        if (declared > IMPORT_LIMIT_BYTES) {
            const error = new Error('文件超过 2GB 上限');
            error.status = 413;
            throw error;
        }

        // 预留解包所需空间：压缩包 + 解压后的数据
        try {
            const st = fs.statfsSync(root);
            const free = st.bavail * st.bsize;
            if (declared && free < declared * 3 + 200 * 1024 * 1024) {
                const error = new Error(`磁盘剩余空间不足（剩 ${(free / 1048576).toFixed(0)}MB）`);
                error.status = 507;
                throw error;
            }
        } catch (error) {
            if (error.status) throw error;
        }

        const tmp = path.join(root, `.import-tmp-${stamp()}-${randomSuffix()}.tar.gz`);
        let received = 0;
        try {
            await new Promise((resolve, reject) => {
                const ws = fs.createWriteStream(tmp);
                let failed = false;
                const fail = (error) => {
                    if (failed) return;
                    failed = true;
                    ws.destroy();
                    req.destroy();
                    reject(error);
                };
                req.on('data', (chunk) => {
                    received += chunk.length;
                    if (received > IMPORT_LIMIT_BYTES) {
                        const error = new Error('文件超过 2GB 上限');
                        error.status = 413;
                        fail(error);
                    }
                });
                req.on('error', fail);
                ws.on('error', fail);
                ws.on('finish', resolve);
                req.pipe(ws);
            });
            if (!received) throw new Error('没有收到文件');

            let sourceName = '';
            try {
                sourceName = decodeURIComponent(String(req.headers['x-snapshot-name'] || ''));
            } catch {
                sourceName = String(req.headers['x-snapshot-name'] || '');
            }
            sourceName = sourceName.slice(0, 120);

            const meta = await importSnapshot(root, handle, tmp, sourceName);
            statCache.delete(userKey(root));
            snapListCache.delete(userKey(root));
            ok(res, meta);
        } finally {
            await fsp.rm(tmp, { force: true }).catch(() => {});
        }
    }));
}

// ---------- 自动部署前端面板 ----------

function findExistingUi() {
    const base = path.join(PUBLIC_DIR, 'scripts', 'extensions', 'third-party');
    let dirs = [];
    try {
        dirs = fs.readdirSync(base);
    } catch {
        return null;
    }
    for (const dir of dirs) {
        const manifestPath = path.join(base, dir, 'manifest.json');
        try {
            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            if (manifest.display_name === '酒馆快照' || dir === 'st-snapshot-ui') return path.join(base, dir);
        } catch { /* ignore */ }
    }
    return null;
}

async function sameFile(a, b) {
    try {
        const [x, y] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
        return x.equals(y);
    } catch {
        return false;
    }
}

async function deployUiIfNeeded() {
    const sources = [
        [path.join(__dirname, 'manifest.json'), path.join(UI_TARGET, 'manifest.json')],
        [path.join(__dirname, 'extension.js'), path.join(UI_TARGET, 'extension.js')],
        [path.join(__dirname, 'guard.js'), path.join(UI_TARGET, 'guard.js')],
        [path.join(__dirname, 'style.css'), path.join(UI_TARGET, 'style.css')],
    ];
    if (!fs.existsSync(sources[1][0])) return;

    // 已经有面板：如果是用户用“安装扩展”装的仓库目录，交给 git 管理，不动；
    // 如果是自己部署的 st-snapshot-ui，则按内容同步，保证升级后面板跟着更新。
    const existing = findExistingUi();
    if (existing && path.basename(existing) !== path.basename(UI_TARGET)) return;

    try {
        await fsp.mkdir(UI_TARGET, { recursive: true });
        let changed = 0;
        for (const [src, dst] of sources) {
            if (await sameFile(src, dst)) continue;
            await fsp.copyFile(src, dst);
            changed++;
        }
        if (changed) console.log(`[Snapshot] 已同步前端面板（${changed} 个文件）`);
    } catch (error) {
        console.warn('[Snapshot] 部署前端面板失败:', error?.message || error);
    }
}

// ---------- 定时器 ----------

async function tick() {
    let names = [];
    try {
        names = await fsp.readdir(DATA_DIR);
    } catch {
        return;
    }
    for (const name of names) {
        if (name.startsWith('_') || name.startsWith('.')) continue;
        const root = path.join(DATA_DIR, name);
        if (!isDir(root)) continue;
        const hasSettings = fs.existsSync(path.join(root, 'settings.json'));
        const hasChats = isDir(path.join(root, 'chats'));
        if (!hasSettings && !hasChats) continue;
        if (inflight.has(name)) continue;

        const cfg = await loadConfig(root);
        if (!cfg.enabled) continue;

        // 失败退避中：到点前不再尝试，避免「失败 → 删目录 → 30 秒后重来」死循环
        const failure = autoFailure.get(userKey(root));
        if (failure && Date.now() < failure.nextRetryAt) continue;

        const latestAt = await latestSnapshotAt(root);
        const intervalMs = cfg.intervalMinutes * 60000;
        const age = latestAt ? Date.now() - Date.parse(latestAt) : Infinity;
        if (age < intervalMs) continue;

        // 有活跃写入时推迟；但如果已经拖过一个完整周期，则强制存一份
        const idleMs = cfg.idleSeconds * 1000;
        if (idleMs > 0) {
            const active = lastActivityMs(root);
            if (active && Date.now() - active < idleMs && age < intervalMs * 2) {
                continue;
            }
        }

        try {
            await createSnapshot(root, name, 'auto');
        } catch (error) {
            if (error?.code === 'STS_EMPTY') continue; // 没数据可备：跳过，不算失败
            const failCount = (autoFailure.get(userKey(root))?.failCount || 0) + 1;
            const delayMin = Math.min(AUTO_RETRY_CAP_MIN, AUTO_RETRY_BASE_MIN * 2 ** (failCount - 1));
            autoFailure.set(userKey(root), {
                failCount,
                nextRetryAt: Date.now() + delayMin * 60000,
                lastError: String(error?.message || error).slice(0, 200),
            });
            console.warn(`[Snapshot] ${name} 自动快照失败（第 ${failCount} 次，${delayMin} 分钟后重试）:`, error?.message || error);
        }
    }
}

export async function init(router) {
    registerApi(router);
    registerGuardApi(router);
    await deployUiIfNeeded();
    if (!timer) {
        timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
        timer.unref?.();
        setTimeout(() => { tick().catch(() => {}); }, 5000).unref?.();
    }
    console.log('[Snapshot] 酒馆快照插件已加载，数据目录:', DATA_DIR);
}

export async function exit() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

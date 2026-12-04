import { getRequestHeaders } from '../../../../script.js';
import { initGuard } from './guard.js?v=1.5.4';

const API = '/api/plugins/st-snapshot/v1';
const PANEL_ID = 'stsnap-panel';
const OPEN_KEY = 'stsnap:open';
const REPO_URL = 'https://github.com/yishouyang/ST-Snapshot';
const INSTALL_CMD = `git clone ${REPO_URL}.git /opt/SillyTavern/plugins/st-snapshot && systemctl restart sillytavern`;
let state = null;
let timerId = null;
let visibleCount = 5;
const PAGE_STEP = 10;
const DEFAULT_VISIBLE = 5;
const IMPORT_LIMIT = 2 * 1024 * 1024 * 1024;

const $ = (sel) => document.querySelector(sel);

function toast(text, kind = 'info') {
    if (window.toastr && typeof window.toastr[kind] === 'function') {
        window.toastr[kind](text);
        return;
    }
    console.log(`[Snapshot] ${text}`);
}

function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
    return `${(n / 1073741824).toFixed(2)} GB`;
}

function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (v) => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function request(path, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
        res = await fetch(`${API}${path}`, {
            ...options,
            signal: controller.signal,
            headers: { ...getRequestHeaders(), ...(options.headers || {}) },
        });
    } catch (error) {
        throw new Error(error?.name === 'AbortError' ? '请求超时' : (error?.message || '网络错误'));
    } finally {
        clearTimeout(timer);
    }
    let payload = null;
    try {
        payload = await res.json();
    } catch {
        throw new Error(`HTTP ${res.status}`);
    }
    if (!payload?.ok) throw new Error(payload?.error || `HTTP ${res.status}`);
    return payload.data;
}

function getStatus() {
    return request('/status');
}

function post(path, body = {}) {
    return request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
}

const TIPS_ITEMS = [
    ['立即快照', '马上把当前账号的数据打包一份，不影响正在使用。'],
    ['自动快照', '到了间隔、并且最近没有写入时才打包；超过保留份数或容量上限会自动删最旧的。'],
    ['恢复', '整包换回当前账号，其他账号不受影响。恢复前会自动再存一份「恢复前」快照，选错了还能退回去。'],
    ['下载', '把这份快照导出成 tar.gz，可以存到自己电脑做冷备份，或搬到另一台酒馆。'],
    ['导入', '把导出的 tar.gz 传回来，成为当前账号的一份快照，再点「恢复」就能用。换服务器时先导入再恢复。'],
    ['备份范围', '分类开关决定哪些目录进快照，没勾的不备份。'],
    ['备份不到', '浏览器 localStorage（部分助手脚本、柏宝砚界面状态）和柏宝书降级模式的 IndexedDB 向量，这些只存在浏览器里。'],
];

function closeTips() {
    const layer = document.getElementById('stsnap-tips');
    if (layer) layer.hidden = true;
}

// 悬浮卡片挂在面板内部，不再使用全屏遮罩
function ensureTips(root) {
    let layer = document.getElementById('stsnap-tips');
    if (layer) return layer;
    layer = document.createElement('div');
    layer.id = 'stsnap-tips';
    layer.className = 'stsnap-tips';
    layer.hidden = true;
    layer.innerHTML = `
        <div class="stsnap-tips-card" role="dialog" aria-label="功能说明">
            <div class="stsnap-tips-head">
                <b>功能说明</b>
                <button class="stsnap-tips-close" id="stsnap-tips-close" type="button" aria-label="关闭">×</button>
            </div>
            <ul class="stsnap-tips-body">
                ${TIPS_ITEMS.map(([title, text]) => `<li><b>${title}</b>：${text}</li>`).join('')}
            </ul>
        </div>`;
    root.append(layer);
    layer.querySelector('#stsnap-tips-close').addEventListener('click', (event) => {
        event.stopPropagation();
        closeTips();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') closeTips();
    });
    // 点击卡片和问号按钮以外的区域，自动关闭
    document.addEventListener('click', (event) => {
        const current = document.getElementById('stsnap-tips');
        if (!current || current.hidden) return;
        if (current.contains(event.target) || event.target.closest('#stsnap-tips-btn')) return;
        current.hidden = true;
    });
    return layer;
}

// 即按即停：问号按钮点开，再点关闭
function toggleTips(root) {
    const layer = ensureTips(root);
    layer.hidden = !layer.hidden;
}

function uploadSnapshot(file, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${API}/import`);
        Object.entries(getRequestHeaders()).forEach(([key, value]) => xhr.setRequestHeader(key, value));
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.setRequestHeader('X-Snapshot-Name', encodeURIComponent(file.name));
        xhr.onload = () => {
            let payload = null;
            try { payload = JSON.parse(xhr.responseText); } catch { /* ignore */ }
            if (payload?.ok) resolve(payload.data);
            else reject(new Error(payload?.error || `HTTP ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error('上传失败，网络中断'));
        xhr.upload.onprogress = (event) => {
            if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
        };
        xhr.send(file);
    });
}

async function importFromFile(file) {
    if (!file) return;
    if (file.size > IMPORT_LIMIT) {
        toast('文件超过 2GB 上限', 'error');
        return;
    }
    if (!confirm(`导入 ${file.name}？\n\n会保存为当前账号的一份快照，之后在列表里点「恢复」使用。`)) return;

    const btn = $('#stsnap-import');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '上传中…';
    try {
        const meta = await uploadSnapshot(file, (pct) => { btn.textContent = `上传中 ${pct}%`; });
        toast(`已导入：${fmtBytes(meta.bytes)}`, 'success');
        visibleCount = DEFAULT_VISIBLE;
        await refresh();
        alert('导入完成。在列表里点「恢复」即可把这份数据换回来。');
    } catch (error) {
        toast(`导入失败：${error.message}`, 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = label;
        const input = $('#stsnap-file');
        if (input) input.value = '';
    }
}

// 用酒馆原生 inline-drawer 结构，外观与其他扩展一致
const TEMPLATE = `
<div class="inline-drawer-toggle inline-drawer-header">
    <b>酒馆快照</b>
    <span class="stsnap-badge" id="stsnap-badge">检查中…</span>
    <button class="stsnap-tips-btn" id="stsnap-tips-btn" type="button" title="功能说明">?</button>
    <div class="fa-solid fa-circle-chevron-down inline-drawer-icon down"></div>
</div>
<div class="inline-drawer-content">
    <div class="stsnap-desc">按账号独立备份 <code>data/&lt;账号&gt;/</code>，恢复只覆盖当前账号。</div>
    <div class="stsnap-modules" id="stsnap-modules"></div>

    <div class="stsnap-grid">
        <label class="stsnap-field">
            <span>自动快照</span>
            <input type="checkbox" id="stsnap-enabled">
        </label>
        <label class="stsnap-field">
            <span>间隔（分钟）</span>
            <input type="number" id="stsnap-interval" min="5" max="1440" step="5">
        </label>
        <label class="stsnap-field">
            <span>空闲多久才自动存（秒）</span>
            <input type="number" id="stsnap-idle" min="0" max="600" step="5">
        </label>
        <label class="stsnap-field">
            <span>保留份数</span>
            <input type="number" id="stsnap-retention" min="1" max="500">
        </label>
        <label class="stsnap-field">
            <span>容量上限（MB）</span>
            <input type="number" id="stsnap-maxmb" min="50" max="10240" step="50">
        </label>
    </div>

    <details class="stsnap-cats" id="stsnap-cats">
        <summary>备份范围</summary>
        <div class="stsnap-cat-list" id="stsnap-cat-list"></div>
    </details>

    <div class="stsnap-actions">
        <button class="menu_button" id="stsnap-save">保存设置</button>
        <button class="menu_button" id="stsnap-now">立即快照</button>
        <button class="menu_button" id="stsnap-import">导入快照</button>
        <button class="menu_button" id="stsnap-refresh">刷新列表</button>
    </div>
    <input type="file" id="stsnap-file" accept=".gz,.tgz,.tar.gz,application/gzip" hidden>

    <div class="stsnap-meta" id="stsnap-meta"></div>
    <div class="stsnap-hint stsnap-android" id="stsnap-android" style="display:none"></div>
    <div class="stsnap-hint" id="stsnap-hint" style="display:none"></div>

    <div class="stsnap-table-wrap">
        <table class="stsnap-table">
            <thead>
                <tr><th>时间</th><th>类型</th><th>体积</th><th>操作</th></tr>
            </thead>
            <tbody id="stsnap-rows">
                <tr><td colspan="4" class="stsnap-empty">暂无快照</td></tr>
            </tbody>
        </table>
    </div>
    <div class="stsnap-more-wrap">
        <button class="menu_button" id="stsnap-more" type="button" style="display:none"></button>
    </div>
    <div class="stsnap-note">恢复前会自动再存一份当前状态；恢复含柏宝库/设置/扩展的快照后需重启酒馆，只恢复聊天则刷新页面即可。<br>仓库：<a href="${REPO_URL}" target="_blank" rel="noopener">github.com/yishouyang/ST-Snapshot</a></div>
</div>
`;

function ensurePanel() {
    if (document.getElementById(PANEL_ID)) return document.getElementById(PANEL_ID);
    const container = document.getElementById('extensions_settings')
        || document.getElementById('extensions_settings2')
        || document.querySelector('#left-nav-panel .drawer-content');
    if (!container) return null;

    const wrap = document.createElement('div');
    wrap.className = 'extension_container';
    wrap.id = `${PANEL_ID}-wrap`;

    const drawer = document.createElement('div');
    drawer.className = 'inline-drawer m-t-1 wide100p';
    drawer.id = PANEL_ID;
    drawer.innerHTML = TEMPLATE;
    wrap.append(drawer);
    container.append(wrap);

    applyOpenState(drawer, localStorage.getItem(OPEN_KEY) !== '0');
    bindEvents(drawer);
    return drawer;
}

function applyOpenState(drawer, open) {
    const icon = drawer.querySelector('.inline-drawer-icon');
    const content = drawer.querySelector('.inline-drawer-content');
    if (!icon || !content) return;
    content.style.display = open ? 'block' : 'none';
    icon.classList.toggle('down', !open);
    icon.classList.toggle('up', open);
    icon.classList.toggle('fa-circle-chevron-down', !open);
    icon.classList.toggle('fa-circle-chevron-up', open);
}

function bindEvents(root) {
    root.querySelector('#stsnap-save').addEventListener('click', saveConfig);
    root.querySelector('#stsnap-now').addEventListener('click', createNow);
    root.querySelector('#stsnap-refresh').addEventListener('click', () => refresh(true));
    root.querySelector('#stsnap-rows').addEventListener('click', onRowClick);
    root.querySelector('#stsnap-import')?.addEventListener('click', () => root.querySelector('#stsnap-file')?.click());
    root.querySelector('#stsnap-file')?.addEventListener('change', (event) => {
        importFromFile(event.target.files?.[0]);
    });
    root.querySelector('#stsnap-more')?.addEventListener('click', onMoreClick);
    root.querySelector('#stsnap-tips-btn')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        toggleTips(root);
    });

    // 酒馆自己处理折叠动画，这里只记录展开状态
    root.querySelector('.inline-drawer-toggle')?.addEventListener('click', () => {
        setTimeout(() => {
            const icon = root.querySelector('.inline-drawer-icon');
            if (!icon) return;
            const open = icon.classList.contains('up');
            localStorage.setItem(OPEN_KEY, open ? '1' : '0');
            if (open) refresh().catch(() => {}); // 展开时立刻刷新，收起期间不轮询也不积压
        }, 120);
    });

    // 复制按钮只在“服务端未安装”提示里动态生成，用事件委托避免绑定到 null
    root.addEventListener('click', async (event) => {
        if (!event.target.closest('#stsnap-copy')) return;
        try {
            await navigator.clipboard.writeText(INSTALL_CMD);
            toast('安装命令已复制', 'success');
        } catch {
            toast('复制失败，请手动选中命令', 'error');
        }
    });
}

async function saveConfig() {
    try {
        const categories = {};
        document.querySelectorAll('#stsnap-cat-list input[type=checkbox]').forEach((el) => {
            categories[el.dataset.key] = el.checked;
        });
        const cfg = {
            enabled: $('#stsnap-enabled').checked,
            intervalMinutes: Number($('#stsnap-interval').value),
            idleSeconds: Number($('#stsnap-idle').value),
            retention: Number($('#stsnap-retention').value),
            maxTotalMB: Number($('#stsnap-maxmb').value),
            categories,
        };
        await post('/config', cfg);
        toast('设置已保存', 'success');
        await refresh();
    } catch (error) {
        toast(`保存失败：${error.message}`, 'error');
    }
}

async function createNow() {
    const btn = $('#stsnap-now');
    btn.disabled = true;
    btn.textContent = '备份中…';
    try {
        const snap = await post('/create');
        const db = snap.databases?.length ? `，含 ${snap.databases.length} 个数据库` : '';
        toast(`快照完成：${fmtBytes(snap.bytes)}${db}`, 'success');
        await refresh();
    } catch (error) {
        toast(`快照失败：${error.message}`, 'error');
    } finally {
        btn.disabled = false;
        btn.textContent = '立即快照';
    }
}

async function onRowClick(event) {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.action;

    if (action === 'download') {
        window.open(`${API}/download?id=${encodeURIComponent(id)}`, '_blank');
        return;
    }

    if (action === 'delete') {
        if (!confirm(`删除快照 ${id}？此操作不可撤销。`)) return;
        try {
            await post('/delete', { id });
            toast('已删除', 'success');
            await refresh();
        } catch (error) {
            toast(`删除失败：${error.message}`, 'error');
        }
        return;
    }

    if (action === 'restore') {
        const row = btn.closest('tr');
        const when = row?.dataset.time || id;
        if (!confirm(`把当前账号的数据回滚到 ${fmtTime(when)}？\n\n恢复前会自动再存一份当前状态，其他账号不受影响。`)) return;
        btn.disabled = true;
        btn.textContent = '恢复中…';
        try {
            const result = await post('/restore', { id });
            toast(`已恢复 ${result.restored} 项`, 'success');
            await refresh();
            const tail = result.restartRequired
                ? '恢复内容包含柏宝库/设置/扩展，请重启酒馆服务后再使用。'
                : '请刷新页面。';
            alert(`恢复完成。${tail}`);
        } catch (error) {
            toast(`恢复失败：${error.message}`, 'error');
        } finally {
            btn.disabled = false;
            btn.textContent = '恢复';
        }
    }
}

function fillForm() {
    const cfg = state.config;
    $('#stsnap-enabled').checked = !!cfg.enabled;
    $('#stsnap-interval').value = cfg.intervalMinutes;
    $('#stsnap-idle').value = cfg.idleSeconds;
    $('#stsnap-retention').value = cfg.retention;
    $('#stsnap-maxmb').value = cfg.maxTotalMB;

    const list = $('#stsnap-cat-list');
    if (!list.dataset.ready) {
        list.innerHTML = Object.entries(state.categories).map(([key, label]) => `
            <label class="stsnap-cat">
                <input type="checkbox" data-key="${key}">
                <span>${label}</span>
            </label>`).join('');
        list.dataset.ready = '1';
    }
    list.querySelectorAll('input[type=checkbox]').forEach((el) => {
        el.checked = !!cfg.categories?.[el.dataset.key];
    });
}

function fillModules() {
    const box = $('#stsnap-modules');
    if (!box) return;
    const mods = state.modules || [];
    if (!mods.length) {
        box.style.display = 'none';
        return;
    }
    box.innerHTML = mods.map((mod) => {
        const installed = mod.installed;
        const size = mod.dataBytes ? ` · ${fmtBytes(mod.dataBytes)}` : '';
        const dbs = mod.databases ? ` · ${mod.databases} 个库` : '';
        const title = mod.note || `${mod.label}${installed ? '：已被本次快照覆盖' : '：未安装'}`;
        return `<span class="stsnap-chip ${installed ? 'on' : 'off'}" title="${title}">${mod.label}${installed ? (dbs || size) : ' 未装'}</span>`;
    }).join('');
    box.style.display = '';
}

function fillMeta() {
    let next = state.config.enabled ? `下次约 ${fmtTime(state.nextRunAt)}` : '自动快照已关闭';
    if (state.autoRetry) {
        const reason = String(state.autoRetry.lastError || '').slice(0, 60);
        next = `⚠ 自动快照失败：${reason}（${fmtTime(state.autoRetry.nextRetryAt)} 重试）`;
    }
    const db = state.databaseInfo?.count
        ? `　|　柏宝库 ${state.databaseInfo.count} 个库 / ${fmtBytes(state.databaseInfo.bytes)}`
        : '';
    const idle = state.config.idleSeconds > 0 ? `　|　空闲 ${state.config.idleSeconds}s 后打包` : '';
    const disk = state.disk ? `　|　磁盘剩余 ${fmtBytes(state.disk.free)}` : '';
    $('#stsnap-meta').textContent =
        `账号 ${state.handle}　|　${state.snapshots.length} 份快照　|　共 ${fmtBytes(state.totalBytes)}${db}${idle}${disk}　|　${next}`;
    const badge = $('#stsnap-badge');
    badge.textContent = state.busy ? '正在备份…' : `已启用 v${state.version}`;
    badge.classList.toggle('stsnap-badge-busy', !!state.busy);

    const androidNote = $('#stsnap-android');
    if (androidNote) {
        androidNote.style.display = state.android ? 'block' : 'none';
        if (state.android) {
            androidNote.textContent = '检测到手机本地酒馆：新装默认关闭自动快照（间隔默认 6 小时），建议平时用「立即快照」手动备份；需要自动备份可在上方开启。';
        }
    }
}

function fillRows() {
    const tbody = $('#stsnap-rows');
    if (!state.snapshots.length) {
        tbody.innerHTML = '<tr><td colspan="4" class="stsnap-empty">暂无快照，点“立即快照”创建一个</td></tr>';
        updateMoreButton();
        return;
    }
    // 只渲染前 visibleCount 份，列表再长也不会把面板撑爆
    const shown = state.snapshots.slice(0, visibleCount);
    tbody.innerHTML = shown.map((snap) => {
        const trigger = snap.trigger === 'manual' ? '手动'
            : snap.trigger === 'pre-restore' ? '恢复前'
            : snap.trigger === 'import' ? '导入' : '自动';
        return `<tr data-time="${snap.createdAt}">
            <td>${fmtTime(snap.createdAt)}</td>
            <td>${trigger}</td>
            <td>${fmtBytes(snap.bytes)}</td>
            <td class="stsnap-ops">
                <button class="menu_button stsnap-op" data-action="restore" data-id="${snap.id}">恢复</button>
                <button class="menu_button stsnap-op" data-action="download" data-id="${snap.id}">下载</button>
                <button class="menu_button stsnap-op" data-action="delete" data-id="${snap.id}">删除</button>
            </td>
        </tr>`;
    }).join('');
    updateMoreButton();
}

function updateMoreButton() {
    const btn = $('#stsnap-more');
    if (!btn) return;
    const total = state?.snapshots?.length || 0;
    if (total <= DEFAULT_VISIBLE) {
        btn.style.display = 'none';
        return;
    }
    btn.style.display = '';
    if (visibleCount < total) {
        btn.textContent = `显示更多（剩余 ${total - visibleCount} 份）`;
        btn.dataset.mode = 'more';
    } else {
        btn.textContent = `收起列表（只显示前 ${DEFAULT_VISIBLE} 份）`;
        btn.dataset.mode = 'less';
    }
}

function onMoreClick() {
    if (!state?.snapshots?.length) return;
    const total = state.snapshots.length;
    if (visibleCount >= total) {
        visibleCount = DEFAULT_VISIBLE;
    } else {
        visibleCount = Math.min(total, visibleCount + PAGE_STEP);
    }
    fillRows();
}

async function refresh(showToast = false) {
    try {
        state = await getStatus();
    } catch (error) {
        const badge = $('#stsnap-badge');
        if (badge) {
            badge.textContent = '服务未就绪';
            badge.classList.add('stsnap-badge-error');
        }
        const hint = $('#stsnap-hint');
        if (hint) {
            hint.style.display = 'block';
            hint.innerHTML = `服务端组件未安装或未启用。在服务器执行下面这条命令后重启酒馆：<pre class="stsnap-cmd">${INSTALL_CMD}</pre><button class="menu_button" id="stsnap-copy">复制安装命令</button>`;
        }
        if (showToast) toast(`读取失败：${error.message}`, 'error');
        return;
    }
    const hint = $('#stsnap-hint');
    if (hint) hint.style.display = 'none';
    fillForm();
    fillModules();
    fillMeta();
    fillRows();
    if (showToast) toast('已刷新', 'success');
}

async function init() {
    const panel = ensurePanel();
    if (!panel) {
        setTimeout(init, 1000);
        return;
    }
    try {
        initGuard({ post, toast, panel });
    } catch (error) {
        console.warn('[Snapshot] 聊天守护初始化失败', error);
    }
    try {
        await refresh();
    } catch (error) {
        console.error('[Snapshot] 初始化失败', error);
        const badge = document.querySelector('#stsnap-badge');
        if (badge) badge.textContent = '加载失败';
    }
    if (timerId) clearInterval(timerId);
    timerId = setInterval(() => {
        if (!document.getElementById(PANEL_ID)) {
            clearInterval(timerId);
            timerId = null;
            return;
        }
        // 页面在后台或面板收起时不轮询，让手机浏览器能进空闲
        if (document.visibilityState === 'hidden') return;
        if (!panelOpen()) return;
        refresh().catch(() => {});
    }, 60000);
    bindVisibilityRefresh();
}

function panelOpen() {
    const icon = document.querySelector(`#${PANEL_ID} .inline-drawer-icon`);
    return !!icon && icon.classList.contains('up');
}

let visibilityBound = false;
function bindVisibilityRefresh() {
    if (visibilityBound) return;
    visibilityBound = true;
    // 回到前台且面板展开：立刻刷新一次，不用干等下一轮
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (panelOpen()) refresh().catch(() => {});
    });
}

jQuery(() => {
    setTimeout(init, 800);
});

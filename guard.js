// 聊天守护 / Chat Guard —— v1.4 新增
// 参考「箱装辣白菜」(github.com/Yuyayun/boxed-lllllabc) 的思路：
// 1) 监听聊天事件，把「界面上已有、但可能没写进聊天文件」的内容另存一份（浏览器 IndexedDB + 服务器守护目录）；
// 2) 用酒馆原生 /api/chats/get 读回聊天文件，与页面内容逐楼核对，显示保存状态；
// 3) 恢复走「合并」而不是整包替换：只补缺失楼层 / 只还原某一层，先预览差异再确认。
// 手动聊天快照存服务器 chat-guard/<hash>/snapshots/，不参与自动清理。

const GUARD_OPEN_KEY = 'stsnap:guard-open';
const GUARD_ENABLED_KEY = 'stsnap:guard-enabled';
const IDB_NAME = 'stsnap-guard';
const IDB_STORE = 'pending';
const CAPTURE_DEBOUNCE_MS = 800;
const VERIFY_DELAY_MS = 2500;
const MAX_CHAT_BYTES = 32 * 1024 * 1024;

let ctx = null;
let post = null;
let toast = null;
let root = null;
let enabled = localStorage.getItem(GUARD_ENABLED_KEY) !== '0';
let captureTimer = null;
let verifyTimer = null;
let currentKey = null;
let lastCapture = null;      // {chatKey, chat, metadata, capturedAt}
let lastVerify = null;       // 最近一次核对结果
let verifying = false;
let hooksReady = false;

// ---------- 工具 ----------

function mesText(m) {
    return String(m?.mes ?? m?.text ?? '');
}

function swipesOf(m) {
    return Array.isArray(m?.swipes) ? m.swipes.map((s) => String(s ?? '')) : [];
}

function floorFingerprint(m) {
    return JSON.stringify([mesText(m), swipesOf(m), Number(m?.swipe_id) || 0]);
}

function stripHeader(chat) {
    if (!Array.isArray(chat) || !chat.length) return [];
    const first = chat[0];
    if (first && typeof first === 'object' && !('mes' in first) && ('user_name' in first || 'chat_metadata' in first)) {
        return chat.slice(1);
    }
    return chat;
}

function cloneJson(obj) {
    return JSON.parse(JSON.stringify(obj));
}

function shortText(text, n = 42) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n)}…` : (s || '（空）');
}

function fmtClock(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const p = (v) => String(v).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 当前聊天身份 ----------

function identity() {
    if (!ctx) return null;
    const chatId = typeof ctx.getCurrentChatId === 'function' ? ctx.getCurrentChatId() : ctx.chatId;
    if (!chatId) return null;
    const file = String(chatId).replace(/\.jsonl$/i, '');
    if (ctx.groupId) {
        return {
            chatKey: `group::${file}`,
            label: `群聊 ${ctx.groups?.find((g) => g.id === ctx.groupId)?.name || ctx.groupId}`,
            endpoint: '/api/chats/group/get',
            body: { id: file },
            isGroup: true,
        };
    }
    const ch = Array.isArray(ctx.characters) ? ctx.characters[ctx.characterId] : null;
    const avatar = ch?.avatar;
    if (!avatar) return null;
    return {
        chatKey: `${avatar}::${file}`,
        label: `${ctx.name2 || ch?.name || avatar} / ${file}`,
        endpoint: '/api/chats/get',
        body: { avatar_url: avatar, file_name: file },
        isGroup: false,
    };
}

function chatHeader() {
    return {
        chat_metadata: cloneJson(ctx?.chatMetadata ?? {}),
        user_name: ctx?.name1 || 'unused',
        character_name: ctx?.name2 || 'unused',
    };
}

// ---------- IndexedDB（服务器不可达时的兜底副本） ----------

function idbOpen() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(IDB_STORE)) {
                req.result.createObjectStore(IDB_STORE, { keyPath: 'key' });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function idbPut(record) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(record);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
    });
}

async function idbGet(key) {
    const db = await idbOpen();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error); };
    });
}

// ---------- 捕获 ----------

function scheduleCapture() {
    if (!enabled) return;
    if (captureTimer) clearTimeout(captureTimer);
    captureTimer = setTimeout(() => { captureTimer = null; capture().catch(() => {}); }, CAPTURE_DEBOUNCE_MS);
}

async function capture() {
    const id = identity();
    if (!id || !Array.isArray(ctx?.chat) || !ctx.chat.length) return;
    const chat = cloneJson(ctx.chat);
    const metadata = cloneJson(ctx.chatMetadata ?? {});
    const record = { chatKey: id.chatKey, label: id.label, chat, metadata, capturedAt: new Date().toISOString() };
    const bytes = JSON.stringify(chat).length;
    if (bytes > MAX_CHAT_BYTES) return; // 超大聊天不守护，避免拖垮浏览器
    lastCapture = record;
    currentKey = id.chatKey;

    // 浏览器副本先写：就算服务器保存失败，这份也在
    try {
        await idbPut({ key: id.chatKey, ...record });
    } catch { /* IDB 不可用则只走服务器 */ }

    // 服务器守护副本（与酒馆聊天文件分开存，酒馆保存失败不影响这里）
    try {
        await post('/guard/save', { chatKey: id.chatKey, label: id.label, chat, metadata });
        setServerGuardOk(true);
    } catch {
        setServerGuardOk(false);
    }

    if (verifyTimer) clearTimeout(verifyTimer);
    verifyTimer = setTimeout(() => { verifyTimer = null; verify().catch(() => {}); }, VERIFY_DELAY_MS);
}

let serverGuardOk = true;
function setServerGuardOk(v) {
    serverGuardOk = v;
}

// ---------- 核对 ----------

async function readBackend(id) {
    const res = await fetch(id.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...window.SillyTavern?.getContext?.()?.getRequestHeaders?.() },
        body: JSON.stringify(id.body),
        cache: 'no-cache',
    });
    if (!res.ok) throw new Error(`读取聊天文件失败 HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('聊天文件格式不可用');
    return stripHeader(data);
}

function compareChats(browser, backend) {
    const diffs = [];
    const common = Math.min(browser.length, backend.length);
    for (let i = 0; i < common; i++) {
        if (floorFingerprint(browser[i]) !== floorFingerprint(backend[i])) {
            diffs.push(i);
        }
    }
    const missing = browser.length > backend.length ? browser.length - backend.length : 0;
    const ahead = backend.length > browser.length ? backend.length - browser.length : 0;
    let state = 'saved';
    if (missing || diffs.length) state = 'unsaved';
    else if (ahead) state = 'server-ahead';
    return { state, missing, ahead, diffs, browserLen: browser.length, backendLen: backend.length };
}

async function verify() {
    const id = identity();
    if (!id) { renderStatus(null); return null; }
    if (verifying) return lastVerify;
    verifying = true;
    try {
        const backend = await readBackend(id);
        const browser = Array.isArray(ctx.chat) ? ctx.chat : [];
        const result = { ...compareChats(browser, backend), chatKey: id.chatKey, checkedAt: new Date().toISOString(), backend };
        lastVerify = result;
        renderStatus(result);
        return result;
    } catch (error) {
        lastVerify = { state: 'error', error: error.message, chatKey: id.chatKey };
        renderStatus(lastVerify);
        return lastVerify;
    } finally {
        verifying = false;
    }
}

// ---------- 原生保存（与酒馆自己的保存走同一端点） ----------

async function nativeSave(id, chat, metadata) {
    const body = id.isGroup
        ? { id: id.body.id, chat: [chatHeader(), ...chat], force: false }
        : { ...id.body, ch_name: ctx?.name2 || '', chat: [{ ...chatHeader(), chat_metadata: cloneJson(metadata ?? ctx?.chatMetadata ?? {}) }, ...chat], force: false };
    const res = await fetch(id.endpoint.replace(/\/get$/, '/save'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...window.SillyTavern?.getContext?.()?.getRequestHeaders?.() },
        body: JSON.stringify(body),
    });
    if (!res.ok) {
        const detail = await res.json().catch(() => null);
        throw new Error(detail?.error === 'integrity'
            ? '酒馆拒绝保存：聊天身份校验不一致（文件已被其他会话改动），请先刷新页面'
            : `保存失败 HTTP ${res.status}`);
    }
}

// ---------- 差异预览弹窗（优先用酒馆原生弹窗，手机可点） ----------

let popupApi = null;
async function loadPopupApi() {
    if (popupApi !== null) return popupApi || null;
    try {
        const mod = await import('../../../../popup.js');
        popupApi = mod?.callGenericPopup && mod?.POPUP_TYPE ? { call: mod.callGenericPopup, type: mod.POPUP_TYPE } : false;
    } catch {
        popupApi = false;
    }
    return popupApi || null;
}

function buildDialogBody(title, html) {
    const wrap = document.createElement('div');
    wrap.className = 'stsnap-guard-popup';
    wrap.innerHTML = `<h3 class="stsnap-guard-popup-title">${escapeHtml(title)}</h3>${html}`;
    return wrap;
}

async function confirmBox({ title, html, okText, body }) {
    const node = body || buildDialogBody(title, html);
    const api = await loadPopupApi();
    if (api) {
        const result = await api.call(node, api.type.TEXT, '', {
            okButton: okText,
            cancelButton: '取消',
            wide: true,
            allowVerticalScrolling: true,
        });
        return { ok: result === 1, body: node };
    }
    return legacyConfirm(node, okText);
}

// 老版本酒馆没有 popup.js：退回自带浮层，但按钮横排、宽度不超过屏幕
function legacyConfirm(node, okText) {
    return new Promise((resolve) => {
        const overlay = document.createElement('div');
        overlay.className = 'stsnap-guard-overlay';
        const box = document.createElement('div');
        box.className = 'stsnap-guard-dialog';
        box.append(node);
        const foot = document.createElement('div');
        foot.className = 'stsnap-guard-dialog-foot';
        foot.innerHTML = '<button type="button" class="menu_button stsnap-guard-cancel">取消</button>';
        const ok = document.createElement('button');
        ok.type = 'button';
        ok.className = 'menu_button stsnap-guard-confirm';
        ok.textContent = okText;
        foot.append(ok);
        box.append(foot);
        overlay.append(box);
        document.body.append(overlay);
        const done = (value) => { overlay.remove(); resolve({ ok: value, body: node }); };
        ok.addEventListener('click', () => done(true));
        foot.querySelector('.stsnap-guard-cancel').addEventListener('click', () => done(false));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    });
}

function diffLineHtml(index, kind, browserMsg, backendMsg) {
    const b = browserMsg ? shortText(mesText(browserMsg)) : '（无此楼）';
    const s = backendMsg ? shortText(mesText(backendMsg)) : '（无此楼）';
    return `<div class="stsnap-guard-diff"><span class="stsnap-guard-diff-idx">#${index} ${escapeHtml(kind)}</span>
        <div>页面：${escapeHtml(b)}</div><div>文件：${escapeHtml(s)}</div></div>`;
}

async function afterRestore() {
    await verify();
    if (confirm('恢复完成。需要刷新页面才能加载恢复后的聊天，现在刷新？')) {
        location.reload();
    }
}

// ---------- 三个恢复动作 ----------

async function recoverMissing() {
    const id = identity();
    if (!id) return toast('当前没有打开的聊天', 'warning');
    const result = await verify();
    if (!result || result.state === 'error') return toast('无法核对聊天文件', 'error');
    if (!result.missing && !result.diffs.length) return toast('聊天文件与页面一致，没有需要补回的内容', 'info');

    // 恢复源优先用页面实时内容；页面已切走时用浏览器副本
    let source = ctx.chat;
    if (lastCapture && lastCapture.chatKey !== id.chatKey) {
        const local = await idbGet(id.chatKey).catch(() => null);
        if (!local) return toast('页面已切换聊天，且没有该聊天的本地副本', 'error');
        source = local.chat;
    }
    const backend = result.backend;
    const merged = [...cloneJson(backend), ...cloneJson(source.slice(backend.length))];
    const lines = [
        `<p>将把页面末尾 <b>${result.missing}</b> 个未保存楼层补进聊天文件（已有楼层不动）。</p>`,
        ...source.slice(backend.length, backend.length + 30).map((m, i) =>
            diffLineHtml(backend.length + i, '补回', m, null)),
        result.missing > 30 ? `<p>…共 ${result.missing} 层</p>` : '',
    ].join('');
    const picked = await confirmBox({
        title: '补回未保存楼层',
        html: lines,
        okText: `补回 ${result.missing} 层`,
    });
    if (!picked.ok) return;
    try {
        await nativeSave(id, merged, ctx.chatMetadata);
        toast('已补回，正在核对…', 'success');
        await afterRestore();
    } catch (error) {
        toast(`补回失败：${error.message}`, 'error');
    }
}

async function recoverEdited() {
    const id = identity();
    if (!id) return toast('当前没有打开的聊天', 'warning');
    const result = await verify();
    if (!result || result.state === 'error') return toast('无法核对聊天文件', 'error');
    if (!result.diffs.length) return toast('没有发现内容不一致的楼层', 'info');
    const lines = [
        '<p>下面楼层的页面内容与聊天文件不一致。勾选要还原的楼层（用页面版本覆盖文件版本）：</p>',
        ...result.diffs.slice(0, 50).map((i) => `
            <label class="stsnap-guard-diff-pick">
                <input type="checkbox" data-idx="${i}" checked>
                <span>#${i}</span>
                <span class="stsnap-guard-diff-texts">页面：${escapeHtml(shortText(mesText(ctx.chat[i])))}<br>文件：${escapeHtml(shortText(mesText(result.backend[i])))}</span>
            </label>`),
        result.diffs.length > 50 ? `<p>…共 ${result.diffs.length} 层，仅显示前 50</p>` : '',
    ].join('');
    const box = await confirmBox({
        title: '还原楼层内容',
        html: lines,
        okText: '还原所选楼层',
    });
    if (!box.ok) return;
    try {
        const picked = [...box.body.querySelectorAll('.stsnap-guard-diff-pick input:checked')].map((el) => Number(el.dataset.idx));
        if (!picked.length) throw new Error('没有勾选任何楼层');
        const merged = cloneJson(result.backend);
        for (const i of picked) merged[i] = cloneJson(ctx.chat[i]);
        await nativeSave(id, merged, ctx.chatMetadata);
        toast(`已还原 ${picked.length} 层`, 'success');
        await afterRestore();
    } catch (error) {
        toast(`还原失败：${error.message}`, 'error');
    }
}

async function restorePayload(payload, sourceLabel) {
    const id = identity();
    if (!id) return toast('请先打开要恢复到的聊天', 'warning');
    if (payload.chatKey && payload.chatKey !== id.chatKey) {
        return toast(`这份备份属于「${payload.label || payload.chatKey}」，请先打开对应聊天再恢复`, 'warning');
    }
    const chat = stripHeader(payload.chat);
    const current = Array.isArray(ctx.chat) ? ctx.chat : [];
    const cmp = compareChats(chat, current);
    const lines = [
        `<p>来源：${escapeHtml(sourceLabel)}　备份时间：${fmtClock(payload.capturedAt)}</p>`,
        `<p>备份 ${chat.length} 层 / 当前页面 ${current.length} 层；内容不同 ${cmp.diffs.length} 层。恢复会用备份<b>整体覆盖</b>当前聊天文件。</p>`,
        ...cmp.diffs.slice(0, 20).map((i) => diffLineHtml(i, '差异', chat[i], current[i])),
        cmp.diffs.length > 20 ? `<p>…共 ${cmp.diffs.length} 层差异</p>` : '',
        payload.baibaoku ? `<p>这份快照还带了柏宝库数据（${payload.baibaoku.count} 个库）。确认后会先问你要不要一起回滚。</p>` : '',
    ].join('');
    const box = await confirmBox({
        title: '恢复聊天备份',
        html: lines,
        okText: '覆盖恢复',
    });
    if (!box.ok) return;
    try {
        await nativeSave(id, cloneJson(chat), payload.metadata);
        toast('已恢复聊天内容', 'success');
        await afterRestore();
    } catch (error) {
        toast(`恢复失败：${error.message}`, 'error');
        return;
    }
    if (payload.baibaoku) {
        const again = await confirmBox({
            title: '连柏宝库一起回滚？',
            html: `<p>这份快照包含 ${payload.baibaoku.count} 个柏宝库数据库。回滚会把当前柏宝库整目录先备份、再替换成快照里的版本。</p>
                   <p><b>替换后必须重启酒馆</b>，否则旧的数据库文件句柄仍在写入，可能把旧数据写回去。</p>`,
            okText: '回滚柏宝库',
        });
        if (!again.ok) return;
        try {
            const data = await post('/guard/restore-baibaoku', { chatKey: id.chatKey, id: payload.id });
            toast(`柏宝库已回滚 ${data.restored} 个库，旧库备份在 ${data.backup}；请重启酒馆`, 'success');
        } catch (error) {
            toast(`柏宝库回滚失败：${error.message}`, 'error');
        }
    }
}

// ---------- 手动快照 / 历史 ----------

async function createChatSnapshot() {
    const id = identity();
    if (!id || !ctx.chat?.length) return toast('当前没有打开的聊天', 'warning');
    const name = prompt('给这份聊天快照起个名字（比如剧情节点）：', `${id.label} ${fmtClock(new Date().toISOString())}`);
    if (name === null) return;
    const withBbk = await confirmBox({
        title: '要不要连柏宝库一起存？',
        html: `<p>快照只存聊天楼层。如果你希望这个剧情节点的<b>表格、记忆、向量</b>也能一起回滚，就把柏宝库数据库一起打包。</p>
               <p>体积会大一些，但只在手动快照时发生，自动守护不受影响。</p>`,
        okText: '连柏宝库一起存',
    }).catch(() => ({ ok: false }));
    try {
        const data = await post('/guard/snapshot', {
            chatKey: id.chatKey,
            label: id.label,
            name: String(name).slice(0, 80) || '未命名快照',
            chat: cloneJson(ctx.chat),
            metadata: cloneJson(ctx.chatMetadata ?? {}),
            withBaibaoku: withBbk.ok === true,
        });
        toast(data.baibaoku?.count
            ? `快照已创建，含柏宝库 ${data.baibaoku.count} 个库（恢复时请重启酒馆）`
            : '聊天快照已创建（不会被自动清理）', 'success');
        await renderLists();
    } catch (error) {
        toast(`创建失败：${error.message}`, 'error');
    }
}

async function renderLists() {
    const id = identity();
    const box = root?.querySelector('#stsnap-guard-lists');
    if (!box) return;
    if (!id) { box.innerHTML = '<div class="stsnap-guard-empty">打开一个聊天后可查看它的守护历史与快照。</div>'; return; }
    let data;
    try {
        data = await post('/guard/status', { chatKey: id.chatKey });
    } catch {
        box.innerHTML = '<div class="stsnap-guard-empty">服务器守护目录不可用（服务端组件未安装或版本过旧）。</div>';
        return;
    }
    const rows = [];
    for (const s of data.snapshots || []) {
        const badge = s.baibaoku?.count ? ` <span class="stsnap-guard-badge">+柏宝库 ${s.baibaoku.count}</span>` : '';
        rows.push(`<tr><td>${escapeHtml(s.name)}${badge}</td><td>快照</td><td>${fmtClock(s.capturedAt)}</td>
            <td class="stsnap-ops">
                <button class="menu_button stsnap-op" data-gaction="restore" data-kind="snapshot" data-id="${s.id}">恢复</button>
                <button class="menu_button stsnap-op" data-gaction="delete" data-kind="snapshot" data-id="${s.id}">删除</button>
            </td></tr>`);
    }
    for (const h of (data.history || []).slice(0, 5)) {
        rows.push(`<tr><td>自动守护 ${h.floors} 层</td><td>历史</td><td>${fmtClock(h.capturedAt)}</td>
            <td class="stsnap-ops">
                <button class="menu_button stsnap-op" data-gaction="restore" data-kind="history" data-id="${h.id}">恢复</button>
            </td></tr>`);
    }
    box.innerHTML = rows.length
        ? `<table class="stsnap-table"><thead><tr><th>名称</th><th>类型</th><th>时间</th><th>操作</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
        : '<div class="stsnap-guard-empty">这个聊天还没有守护历史。发一条消息后会自动出现。</div>';
}

async function onListClick(event) {
    const btn = event.target.closest('button[data-gaction]');
    if (!btn) return;
    const id = identity();
    if (!id) return;
    const kind = btn.dataset.kind;
    const itemId = btn.dataset.id;
    if (btn.dataset.gaction === 'delete') {
        if (!confirm('删除这份聊天快照？不可撤销。')) return;
        try {
            await post('/guard/delete', { chatKey: id.chatKey, kind, id: itemId });
            toast('已删除', 'success');
            await renderLists();
        } catch (error) {
            toast(`删除失败：${error.message}`, 'error');
        }
        return;
    }
    try {
        const payload = await post('/guard/get', { chatKey: id.chatKey, kind, id: itemId });
        await restorePayload(payload, kind === 'snapshot' ? `快照「${payload.name}」` : '自动守护历史');
    } catch (error) {
        toast(`读取失败：${error.message}`, 'error');
    }
}

// ---------- 状态行与面板 ----------

function renderStatus(result) {
    const line = root?.querySelector('#stsnap-guard-status');
    if (!line) return;
    if (!result) {
        line.textContent = '打开一个聊天后开始守护。';
        line.className = 'stsnap-guard-status';
        return;
    }
    let text;
    let cls = '';
    switch (result.state) {
        case 'saved':
            text = `已保存 ✓　${result.browserLen} 层与聊天文件一致`;
            cls = 'ok';
            break;
        case 'unsaved': {
            const parts = [];
            if (result.missing) parts.push(`${result.missing} 层未写入文件`);
            if (result.diffs.length) parts.push(`${result.diffs.length} 层内容不一致`);
            text = `⚠ ${parts.join('，')}（页面 ${result.browserLen} / 文件 ${result.backendLen}）`;
            cls = 'warn';
            break;
        }
        case 'server-ahead':
            text = `文件比页面多 ${result.ahead} 层，建议刷新页面`;
            cls = 'warn';
            break;
        default:
            text = `核对失败：${result.error || '未知原因'}`;
            cls = 'err';
    }
    if (!serverGuardOk) text += '　|　服务器守护不可用，副本仅存浏览器';
    line.textContent = text;
    line.className = `stsnap-guard-status ${cls}`;
    const recoverBtn = root?.querySelector('#stsnap-guard-recover');
    if (recoverBtn) recoverBtn.style.display = result.state === 'unsaved' && result.missing ? '' : 'none';
    const editBtn = root?.querySelector('#stsnap-guard-edit');
    if (editBtn) editBtn.style.display = result.state === 'unsaved' && result.diffs?.length ? '' : 'none';
}

const GUARD_TEMPLATE = `
<details class="stsnap-cats stsnap-guard" id="stsnap-guard">
    <summary>聊天守护（防丢消息）</summary>
    <div class="stsnap-guard-inner">
        <label class="stsnap-field stsnap-guard-toggle">
            <span>启用守护</span>
            <input type="checkbox" id="stsnap-guard-enabled">
        </label>
        <div class="stsnap-guard-status" id="stsnap-guard-status">初始化…</div>
        <div class="stsnap-actions">
            <button class="menu_button" id="stsnap-guard-check">检查保存状态</button>
            <button class="menu_button" id="stsnap-guard-save">请求酒馆保存</button>
            <button class="menu_button" id="stsnap-guard-recover" style="display:none">补回未保存楼层</button>
            <button class="menu_button" id="stsnap-guard-edit" style="display:none">还原楼层内容</button>
            <button class="menu_button" id="stsnap-guard-snap">创建聊天快照</button>
        </div>
        <div class="stsnap-guard-note"><b>只管聊天</b>：守护只处理当前聊天的楼层（含候选回复），不动角色卡、世界书、设置和出图。<br>其它数据（角色卡/世界书/设置/扩展/柏宝库）在下方「整包快照」里按分类勾选备份。<br>恢复前一律先列差异；手动快照可勾选「连柏宝库一起存」，然后一起回滚（回滚柏宝库后需重启酒馆）。</div>
        <div id="stsnap-guard-lists"></div>
    </div>
</details>`;

function bindGuard() {
    const section = root.querySelector('#stsnap-guard');
    section.open = localStorage.getItem(GUARD_OPEN_KEY) === '1';
    section.addEventListener('toggle', () => {
        localStorage.setItem(GUARD_OPEN_KEY, section.open ? '1' : '0');
        if (section.open) renderLists().catch(() => {});
    });
    const toggle = root.querySelector('#stsnap-guard-enabled');
    toggle.checked = enabled;
    toggle.addEventListener('change', () => {
        enabled = toggle.checked;
        localStorage.setItem(GUARD_ENABLED_KEY, enabled ? '1' : '0');
        toast(enabled ? '聊天守护已启用' : '聊天守护已停用', 'info');
        if (enabled) scheduleCapture();
    });
    root.querySelector('#stsnap-guard-check').addEventListener('click', async () => {
        const r = await verify();
        if (r?.state === 'saved') toast('聊天文件与页面一致', 'success');
        else if (r?.state === 'unsaved') toast('发现未保存内容，可点「请求酒馆保存」或「补回」', 'warning');
    });
    root.querySelector('#stsnap-guard-save').addEventListener('click', async () => {
        const id = identity();
        if (!id) return toast('当前没有打开的聊天', 'warning');
        try {
            // 优先走酒馆自己的保存（会拿全局锁）；没有该 API 时用原生端点直存
            if (typeof ctx.saveChatConditional === 'function') {
                await ctx.saveChatConditional();
            } else {
                await nativeSave(id, cloneJson(ctx.chat), ctx.chatMetadata);
            }
            const r = await verify();
            if (r?.state === 'saved') toast('酒馆已保存，核对一致 ✓', 'success');
            else toast('保存请求已发出，但核对仍有差异，可点「补回未保存楼层」', 'warning');
        } catch (error) {
            toast(`保存失败：${error.message}`, 'error');
        }
    });
    root.querySelector('#stsnap-guard-recover').addEventListener('click', () => recoverMissing().catch((e) => toast(e.message, 'error')));
    root.querySelector('#stsnap-guard-edit').addEventListener('click', () => recoverEdited().catch((e) => toast(e.message, 'error')));
    root.querySelector('#stsnap-guard-snap').addEventListener('click', () => createChatSnapshot());
    root.querySelector('#stsnap-guard-lists').addEventListener('click', onListClick);
}

function hookEvents() {
    if (hooksReady) return;
    const st = window.SillyTavern?.getContext?.();
    if (!st?.eventSource || !st?.event_types) return;
    ctx = st;
    const types = st.event_types;
    const changeEvents = [
        types.MESSAGE_SENT, types.MESSAGE_RECEIVED, types.MESSAGE_EDITED,
        types.MESSAGE_DELETED, types.MESSAGE_UPDATED, types.MESSAGE_SWIPED,
        types.MESSAGE_SWIPE_DELETED, types.GENERATION_ENDED, types.GENERATION_STOPPED,
    ].filter(Boolean);
    for (const name of changeEvents) {
        st.eventSource.on(name, () => scheduleCapture());
    }
    const chatEvents = [types.CHAT_CHANGED, types.CHAT_LOADED].filter(Boolean);
    for (const name of chatEvents) {
        st.eventSource.on(name, () => {
            ctx = window.SillyTavern.getContext();
            lastVerify = null;
            setTimeout(() => {
                scheduleCapture();
                renderLists().catch(() => {});
            }, 600);
        });
    }
    hooksReady = true;
}

export function initGuard({ post: postFn, toast: toastFn, panel }) {
    post = postFn;
    toast = toastFn;
    root = panel;
    if (!root || root.querySelector('#stsnap-guard')) return;
    const anchor = root.querySelector('.stsnap-note');
    const holder = document.createElement('div');
    holder.innerHTML = GUARD_TEMPLATE;
    const section = holder.firstElementChild;
    if (anchor) anchor.before(section);
    else root.querySelector('.inline-drawer-content')?.append(section);
    bindGuard();

    const tryHook = () => {
        hookEvents();
        if (!hooksReady) setTimeout(tryHook, 1500);
        else {
            renderStatus(null);
            scheduleCapture();
        }
    };
    tryHook();
}
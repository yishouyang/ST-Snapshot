// 聊天守护 / Chat Guard —— v1.5
// 参考「箱装辣白菜」(github.com/Yuyayun/boxed-lllllabc) 的思路，并规避其已知问题：
// 1) 监听聊天事件，把「界面上已有、但可能没写进聊天文件」的内容另存（浏览器 IndexedDB + 服务器守护目录）；
// 2) 用酒馆原生 /api/chats/get 读回文件逐楼核对；核对带「保存确认中」宽限与生成期暂停，
//    不再把防抖保存的 transient 状态误报成丢失，也不再在删楼后盲目建议刷新（那会复活已删楼层）；
// 3) 恢复只在「公共前缀完全一致」时才允许尾部合并，杜绝删楼/改楼后合并产生重复楼层；
// 4) 恢复写回保留当前 integrity slug，避免被酒馆完整性校验拒绝后触发整页重载。
// UI：左下角魔法棒菜单入口 + 可拖拽悬浮面板（手机为底部抽屉），多主题，与柏宝系列联动。

const GUARD_ENABLED_KEY = 'stsnap:guard-enabled';
const GUARD_THEME_KEY = 'stsnap:guard-theme';
const GUARD_ACCENT_KEY = 'stsnap:guard-accent';
const GUARD_POS_KEY = 'stsnap:guard-pos';
const IDB_NAME = 'stsnap-guard';
const IDB_STORE = 'pending';
const CAPTURE_DEBOUNCE_MS = 800;
const VERIFY_GRACE_MS = 12000;   // 变更后最长等待酒馆落盘的时间
const VERIFY_POLL_MS = 2000;
const MAX_CHAT_BYTES = 32 * 1024 * 1024;
const PANEL_ID = 'stsnap-guard-float';

let ctx = null;
let post = null;
let toast = null;
let drawerRoot = null;
let closeRequested = false;
let openWatchdog = null;
let enabled = localStorage.getItem(GUARD_ENABLED_KEY) !== '0';
let captureTimer = null;
let currentKey = null;
let lastCapture = null;
let lastVerify = null;
let verifying = false;
let hooksReady = false;
let serverGuardOk = true;
let lastSavedFingerprint = null; // v1.5.5：上次成功保存的内容指纹，内容没变就不重复写 IDB / 发 POST
let generationActive = false;
let lastChangeAt = 0;
let lastDelete = null;          // {at, expectedLen, preFingerprint}
let verifyPollTimer = null;
let panelEl = null;
let logRing = [];

// ---------- 工具 ----------

function mesText(m) { return String(m?.mes ?? m?.text ?? ''); }
function swipesOf(m) { return Array.isArray(m?.swipes) ? m.swipes.map((s) => String(s ?? '')) : []; }
function floorFingerprint(m) { return JSON.stringify([mesText(m), swipesOf(m), Number(m?.swipe_id) || 0]); }
function cloneJson(obj) { return JSON.parse(JSON.stringify(obj)); }

function stripHeader(chat) {
    if (!Array.isArray(chat) || !chat.length) return [];
    const first = chat[0];
    if (first && typeof first === 'object' && !('mes' in first) && ('user_name' in first || 'chat_metadata' in first)) {
        return chat.slice(1);
    }
    return chat;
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

function log(msg, kind = 'info') {
    logRing.push({ at: new Date().toISOString(), msg, kind });
    if (logRing.length > 60) logRing.shift();
    const box = panelEl?.querySelector('#stsnap-g-log');
    if (box) renderLog(box);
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

function chatHeader(metadata) {
    return {
        chat_metadata: cloneJson(metadata ?? ctx?.chatMetadata ?? {}),
        user_name: ctx?.name1 || 'unused',
        character_name: ctx?.name2 || 'unused',
    };
}

// ---------- IndexedDB ----------

function idbOpen() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
            if (!req.result.objectStoreNames.contains(IDB_STORE)) req.result.createObjectStore(IDB_STORE, { keyPath: 'key' });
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
        req.onerror = () => { db.close(); reject(tx.error); };
    });
}

// ---------- 捕获 ----------

function scheduleCapture() {
    if (!enabled) return;
    lastChangeAt = Date.now();
    if (captureTimer) clearTimeout(captureTimer);
    captureTimer = setTimeout(() => { captureTimer = null; capture().catch(() => {}); }, CAPTURE_DEBOUNCE_MS);
}

// cyrb53：轻量 53 位字符串哈希，只用于「内容是否和上次一致」判断，配合长度一起比对
function hashString(str, seed = 0) {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

async function capture() {
    const id = identity();
    if (!id || !Array.isArray(ctx?.chat) || !ctx.chat.length) return;
    // v1.5.5：整份聊天只序列化一次（原先 cloneJson + 判大小共两次）
    const chatJson = JSON.stringify(ctx.chat);
    if (chatJson.length > MAX_CHAT_BYTES) return;
    const metaJson = JSON.stringify(ctx.chatMetadata ?? {});
    const fingerprint = `${id.chatKey}|${chatJson.length}:${hashString(chatJson)}|${metaJson.length}:${hashString(metaJson)}`;
    // 内容与上次成功保存完全一致：不重复写 IndexedDB、不重复 POST。
    // 上次失败过（serverGuardOk=false）则照发，重试语义不变；首次捕获已启动的核对轮询继续进行。
    if (serverGuardOk && fingerprint === lastSavedFingerprint) return;
    const chat = JSON.parse(chatJson);
    const metadata = JSON.parse(metaJson);
    const record = { chatKey: id.chatKey, label: id.label, chat, metadata, capturedAt: new Date().toISOString() };
    lastCapture = record;
    currentKey = id.chatKey;
    try { await idbPut({ key: id.chatKey, ...record }); } catch { /* 仅服务器 */ }
    try {
        await post('/guard/save', { chatKey: id.chatKey, label: id.label, chat, metadata });
        serverGuardOk = true;
        lastSavedFingerprint = fingerprint;
    } catch {
        serverGuardOk = false;
    }
    startVerifyPoll();
}

// ---------- 核对（带宽限 / 生成期暂停 / 删楼感知） ----------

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

// v1.5.4：核对合并为一趟。prefixOk 数学上恒等于 diffs.length === 0（同一区间同一指纹），
// 不再单独跑一遍 prefixMatches，500 楼聊天每次核对少算约 2000 次 JSON.stringify。
function compareChats(browser, backend) {
    const common = Math.min(browser.length, backend.length);
    const diffs = [];
    for (let i = 0; i < common; i++) {
        if (floorFingerprint(browser[i]) !== floorFingerprint(backend[i])) diffs.push(i);
    }
    const missing = browser.length > backend.length ? browser.length - backend.length : 0;
    const ahead = backend.length > browser.length ? backend.length - browser.length : 0;
    const prefixOk = diffs.length === 0;
    let state = 'saved';
    if (missing || diffs.length) state = 'unsaved';
    else if (ahead) state = 'server-ahead';
    return { state, missing, ahead, diffs, prefixOk, browserLen: browser.length, backendLen: backend.length };
}

function startVerifyPoll() {
    if (verifyPollTimer) clearTimeout(verifyPollTimer);
    const deadline = Date.now() + VERIFY_GRACE_MS;
    const tick = async () => {
        verifyPollTimer = null;
        if (generationActive) { renderStatus({ state: 'generating' }); verifyPollTimer = setTimeout(tick, VERIFY_POLL_MS); return; }
        const r = await verify();
        if (!r) return;
        const settled = r.state === 'saved' || r.state === 'error';
        const withinGrace = Date.now() < deadline;
        if (!settled && withinGrace) {
            // 仍在等酒馆防抖落盘：显示「保存确认中」，不报丢失
            renderStatus({ ...r, state: 'pending' });
            verifyPollTimer = setTimeout(tick, VERIFY_POLL_MS);
        } else if (!settled) {
            renderStatus(r);
        }
    };
    verifyPollTimer = setTimeout(tick, 1200);
}

async function verify() {
    const id = identity();
    if (!id) { renderStatus(null); return null; }
    if (verifying) return lastVerify;
    verifying = true;
    try {
        const backend = await readBackend(id);
        const browser = Array.isArray(ctx.chat) ? ctx.chat : [];
        let result = { ...compareChats(browser, backend), chatKey: id.chatKey, checkedAt: new Date().toISOString(), backend };
        // 删楼感知：刚删过楼且文件仍多出楼层 → 是「删除尚未落盘」，不是数据 ahead，别建议刷新
        if (result.state === 'server-ahead' && lastDelete && Date.now() - lastDelete.at < 60000
            && result.backendLen >= lastDelete.expectedLen) {
            result = { ...result, state: 'delete-pending', deletedFloors: result.ahead };
        }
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

// ---------- 原生保存（保留当前 integrity，避免被拒后整页重载） ----------

async function nativeSave(id, chat, metadata) {
    const currentIntegrity = ctx?.chatMetadata?.integrity;
    const meta = { ...(metadata ?? ctx?.chatMetadata ?? {}) };
    if (currentIntegrity) meta.integrity = currentIntegrity; // 关键：用当前会话的 slug
    const header = { ...chatHeader(), chat_metadata: cloneJson(meta) };
    const body = id.isGroup
        ? { id: id.body.id, chat: [header, ...chat], force: false }
        : { ...id.body, ch_name: ctx?.name2 || '', chat: [header, ...chat], force: false };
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

async function requestSave() {
    const id = identity();
    if (!id) return toast('当前没有打开的聊天', 'warning');
    try {
        if (typeof ctx.saveChatConditional === 'function') await ctx.saveChatConditional();
        else await nativeSave(id, cloneJson(ctx.chat), ctx.chatMetadata);
        log('已请求酒馆保存当前聊天');
        const r = await verify();
        if (r?.state === 'saved') toast('酒馆已保存，核对一致 ✓', 'success');
        else toast('保存请求已发出，核对仍有差异，可稍后再检查或补回', 'warning');
        startVerifyPoll();
    } catch (error) {
        toast(`保存失败：${error.message}`, 'error');
        log(`保存失败：${error.message}`, 'err');
    }
}

// ---------- 弹窗（原生优先，手机可点） ----------

let popupApi = null;
async function loadPopupApi() {
    if (popupApi !== null) return popupApi || null;
    try {
        const mod = await import('../../../popup.js');
        popupApi = mod?.callGenericPopup && mod?.POPUP_TYPE ? { call: mod.callGenericPopup, type: mod.POPUP_TYPE } : false;
    } catch { popupApi = false; }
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
        const result = await api.call(node, api.type.TEXT, '', { okButton: okText, cancelButton: '取消', wide: true, allowVerticalScrolling: true });
        return { ok: result === 1, body: node };
    }
    return legacyConfirm(node, okText);
}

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
        ok.type = 'button'; ok.className = 'menu_button stsnap-guard-confirm'; ok.textContent = okText;
        foot.append(ok); box.append(foot); overlay.append(box); document.body.append(overlay);
        const done = (v) => { overlay.remove(); resolve({ ok: v, body: node }); };
        ok.addEventListener('click', () => done(true));
        foot.querySelector('.stsnap-guard-cancel').addEventListener('click', () => done(false));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    });
}

function diffLineHtml(idx, label, m, other) {
    return `<div class="stsnap-guard-diff"><span class="stsnap-guard-diff-idx">#${idx} ${escapeHtml(label)}</span>
        <span class="stsnap-guard-diff-texts">${escapeHtml(shortText(mesText(m)))}${other ? `<br>对照：${escapeHtml(shortText(mesText(other)))}` : ''}</span></div>`;
}

// ---------- 恢复动作 ----------

async function afterRestore() {
    try {
        if (typeof ctx.reloadCurrentChat === 'function') await ctx.reloadCurrentChat();
    } catch { /* 重载失败不致命 */ }
    lastDelete = null;
    startVerifyPoll();
    renderLists().catch(() => {});
}

async function recoverMissing() {
    const id = identity();
    if (!id) return toast('当前没有打开的聊天', 'warning');
    const result = await verify();
    if (!result || result.state === 'error') return toast('无法核对聊天文件', 'error');
    if (!result.missing && !result.diffs.length) return toast('聊天文件与页面一致，没有需要补回的内容', 'info');

    // 安全闸：只有公共前缀完全一致，才允许「文件 + 页面尾部」合并；
    // 否则（中途删楼/改楼导致错位）合并会制造重复楼层，改为引导逐层还原。
    if (!result.prefixOk) {
        toast('楼层存在错位（可能删过/改过中间楼层），不能整体补回，请用「还原楼层内容」逐层处理', 'warning');
        log('补回被安全闸拦截：前缀不一致', 'warn');
        return recoverEdited();
    }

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
        ...source.slice(backend.length, backend.length + 30).map((m, i) => diffLineHtml(backend.length + i, '补回', m, null)),
        result.missing > 30 ? `<p>…共 ${result.missing} 层</p>` : '',
    ].join('');
    const picked = await confirmBox({ title: '补回未保存楼层', html: lines, okText: `补回 ${result.missing} 层` });
    if (!picked.ok) return;
    try {
        await nativeSave(id, merged, ctx.chatMetadata);
        log(`补回 ${result.missing} 层`);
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
    const box = await confirmBox({ title: '还原楼层内容', html: lines, okText: '还原所选楼层' });
    if (!box.ok) return;
    try {
        const picked = [...box.body.querySelectorAll('.stsnap-guard-diff-pick input:checked')].map((el) => Number(el.dataset.idx));
        if (!picked.length) throw new Error('没有勾选任何楼层');
        const merged = cloneJson(result.backend);
        for (const i of picked) merged[i] = cloneJson(ctx.chat[i]);
        await nativeSave(id, merged, ctx.chatMetadata);
        log(`还原 ${picked.length} 层`);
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
    const box = await confirmBox({ title: '恢复聊天备份', html: lines, okText: '覆盖恢复' });
    if (!box.ok) return;
    try {
        await nativeSave(id, cloneJson(chat), payload.metadata);
        log(`恢复备份：${sourceLabel}`);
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
            log(`柏宝库回滚 ${data.restored} 个库`);
            toast(`柏宝库已回滚 ${data.restored} 个库，旧库备份在 ${data.backup}；请重启酒馆`, 'success');
        } catch (error) {
            toast(`柏宝库回滚失败：${error.message}`, 'error');
        }
    }
}

// ---------- 手动快照 / 历史 / 目录 ----------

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
            chatKey: id.chatKey, label: id.label,
            name: String(name).slice(0, 80) || '未命名快照',
            chat: cloneJson(ctx.chat), metadata: cloneJson(ctx.chatMetadata ?? {}),
            withBaibaoku: withBbk.ok === true,
        });
        log(`创建快照「${name}」${data.baibaoku?.count ? '（含柏宝库）' : ''}`);
        toast(data.baibaoku?.count ? `快照已创建，含柏宝库 ${data.baibaoku.count} 个库（恢复时请重启酒馆）` : '聊天快照已创建（不会被自动清理）', 'success');
        await renderLists();
    } catch (error) {
        toast(`创建失败：${error.message}`, 'error');
    }
}

async function renderLists() {
    const id = identity();
    const box = panelEl?.querySelector('#stsnap-g-lists');
    if (!box) return;
    if (!id) { box.innerHTML = '<div class="stsnap-guard-empty">打开一个聊天后可查看它的守护历史与快照。</div>'; return; }
    let data;
    try { data = await post('/guard/status', { chatKey: id.chatKey }); }
    catch { box.innerHTML = '<div class="stsnap-guard-empty">服务器守护目录不可用（服务端组件未安装或版本过旧）。</div>'; return; }
    const rows = [];
    for (const s of data.snapshots || []) {
        const badge = s.baibaoku?.count ? ` <span class="stsnap-guard-badge">+柏宝库 ${s.baibaoku.count}</span>` : '';
        rows.push(`<tr><td>${escapeHtml(s.name)}${badge}</td><td>快照</td><td>${fmtClock(s.capturedAt)}</td>
            <td class="stsnap-ops">
                <button class="menu_button stsnap-op" data-gaction="restore" data-kind="snapshot" data-id="${s.id}">恢复</button>
                <button class="menu_button stsnap-op" data-gaction="delete" data-kind="snapshot" data-id="${s.id}">删除</button>
            </td></tr>`);
    }
    for (const h of (data.history || []).slice(0, 6)) {
        rows.push(`<tr><td>自动守护 ${h.floors} 层</td><td>历史</td><td>${fmtClock(h.capturedAt)}</td>
            <td class="stsnap-ops"><button class="menu_button stsnap-op" data-gaction="restore" data-kind="history" data-id="${h.id}">恢复</button></td></tr>`);
    }
    box.innerHTML = rows.length
        ? `<table class="stsnap-table"><thead><tr><th>名称</th><th>类型</th><th>时间</th><th>操作</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
        : '<div class="stsnap-guard-empty">这个聊天还没有守护历史。发一条消息后会自动出现。</div>';
}

async function renderCatalog() {
    const box = panelEl?.querySelector('#stsnap-g-catalog');
    if (!box) return;
    let data;
    try { data = await post('/guard/catalog', {}); }
    catch { box.innerHTML = '<div class="stsnap-guard-empty">目录不可用。</div>'; return; }
    const chats = data.chats || [];
    box.innerHTML = chats.length
        ? chats.map((c) => `<div class="stsnap-g-cat-row"><span class="stsnap-g-cat-label">${escapeHtml(c.label || c.chatKey)}</span>
            <span class="stsnap-guard-badge">${c.snapshots} 快照</span><span class="stsnap-g-cat-time">${fmtClock(c.updatedAt)}</span></div>`).join('')
        : '<div class="stsnap-guard-empty">还没有任何聊天的守护数据。</div>';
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
        try { await post('/guard/delete', { chatKey: id.chatKey, kind, id: itemId }); toast('已删除', 'success'); await renderLists(); }
        catch (error) { toast(`删除失败：${error.message}`, 'error'); }
        return;
    }
    try {
        const payload = await post('/guard/get', { chatKey: id.chatKey, kind, id: itemId });
        await restorePayload(payload, kind === 'snapshot' ? `快照「${payload.name}」` : '自动守护历史');
    } catch (error) { toast(`读取失败：${error.message}`, 'error'); }
}

// ---------- 更新通告 ----------

const UPDATE_DISMISS_KEY = 'stsnap:update-dismissed';
let updateInfo = null;

async function checkUpdate(force = false) {
    try {
        updateInfo = await post('/update', force ? { force: true } : {});
    } catch {
        updateInfo = { error: '检查更新失败' };
    }
    renderUpdate();
    if (updateInfo?.hasUpdate) {
        const seen = localStorage.getItem(UPDATE_DISMISS_KEY);
        if (seen !== updateInfo.latest) {
            toast(`发现新版本 v${updateInfo.latest}（当前 v${updateInfo.current}），点开聊天守护可查看更新通告`, 'info');
            localStorage.setItem(UPDATE_DISMISS_KEY, updateInfo.latest);
        }
    }
    return updateInfo;
}

function renderUpdate() {
    const badge = panelEl?.querySelector('#stsnap-g-update');
    const sec = panelEl?.querySelector('#stsnap-g-update-sec');
    const body = panelEl?.querySelector('#stsnap-g-update-body');
    const wandBadge = document.querySelector('#stsnap-guard-wand .stsnap-g-wand-dot');
    const info = updateInfo;
    if (!badge) return;
    const hasUpdate = Boolean(info?.hasUpdate);
    badge.hidden = !hasUpdate;
    if (wandBadge) wandBadge.style.display = hasUpdate ? 'inline-block' : 'none';
    if (hasUpdate) {
        badge.textContent = `新版本 v${info.latest}`;
        badge.title = info.title || '';
    }
    if (sec) sec.classList.toggle('stsnap-g-update-hi', hasUpdate);
    if (!body) return;
    if (!info) { body.innerHTML = '<div class="stsnap-guard-empty">正在检查…</div>'; return; }
    if (info.error) {
        body.innerHTML = `<div class="stsnap-guard-empty">检查失败：${escapeHtml(info.error)}</div>
            <button class="menu_button" id="stsnap-g-update-retry">重试</button>`;
        body.querySelector('#stsnap-g-update-retry')?.addEventListener('click', () => checkUpdate(true));
        return;
    }
    const head = hasUpdate
        ? `<p class="stsnap-g-upd-line"><b>有新版本：v${escapeHtml(info.latest)}</b>（当前 v${escapeHtml(info.current)}）</p>`
        : `<p class="stsnap-g-upd-line">已是最新：v${escapeHtml(info.current)}</p>`;
    const when = info.publishedAt ? `<p class="stsnap-g-upd-time">发布于 ${fmtClock(info.publishedAt)}　检查于 ${fmtClock(info.checkedAt)}</p>` : '';
    const notes = info.notes
        ? `<div class="stsnap-g-upd-sub">更新内容</div><pre class="stsnap-g-notes">${escapeHtml(info.notes)}</pre>`
        : '';
    body.innerHTML = `${head}${when}
        <div class="stsnap-g-bb-actions">
            <button class="menu_button" id="stsnap-g-update-open">打开发布页</button>
            <button class="menu_button" id="stsnap-g-update-check">重新检查</button>
        </div>${notes}`;
    body.querySelector('#stsnap-g-update-open')?.addEventListener('click', () => window.open(info.url, '_blank', 'noopener'));
    body.querySelector('#stsnap-g-update-check')?.addEventListener('click', () => checkUpdate(true));
}

// ---------- 状态行 ----------

function renderStatus(result) {
    const targets = [panelEl?.querySelector('#stsnap-g-status'), drawerRoot?.querySelector('#stsnap-guard-status')].filter(Boolean);
    if (!targets.length) return;
    let text, cls = '';
    if (!result) { text = '打开一个聊天后开始守护。'; }
    else switch (result.state) {
        case 'saved': text = `已保存 ✓　${result.browserLen} 层与聊天文件一致`; cls = 'ok'; break;
        case 'generating': text = '生成中…守护暂停核对，结束后自动检查'; cls = 'pending'; break;
        case 'pending': text = `保存确认中…（页面 ${result.browserLen} / 文件 ${result.backendLen}，等待酒馆落盘）`; cls = 'pending'; break;
        case 'delete-pending': text = `⚠ 删除尚未写入文件（文件仍多 ${result.deletedFloors} 层）。请点「请求酒馆保存」，不要刷新`; cls = 'warn'; break;
        case 'unsaved': {
            const parts = [];
            if (result.missing) parts.push(`${result.missing} 层未写入文件`);
            if (result.diffs.length) parts.push(`${result.diffs.length} 层内容不一致`);
            text = `⚠ ${parts.join('，')}（页面 ${result.browserLen} / 文件 ${result.backendLen}）`; cls = 'warn'; break;
        }
        case 'server-ahead': text = `文件比页面多 ${result.ahead} 层。若刚删过楼请点「请求酒馆保存」；否则可刷新`; cls = 'warn'; break;
        default: text = `核对失败：${result.error || '未知原因'}`; cls = 'err';
    }
    if (!serverGuardOk) text += '　|　服务器守护不可用，副本仅存浏览器';
    for (const line of targets) { line.textContent = text; line.className = `stsnap-guard-status ${cls}`; }
    const showRecover = result && (result.state === 'unsaved') && result.missing;
    const showEdit = result && (result.state === 'unsaved') && result.diffs?.length;
    for (const sel of ['#stsnap-g-recover', '#stsnap-guard-recover']) {
        const b = (panelEl || drawerRoot)?.querySelector(sel); if (b) b.style.display = showRecover ? '' : 'none';
    }
    for (const sel of ['#stsnap-g-edit', '#stsnap-guard-edit']) {
        const b = (panelEl || drawerRoot)?.querySelector(sel); if (b) b.style.display = showEdit ? '' : 'none';
    }
}

function renderLog(box) {
    box.innerHTML = logRing.slice(-12).reverse().map((l) =>
        `<div class="stsnap-g-log-row ${l.kind}"><span>${fmtClock(l.at)}</span> ${escapeHtml(l.msg)}</div>`).join('')
        || '<div class="stsnap-guard-empty">暂无运行记录。</div>';
}

// ---------- 柏宝联动（只读状态 + 跳转，不越权改柏宝绘内部 store） ----------

function renderBaibai() {
    const box = panelEl?.querySelector('#stsnap-g-baibai');
    if (!box) return;
    const es = ctx?.extensionSettings || {};
    const img = es.baibai_image || {};
    const book = es.baibai_book || {};
    const excl = es.baibai_exclude_settings || {};
    const autoTag = img.autoTag?.enabled ? '开' : '关（纯手动）';
    const autoImg = img.autoTag?.autoGenerate ? '开' : '关（纯手动）';
    const exclChars = (excl.excludedChars || []).length;
    box.innerHTML = `
        <div class="stsnap-g-bb-row"><span>柏宝绘 · 自动 tag</span><b>${autoTag}</b></div>
        <div class="stsnap-g-bb-row"><span>柏宝绘 · 自动出图</span><b>${autoImg}</b></div>
        <div class="stsnap-g-bb-row"><span>柏宝书</span><b>${book.enabled ? '启用' : '停用'}</b></div>
        <div class="stsnap-g-bb-row"><span>排除角色名单</span><b>${exclChars} 个</b></div>
        <div class="stsnap-g-bb-actions">
            <button class="menu_button" id="stsnap-g-open-bbi">打开柏宝绘设置</button>
            <button class="menu_button" id="stsnap-g-snap-bbk">快照当前聊天+柏宝库</button>
        </div>
        <p class="stsnap-guard-note">守护只保护聊天楼层；柏宝库的表格/记忆/向量通过「快照+柏宝库」一起备份与回滚。柏宝绘的自动开关请到它自己的设置里改，这里只读，避免两套状态打架。</p>`;
    box.querySelector('#stsnap-g-open-bbi')?.addEventListener('click', () => {
        const item = document.getElementById('bbi-menu-item');
        if (item) item.click();
        else toast('未找到柏宝绘入口，请先启用该扩展', 'warning');
    });
    box.querySelector('#stsnap-g-snap-bbk')?.addEventListener('click', () => createChatSnapshot());
}

// ---------- 主题 ----------

const THEMES = {
    auto: { name: '跟随酒馆', vars: {} },
    dark: { name: '暗夜', vars: { '--g-bg': '#15161c', '--g-fg': '#e6e6ea', '--g-border': '#33343d', '--g-card': '#1d1e26', '--g-muted': '#9a9aa5' } },
    light: { name: '白昼', vars: { '--g-bg': '#f6f7fb', '--g-fg': '#23252b', '--g-border': '#d8dae3', '--g-card': '#ffffff', '--g-muted': '#6b6e78' } },
    green: { name: '护眼', vars: { '--g-bg': '#10201a', '--g-fg': '#d7e8dc', '--g-border': '#2c4437', '--g-card': '#16291f', '--g-muted': '#8fae9b' } },
};

function applyTheme() {
    if (!panelEl) return;
    const key = localStorage.getItem(GUARD_THEME_KEY) || 'auto';
    const theme = THEMES[key] || THEMES.auto;
    panelEl.dataset.theme = key;
    for (const [k, v] of Object.entries(theme.vars)) panelEl.style.setProperty(k, v);
    if (key === 'auto') {
        panelEl.style.setProperty('--g-bg', 'var(--SmartThemeBlurTintColor, #1c1c22)');
        panelEl.style.setProperty('--g-fg', 'var(--SmartThemeBodyColor, #ddd)');
        panelEl.style.setProperty('--g-border', 'var(--SmartThemeBorderColor, #444)');
        panelEl.style.setProperty('--g-card', 'var(--SmartThemeChatTintColor, rgba(255,255,255,0.04))');
        panelEl.style.setProperty('--g-muted', 'var(--SmartThemeEmColor, #999)');
    }
    const accent = localStorage.getItem(GUARD_ACCENT_KEY) || '#7c5cff';
    panelEl.style.setProperty('--g-accent', accent);
    const sel = panelEl.querySelector('#stsnap-g-theme');
    if (sel) sel.value = key;
    const acc = panelEl.querySelector('#stsnap-g-accent');
    if (acc) acc.value = accent;
}

// ---------- 悬浮面板 ----------

const PANEL_HTML = `
<div class="stsnap-g-head" id="stsnap-g-drag">
    <span class="stsnap-g-title"><i class="fa-solid fa-shield-heart"></i> 聊天守护</span>
    <span class="stsnap-g-head-actions">
        <button type="button" class="stsnap-g-update" id="stsnap-g-update" hidden>新版本</button>
        <select id="stsnap-g-theme" class="stsnap-g-theme" title="主题"></select>
        <input type="color" id="stsnap-g-accent" class="stsnap-g-accent" title="强调色">
        <button type="button" class="stsnap-g-x" id="stsnap-g-close" aria-label="关闭">×</button>
    </span>
</div>
<div class="stsnap-g-body">
    <div class="stsnap-guard-status" id="stsnap-g-status">初始化…</div>
    <div class="stsnap-g-actions">
        <button class="menu_button" id="stsnap-g-check">检查保存状态</button>
        <button class="menu_button" id="stsnap-g-save">请求酒馆保存</button>
        <button class="menu_button" id="stsnap-g-recover" style="display:none">补回未保存楼层</button>
        <button class="menu_button" id="stsnap-g-edit" style="display:none">还原楼层内容</button>
        <button class="menu_button" id="stsnap-g-snap">创建聊天快照</button>
    </div>
    <details class="stsnap-g-sec" id="stsnap-g-update-sec"><summary>更新通告</summary><div id="stsnap-g-update-body"></div></details>
    <details class="stsnap-g-sec" open><summary>当前聊天 · 历史与快照</summary><div id="stsnap-g-lists"></div></details>
    <details class="stsnap-g-sec"><summary>柏宝系列联动</summary><div id="stsnap-g-baibai"></div></details>
    <details class="stsnap-g-sec"><summary>全部聊天守护目录</summary><div id="stsnap-g-catalog"></div></details>
    <details class="stsnap-g-sec"><summary>运行日志</summary><div id="stsnap-g-log"></div></details>
    <details class="stsnap-g-sec"><summary>守护设置</summary>
        <label class="stsnap-g-field"><span>启用守护</span><input type="checkbox" id="stsnap-g-enabled"></label>
        <p class="stsnap-guard-note">聊天一变就自动另存副本（浏览器 + 服务器）。核对带「保存确认中」宽限，生成期暂停；删楼后不会盲目建议刷新。恢复只动当前聊天，先预览差异；尾部合并仅在前缀一致时放行，避免重复楼层。</p>
    </details>
</div>`;

function isMobile() { return window.matchMedia('(max-width: 768px)').matches; }

function openPanel() {
    closeRequested = false;
    log('打开聊天守护面板', 'info');
    if (panelEl) { panelEl.classList.add('open'); refreshPanel(); return; }
    panelEl = document.createElement('div');
    panelEl.id = PANEL_ID;
    panelEl.className = 'stsnap-g-float';
    panelEl.innerHTML = PANEL_HTML;
    document.body.append(panelEl);
    const themeSel = panelEl.querySelector('#stsnap-g-theme');
    themeSel.innerHTML = Object.entries(THEMES).map(([k, v]) => `<option value="${k}">${v.name}</option>`).join('');
    themeSel.addEventListener('change', () => { localStorage.setItem(GUARD_THEME_KEY, themeSel.value); applyTheme(); });
    panelEl.querySelector('#stsnap-g-accent').addEventListener('input', (e) => { localStorage.setItem(GUARD_ACCENT_KEY, e.target.value); applyTheme(); });
    panelEl.querySelector('#stsnap-g-close').addEventListener('click', closePanel);
    panelEl.querySelector('#stsnap-g-update').addEventListener('click', () => {
        const sec = panelEl.querySelector('#stsnap-g-update-sec');
        if (sec) sec.open = true;
        checkUpdate().catch(() => {});
    });
    panelEl.querySelector('#stsnap-g-check').addEventListener('click', async () => {
        const r = await verify();
        if (r?.state === 'saved') toast('聊天文件与页面一致', 'success');
        else if (r?.state === 'delete-pending') toast('删除尚未落盘，请点「请求酒馆保存」', 'warning');
        else if (r?.state === 'unsaved') toast('发现未保存内容，可补回或请求保存', 'warning');
    });
    panelEl.querySelector('#stsnap-g-save').addEventListener('click', requestSave);
    panelEl.querySelector('#stsnap-g-recover').addEventListener('click', () => recoverMissing().catch((e) => toast(e.message, 'error')));
    panelEl.querySelector('#stsnap-g-edit').addEventListener('click', () => recoverEdited().catch((e) => toast(e.message, 'error')));
    panelEl.querySelector('#stsnap-g-snap').addEventListener('click', createChatSnapshot);
    panelEl.querySelector('#stsnap-g-lists').addEventListener('click', onListClick);
    const en = panelEl.querySelector('#stsnap-g-enabled');
    en.checked = enabled;
    en.addEventListener('change', () => {
        enabled = en.checked;
        localStorage.setItem(GUARD_ENABLED_KEY, enabled ? '1' : '0');
        const d = drawerRoot?.querySelector('#stsnap-guard-enabled'); if (d) d.checked = enabled;
        toast(enabled ? '聊天守护已启用' : '聊天守护已停用', 'info');
        if (enabled) scheduleCapture();
    });
    panelEl.querySelectorAll('.stsnap-g-sec').forEach((sec) => {
        sec.addEventListener('toggle', () => {
            if (!sec.open) return;
            if (sec.querySelector('#stsnap-g-catalog')) renderCatalog().catch(() => {});
            if (sec.querySelector('#stsnap-g-baibai')) renderBaibai();
            if (sec.querySelector('#stsnap-g-log')) renderLog(sec.querySelector('#stsnap-g-log'));
        });
    });
    applyTheme();
    restorePos();
    bindDrag();
    requestAnimationFrame(() => panelEl.classList.add('open'));
    refreshPanel();
    // 移动端兜底：打开后 1.4 秒内若被外部（菜单动画/遮罩/幽灵点击）关掉或不可见，强制拉回
    clearTimeout(openWatchdog);
    openWatchdog = setTimeout(() => {
        if (!panelEl || closeRequested) return;
        const rect = panelEl.getBoundingClientRect();
        const visible = panelEl.classList.contains('open') && rect.height > 10 && rect.top < window.innerHeight - 10;
        if (!visible) {
            panelEl.classList.add('open');
            panelEl.style.opacity = '1';
            panelEl.style.transform = isMobile() ? 'translateY(0)' : 'translateY(0) scale(1)';
            log('面板被外部关闭/遮挡，已自动恢复', 'warn');
        }
    }, 1400);
}

function closePanel() { closeRequested = true; panelEl?.classList.remove('open'); log('用户关闭面板', 'info'); }

function refreshPanel() {
    renderStatus(lastVerify);
    renderLists().catch(() => {});
    renderBaibai();
    renderUpdate();
    const box = panelEl?.querySelector('#stsnap-g-log'); if (box) renderLog(box);
}

function restorePos() {
    if (isMobile()) return;
    try {
        const p = JSON.parse(localStorage.getItem(GUARD_POS_KEY) || 'null');
        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
            panelEl.style.left = `${Math.max(0, Math.min(p.x, window.innerWidth - 120))}px`;
            panelEl.style.top = `${Math.max(0, Math.min(p.y, window.innerHeight - 80))}px`;
            panelEl.style.right = 'auto'; panelEl.style.bottom = 'auto';
        }
    } catch { /* 默认位置 */ }
}

function bindDrag() {
    const handle = panelEl.querySelector('#stsnap-g-drag');
    let sx = 0, sy = 0, ox = 0, oy = 0, dragging = false;
    const down = (e) => {
        if (isMobile()) return;
        if (e.target.closest('button,select,input')) return;
        dragging = true;
        const r = panelEl.getBoundingClientRect();
        sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
        panelEl.style.right = 'auto'; panelEl.style.bottom = 'auto';
        e.preventDefault();
    };
    const move = (e) => {
        if (!dragging) return;
        const x = Math.max(0, Math.min(ox + e.clientX - sx, window.innerWidth - 120));
        const y = Math.max(0, Math.min(oy + e.clientY - sy, window.innerHeight - 60));
        panelEl.style.left = `${x}px`; panelEl.style.top = `${y}px`;
    };
    const up = () => {
        if (!dragging) return;
        dragging = false;
        const r = panelEl.getBoundingClientRect();
        localStorage.setItem(GUARD_POS_KEY, JSON.stringify({ x: r.left, y: r.top }));
    };
    handle.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
}

// ---------- 魔法棒入口 ----------

function injectWand() {
    const ensure = () => {
        const menu = document.getElementById('extensionsMenu');
        if (!menu) return false;
        if (document.getElementById('stsnap-guard-wand')) return true;
        const item = document.createElement('div');
        item.className = 'extension_container interactable';
        item.tabIndex = 0;
        item.innerHTML = '<a id="stsnap-guard-wand" class="list-group-item" href="#" title="聊天守护"><i class="fa-solid fa-shield-heart"></i><span>聊天守护</span></a>';
        let openedAt = 0;
        const fire = (e) => {
            if (e) { e.preventDefault(); e.stopPropagation(); }
            const now = Date.now();
            if (now - openedAt < 500) return;   // 触摸 + 合成 click 双触发去重
            openedAt = now;
            try { openPanel(); } catch (err) {
                console.error('[stsnap] openPanel failed', err);
                panelEl?.remove?.();
                panelEl = null;
            }
            // 延后隐藏菜单：先让本次手势的 touchend 落在原元素上，避免合成点击落到面板上
            setTimeout(() => {
                const m = document.getElementById('extensionsMenu');
                if (m) m.style.display = 'none';
            }, 80);
        };
        item.addEventListener('pointerup', fire);
        item.addEventListener('click', fire);
        menu.append(item);
        return true;
    };
    ensure();
    // 自愈：酒馆可能重建魔杖菜单，入口被抹掉时补回（轻量轮询）。
    // v1.5.5：页面在后台时菜单不可见，跳过轮询让浏览器进空闲；回前台立刻补查一次。
    setInterval(() => {
        if (document.visibilityState !== 'hidden') ensure();
    }, 2000);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') ensure();
    });
}

// ---------- 抽屉里的精简入口（保留可发现性） ----------

const DRAWER_TEMPLATE = `
<details class="stsnap-cats stsnap-guard" id="stsnap-guard">
    <summary>聊天守护（防丢消息）</summary>
    <div class="stsnap-guard-inner">
        <label class="stsnap-field stsnap-guard-toggle"><span>启用守护</span><input type="checkbox" id="stsnap-guard-enabled"></label>
        <div class="stsnap-guard-status" id="stsnap-guard-status">初始化…</div>
        <div class="stsnap-actions">
            <button class="menu_button" id="stsnap-guard-open">打开守护面板</button>
            <button class="menu_button" id="stsnap-guard-recover" style="display:none">补回未保存楼层</button>
            <button class="menu_button" id="stsnap-guard-edit" style="display:none">还原楼层内容</button>
        </div>
        <div class="stsnap-guard-update" id="stsnap-guard-update-line" hidden></div>
        <div class="stsnap-guard-note">完整功能在左下角魔法棒 →「聊天守护」悬浮面板：状态、历史、快照、柏宝联动、主题与日志。</div>
    </div>
</details>`;

function bindDrawer() {
    const section = drawerRoot.querySelector('#stsnap-guard');
    if (!section) return;
    const toggle = section.querySelector('#stsnap-guard-enabled');
    toggle.checked = enabled;
    toggle.addEventListener('change', () => {
        enabled = toggle.checked;
        localStorage.setItem(GUARD_ENABLED_KEY, enabled ? '1' : '0');
        const p = panelEl?.querySelector('#stsnap-g-enabled'); if (p) p.checked = enabled;
        if (enabled) scheduleCapture();
    });
    section.querySelector('#stsnap-guard-open').addEventListener('click', openPanel);
    section.querySelector('#stsnap-guard-recover').addEventListener('click', () => recoverMissing().catch((e) => toast(e.message, 'error')));
    section.querySelector('#stsnap-guard-edit').addEventListener('click', () => recoverEdited().catch((e) => toast(e.message, 'error')));
}

function syncDrawerUpdate() {
    const line = drawerRoot?.querySelector('#stsnap-guard-update-line');
    if (!line || !updateInfo) return;
    if (updateInfo.hasUpdate) {
        line.hidden = false;
        line.innerHTML = `有新版本 <b>v${escapeHtml(updateInfo.latest)}</b>（当前 v${escapeHtml(updateInfo.current)}）`;
        line.onclick = () => window.open(updateInfo.url, '_blank', 'noopener');
        line.style.cursor = 'pointer';
    } else if (!updateInfo.error) {
        line.hidden = false;
        line.textContent = `已是最新 v${updateInfo.current}`;
        line.style.cursor = 'default';
    }
}

// ---------- 事件 ----------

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
    // 删楼感知：记录删除后的期望长度，供核对识别「删除尚未落盘」
    if (types.MESSAGE_DELETED) {
        st.eventSource.on(types.MESSAGE_DELETED, () => {
            const len = Array.isArray(ctx.chat) ? ctx.chat.length : 0;
            lastDelete = { at: Date.now(), expectedLen: len };
            log(`检测到删楼，当前页面 ${len} 层`);
        });
    }
    // 生成期暂停核对，避免把流式中的 transient 状态误报
    if (types.GENERATION_STARTED) st.eventSource.on(types.GENERATION_STARTED, () => { generationActive = true; });
    const endGen = () => { generationActive = false; startVerifyPoll(); };
    if (types.GENERATION_ENDED) st.eventSource.on(types.GENERATION_ENDED, endGen);
    if (types.GENERATION_STOPPED) st.eventSource.on(types.GENERATION_STOPPED, endGen);
    const chatEvents = [types.CHAT_CHANGED, types.CHAT_LOADED].filter(Boolean);
    for (const name of chatEvents) {
        st.eventSource.on(name, () => {
            ctx = window.SillyTavern.getContext();
            lastVerify = null; lastDelete = null;
            setTimeout(() => { scheduleCapture(); renderLists().catch(() => {}); }, 600);
        });
    }
    hooksReady = true;
}

export function initGuard({ post: postFn, toast: toastFn, panel }) {
    post = postFn;
    toast = toastFn;
    drawerRoot = panel;
    injectWand();
    if (drawerRoot && !drawerRoot.querySelector('#stsnap-guard')) {
        const anchor = drawerRoot.querySelector('.stsnap-note');
        const holder = document.createElement('div');
        holder.innerHTML = DRAWER_TEMPLATE;
        const section = holder.firstElementChild;
        if (anchor) anchor.before(section);
        else drawerRoot.querySelector('.inline-drawer-content')?.append(section);
        bindDrawer();
    }
    const tryHook = () => {
        hookEvents();
        if (!hooksReady) setTimeout(tryHook, 1500);
        else { renderStatus(null); scheduleCapture(); }
    };
    tryHook();
    // 启动后延迟检查更新，避免和首屏抢网络
    setTimeout(() => checkUpdate().then(syncDrawerUpdate).catch(() => {}), 4000);
}
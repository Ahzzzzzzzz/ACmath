'use strict';

// 前端版本号（页面底部展示，便于确认加载的是否为新版）
const AC_VERSION = '0.6.6';

/* ---------- 触屏能力检测（兼容 iPad + 键盘 / 二合一平板 / 手机 / 桌面） ---------- */
(function detectTouchCapability() {
  const apply = () => {
    const hasTouch = (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
      || ('ontouchstart' in window)
      || (typeof window.matchMedia === 'function' && window.matchMedia('(any-pointer: coarse)').matches);
    if (document.documentElement) {
      document.documentElement.classList.toggle('has-touch', Boolean(hasTouch));
    }
  };
  apply();
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('touchstart', () => {
      if (document.documentElement) document.documentElement.classList.add('has-touch');
    }, { once: true, passive: true });
  }
})();

/* ---------- 安全本地存储（兼容 Safari 无痕模式与受限内置浏览器） ---------- */
const _memStore = new Map();
function storageGet(key) {
  try {
    const v = localStorage.getItem(key);
    if (v !== null) return v;
  } catch { /* 回退内存存储 */ }
  return _memStore.has(key) ? _memStore.get(key) : null;
}
function storageSet(key, val) {
  const s = String(val);
  _memStore.set(key, s);
  try { localStorage.setItem(key, s); } catch { /* 忽略无痕模式或配额异常 */ }
}
function storageRemove(key) {
  _memStore.delete(key);
  try { localStorage.removeItem(key); } catch { /* 忽略存储异常 */ }
}

/* ---------- 跨端文件构造 / 剪贴板复制 / Blob 下载（兼容 iOS Safari / Android / 桌面） ---------- */
function makeImageFile(blob, name, type) {
  const mime = type || (blob && blob.type) || 'image/jpeg';
  const fname = name || 'image.jpg';
  try {
    return new File([blob], fname, { type: mime });
  } catch {
    try {
      const out = blob instanceof Blob ? blob.slice(0, blob.size, mime) : new Blob([blob], { type: mime });
      out.name = fname;
      return out;
    } catch {
      return blob;
    }
  }
}

async function copyText(text) {
  const str = String(text ?? '');
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(str);
      return true;
    } catch { /* 非 HTTPS 局域网或权限受限时回退 */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.opacity = '0';
    ta.style.fontSize = '16px';
    document.body.appendChild(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    try { ta.setSelectionRange(0, str.length); } catch { /* 忽略 */ }
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.style.display = 'none';
  if ('download' in HTMLAnchorElement.prototype) {
    a.download = filename || 'download';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    window.open(url, '_blank', 'noopener');
  }
  // iOS Safari 弹出下载确认框需等待用户点击，60 秒后再释放 Blob URL
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* 忽略 */ } }, 60000);
}

/* ---------- 通用请求封装 ----------
 * 选手令牌与管理令牌分开存储，互不覆盖：
 * - API.*    选手端接口（acmath_token）
 * - API.a*   管理端接口（acmath_admin_token）
 * 401 时抛出的错误带 status 属性，页面据此自动跳回登录。
 */
const API = {
  token() { return storageGet('acmath_token'); },
  setToken(t) { storageSet('acmath_token', t); },
  clearToken() { storageRemove('acmath_token'); },
  adminToken() { return storageGet('acmath_admin_token'); },
  setAdminToken(t) { storageSet('acmath_admin_token', t); },
  clearAdminToken() { storageRemove('acmath_admin_token'); },

  async req(method, url, body, isForm, admin) {
    const headers = {};
    const token = admin ? API.adminToken() : API.token();
    if (token) headers.Authorization = 'Bearer ' + token;
    let payload;
    if (isForm) payload = body;
    else if (body != null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await fetch(url, { method, headers, body: payload });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
    if (!res.ok) {
      const err = new Error((data && data.error) || `请求失败（${res.status}）`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  },
  get(u) { return this.req('GET', u); },
  post(u, b, f) { return this.req('POST', u, b, f); },
  put(u, b) { return this.req('PUT', u, b); },
  del(u) { return this.req('DELETE', u); },
  aget(u) { return this.req('GET', u, null, false, true); },
  apost(u, b, f) { return this.req('POST', u, b, f, true); },
  aput(u, b, f) { return this.req('PUT', u, b, f, true); },
  adel(u) { return this.req('DELETE', u, null, false, true); }
};

/* ---------- 解析选手令牌载荷（不校验签名，仅用于页面跳转与状态判断） ---------- */
function tokenPayload() {
  try {
    const t = API.token();
    if (!t) return null;
    const parts = t.split('.');
    if (parts.length !== 3) return null;
    let s = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return JSON.parse(atob(s));
  } catch { return null; }
}
function tokenRole() {
  const p = tokenPayload();
  return (p && p.role) || null;
}
function tokenAccountId() {
  const p = tokenPayload();
  return p && p.role === 'account' && p.aid ? parseInt(p.aid, 10) : null;
}

/* ---------- 个人账户弹窗（登录 / 邮箱验证码注册 / 找回密码） ---------- */
function openAuthModal(opts) {
  const initTab = (opts && ['login', 'register', 'reset'].includes(opts.initialTab)) ? opts.initialTab : 'login';
  const hint = (opts && opts.hint) ? String(opts.hint) : '';
  const onSuccess = (opts && typeof opts.onSuccess === 'function') ? opts.onSuccess : null;

  let regTimer = null;
  let resetTimer = null;
  const cleanup = () => {
    if (regTimer) { clearInterval(regTimer); regTimer = null; }
    if (resetTimer) { clearInterval(resetTimer); resetTimer = null; }
  };

  const mask = openModal(`
    <div class="auth-modal-head">
      <div class="auth-tabs" role="tablist">
        <button type="button" class="auth-tab" data-auth-tab="login" role="tab">登录</button>
        <button type="button" class="auth-tab" data-auth-tab="register" role="tab">注册账号</button>
        <button type="button" class="auth-tab" data-auth-tab="reset" role="tab">找回密码</button>
      </div>
    </div>
    ${hint ? `<div class="auth-hint-box">${esc(hint)}</div>` : ''}

    <div class="auth-pane" data-auth-pane="login">
      <label for="auth-login-id">邮箱或用户名</label>
      <input type="text" id="auth-login-id" placeholder="请输入注册邮箱或用户名" autocomplete="username">
      <label for="auth-login-pwd">密码</label>
      <input type="password" id="auth-login-pwd" placeholder="请输入登录密码" autocomplete="current-password">
      <div class="auth-sub-row">
        <button type="button" class="link-btn" id="auth-goto-reset">忘记密码？使用邮箱验证码重置</button>
      </div>
      <div class="actions">
        <button type="button" class="btn ghost" data-auth-cancel>取消</button>
        <button type="button" class="btn" id="auth-login-go">登录</button>
      </div>
    </div>

    <div class="auth-pane hidden" data-auth-pane="register">
      <label for="auth-reg-email">邮箱</label>
      <input type="email" id="auth-reg-email" placeholder="例如：name@qq.com" inputmode="email" autocomplete="email" maxlength="120">
      <label for="auth-reg-code">邮箱验证码</label>
      <div class="code-input-row">
        <input type="text" id="auth-reg-code" placeholder="6 位数字验证码" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
        <button type="button" class="btn ghost sm code-send-btn" id="auth-reg-send">获取验证码</button>
      </div>
      <div class="auth-code-tip hidden" id="auth-reg-tip"></div>
      <label for="auth-reg-user">用户名</label>
      <input type="text" id="auth-reg-user" placeholder="排行榜展示名，不超过 20 字（不含空格）" autocomplete="nickname" maxlength="20">
      <label for="auth-reg-pwd">设置密码</label>
      <input type="password" id="auth-reg-pwd" placeholder="6 ~ 64 位密码" autocomplete="new-password" maxlength="64">
      <label for="auth-reg-pwd2">确认密码</label>
      <input type="password" id="auth-reg-pwd2" placeholder="请再次输入密码" autocomplete="new-password" maxlength="64">
      <div class="actions">
        <button type="button" class="btn ghost" data-auth-cancel>取消</button>
        <button type="button" class="btn" id="auth-reg-go">注册并登录</button>
      </div>
    </div>

    <div class="auth-pane hidden" data-auth-pane="reset">
      <label for="auth-rst-email">注册邮箱</label>
      <input type="email" id="auth-rst-email" placeholder="请输入注册时使用的邮箱" inputmode="email" autocomplete="email" maxlength="120">
      <label for="auth-rst-code">邮箱验证码</label>
      <div class="code-input-row">
        <input type="text" id="auth-rst-code" placeholder="6 位数字验证码" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
        <button type="button" class="btn ghost sm code-send-btn" id="auth-rst-send">获取验证码</button>
      </div>
      <div class="auth-code-tip hidden" id="auth-rst-tip"></div>
      <label for="auth-rst-pwd">新密码</label>
      <input type="password" id="auth-rst-pwd" placeholder="6 ~ 64 位新密码" autocomplete="new-password" maxlength="64">
      <label for="auth-rst-pwd2">确认新密码</label>
      <input type="password" id="auth-rst-pwd2" placeholder="请再次输入新密码" autocomplete="new-password" maxlength="64">
      <div class="actions">
        <button type="button" class="btn ghost" id="auth-back-login">返回登录</button>
        <button type="button" class="btn" id="auth-rst-go">重置密码</button>
      </div>
    </div>
  `, { onClose: cleanup });

  const switchTab = tab => {
    mask.querySelectorAll('[data-auth-tab]').forEach(btn => {
      const active = btn.dataset.authTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    mask.querySelectorAll('[data-auth-pane]').forEach(pane => {
      pane.classList.toggle('hidden', pane.dataset.authPane !== tab);
    });
    const focusMap = { login: '#auth-login-id', register: '#auth-reg-email', reset: '#auth-rst-email' };
    const target = mask.querySelector(focusMap[tab]);
    if (target) setTimeout(() => target.focus(), 40);
  };

  mask.querySelectorAll('[data-auth-tab]').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.authTab));
  });
  mask.querySelectorAll('[data-auth-cancel]').forEach(btn => btn.addEventListener('click', closeModal));
  mask.querySelector('#auth-goto-reset').addEventListener('click', () => {
    const idVal = mask.querySelector('#auth-login-id').value.trim();
    if (idVal.includes('@')) mask.querySelector('#auth-rst-email').value = idVal;
    switchTab('reset');
  });
  mask.querySelector('#auth-back-login').addEventListener('click', () => switchTab('login'));

  const startCountdown = (btn, sec, isReset) => {
    let left = Math.max(1, parseInt(sec, 10) || 60);
    if (isReset) { if (resetTimer) clearInterval(resetTimer); }
    else { if (regTimer) clearInterval(regTimer); }
    btn.disabled = true;
    btn.textContent = `${left}s 后重发`;
    const timer = setInterval(() => {
      left--;
      if (left <= 0 || !document.body.contains(mask)) {
        clearInterval(timer);
        if (isReset) resetTimer = null; else regTimer = null;
        if (document.body.contains(mask)) {
          btn.disabled = false;
          btn.textContent = '获取验证码';
        }
        return;
      }
      btn.textContent = `${left}s 后重发`;
    }, 1000);
    if (isReset) resetTimer = timer; else regTimer = timer;
  };

  const bindSendCode = (emailSel, btnSel, tipSel, purpose) => {
    const emailEl = mask.querySelector(emailSel);
    const btn = mask.querySelector(btnSel);
    const tip = mask.querySelector(tipSel);
    const isReset = purpose === 'reset';
    btn.addEventListener('click', async () => {
      const email = emailEl.value.trim();
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        toast('请输入有效的邮箱地址', false);
        emailEl.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = '发送中…';
      try {
        const res = await API.post('/api/auth/send-code', { email, purpose });
        const cd = (res && res.cooldown_sec) || 60;
        startCountdown(btn, cd, isReset);
        if (res && res.mock && res.debug_code) {
          tip.textContent = `本地测试模式（未配置 SMTP 发信），验证码：${res.debug_code}`;
          tip.classList.remove('hidden');
          toast(`测试模式验证码：${res.debug_code}`);
        } else {
          tip.textContent = '验证码已发送至邮箱，10 分钟内有效（若未收到请检查垃圾邮件箱）';
          tip.classList.remove('hidden');
          toast('验证码已发送，请查收邮箱');
        }
      } catch (err) {
        toast((err && err.message) || '发送失败', false);
        if (err && err.status === 429 && err.data && err.data.retry_after_sec > 0) {
          startCountdown(btn, err.data.retry_after_sec, isReset);
        } else {
          btn.disabled = false;
          btn.textContent = '获取验证码';
        }
      }
    });
  };
  bindSendCode('#auth-reg-email', '#auth-reg-send', '#auth-reg-tip', 'register');
  bindSendCode('#auth-rst-email', '#auth-rst-send', '#auth-rst-tip', 'reset');

  // 登录提交
  const doLogin = async () => {
    const btn = mask.querySelector('#auth-login-go');
    if (btn.disabled) return;
    const identifier = mask.querySelector('#auth-login-id').value.trim();
    const password = mask.querySelector('#auth-login-pwd').value;
    if (!identifier || !password) { toast('请输入邮箱（或用户名）和密码', false); return; }
    btn.disabled = true;
    try {
      const data = await API.post('/api/auth/login', { identifier, password });
      API.setToken(data.token);
      closeModal();
      toast(`欢迎回来，${data.account.username}`);
      if (onSuccess) await onSuccess(data.account);
    } catch (err) {
      toast((err && err.message) || '登录失败', false);
      btn.disabled = false;
    }
  };
  mask.querySelector('#auth-login-go').addEventListener('click', doLogin);
  mask.querySelector('#auth-login-id').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  mask.querySelector('#auth-login-pwd').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

  // 注册提交
  const doRegister = async () => {
    const btn = mask.querySelector('#auth-reg-go');
    if (btn.disabled) return;
    const email = mask.querySelector('#auth-reg-email').value.trim();
    const code = mask.querySelector('#auth-reg-code').value.trim();
    const username = mask.querySelector('#auth-reg-user').value.trim();
    const password = mask.querySelector('#auth-reg-pwd').value;
    const password2 = mask.querySelector('#auth-reg-pwd2').value;
    if (!email) { toast('请输入邮箱地址', false); return; }
    if (!/^\d{6}$/.test(code)) { toast('请输入 6 位数字邮箱验证码', false); return; }
    if (!username) { toast('请填写用户名', false); return; }
    if (password.length < 6 || password.length > 64) { toast('密码长度需在 6 ~ 64 位之间', false); return; }
    if (password !== password2) { toast('两次输入的密码不一致', false); return; }
    btn.disabled = true;
    try {
      const data = await API.post('/api/auth/register', { email, code, username, password });
      API.setToken(data.token);
      closeModal();
      toast(`注册成功，欢迎 ${data.account.username}`);
      if (onSuccess) await onSuccess(data.account);
    } catch (err) {
      toast((err && err.message) || '注册失败', false);
      btn.disabled = false;
    }
  };
  mask.querySelector('#auth-reg-go').addEventListener('click', doRegister);
  mask.querySelector('#auth-reg-pwd2').addEventListener('keydown', e => { if (e.key === 'Enter') doRegister(); });

  // 重置密码提交
  const doReset = async () => {
    const btn = mask.querySelector('#auth-rst-go');
    if (btn.disabled) return;
    const email = mask.querySelector('#auth-rst-email').value.trim();
    const code = mask.querySelector('#auth-rst-code').value.trim();
    const newPassword = mask.querySelector('#auth-rst-pwd').value;
    const newPassword2 = mask.querySelector('#auth-rst-pwd2').value;
    if (!email) { toast('请输入注册邮箱', false); return; }
    if (!/^\d{6}$/.test(code)) { toast('请输入 6 位数字邮箱验证码', false); return; }
    if (newPassword.length < 6 || newPassword.length > 64) { toast('新密码长度需在 6 ~ 64 位之间', false); return; }
    if (newPassword !== newPassword2) { toast('两次输入的新密码不一致', false); return; }
    btn.disabled = true;
    try {
      await API.post('/api/auth/reset-password', { email, code, new_password: newPassword });
      toast('密码已重置，请使用新密码登录');
      mask.querySelector('#auth-login-id').value = email;
      mask.querySelector('#auth-login-pwd').value = '';
      btn.disabled = false;
      switchTab('login');
    } catch (err) {
      toast((err && err.message) || '重置失败', false);
      btn.disabled = false;
    }
  };
  mask.querySelector('#auth-rst-go').addEventListener('click', doReset);
  mask.querySelector('#auth-rst-pwd2').addEventListener('keydown', e => { if (e.key === 'Enter') doReset(); });

  switchTab(initTab);
  return mask;
}

/* ---------- 工具函数 ---------- */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function fmtClock(ms) {
  if (ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${pad2(m)}:${pad2(sec)}`;
}
function datetimeLocal(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function statusChip(status) {
  const map = { upcoming: '未开始', running: '进行中', ended: '已结束' };
  return `<span class="chip ${esc(status)}">${map[status] || esc(status)}</span>`;
}
function verdictLabel(v) {
  const map = { AC: 'Accept', WA: 'Wrong Answer', pending: 'Pending...', error: '判题异常' };
  return map[v] || String(v ?? '');
}
function verdictChip(v) {
  return `<span class="chip ${esc(v)}">${esc(verdictLabel(v))}</span>`;
}

/* ---------- Rating 配色与徽标（仅展示颜色，不显示段位名称） ---------- */
const RATING_COLORS_UI = [
  { min: 2400, key: 'grandmaster', color: '#dc2626' },
  { min: 2100, key: 'master', color: '#d97706' },
  { min: 1900, key: 'cm', color: '#7c3aed' },
  { min: 1600, key: 'expert', color: '#2563eb' },
  { min: 1400, key: 'specialist', color: '#0284c7' },
  { min: 1200, key: 'pupil', color: '#15803d' },
  { min: -Infinity, key: 'newbie', color: '#6b7280' }
];
function ratingTierInfo(rating, ratedContests) {
  if (!ratedContests || ratedContests <= 0) {
    return { key: 'unrated', color: '#64748b' };
  }
  const r = Number.isFinite(Number(rating)) ? Number(rating) : 0;
  for (const c of RATING_COLORS_UI) {
    if (r >= c.min) return c;
  }
  return RATING_COLORS_UI[RATING_COLORS_UI.length - 1];
}
function ratingPill(rating, ratedContests, accountId) {
  const tier = ratingTierInfo(rating, ratedContests);
  const val = Math.round(Number.isFinite(Number(rating)) ? Number(rating) : 0);
  const title = `Rating ${val} · 点击查看个人主页`;
  if (accountId) {
    return `<a class="rating-pill rt-${esc(tier.key)}" href="profile.html?id=${encodeURIComponent(accountId)}" title="${esc(title)}" onclick="event.stopPropagation()">${esc(val)}</a>`;
  }
  return `<span class="rating-pill rt-${esc(tier.key)}" title="${esc(title)}">${esc(val)}</span>`;
}
function ratedBadge(isRated, ratingApplied) {
  if (!isRated) return '<span class="chip unrated">Unrated</span>';
  if (ratingApplied) return '<span class="chip rated-done">Rated · 已结算</span>';
  return '<span class="chip rated">Rated</span>';
}
function fmtRatingDelta(delta) {
  const d = Math.round(Number(delta) || 0);
  if (d > 0) return `<span class="r-delta pos">+${d}</span>`;
  if (d < 0) return `<span class="r-delta neg">${d}</span>`;
  return `<span class="r-delta zero">0</span>`;
}

/* ---------- 赛前报名模式选择弹窗（仅管理员设为 Rated 的比赛弹出，允许选手自选 Rated / Unrated） ---------- */
function openRegisterModeModal(contest, opts) {
  const initialRated = !(opts && opts.initialRated === false);
  const isEdit = Boolean(opts && opts.isEdit);
  const onConfirm = opts && typeof opts.onConfirm === 'function' ? opts.onConfirm : null;

  const mask = openModal(`
    <h2>${isEdit ? '修改报名模式' : '选择参赛模式'} · ${esc((contest && contest.name) || '比赛')}</h2>
    <p style="color:var(--muted);font-size:13px;margin-bottom:12px">本场比赛为 <b>Rated</b> 比赛，你可以自由选择是否计入个人 Rating（开赛前随时可更改）。</p>
    <div class="reg-mode-group">
      <label class="reg-mode-opt${initialRated ? ' active' : ''}" data-rm-opt="1">
        <input type="radio" name="reg-mode" value="1" ${initialRated ? 'checked' : ''}>
        <div>
          <div class="reg-mode-title"><span class="chip rated">Rated</span> 计入 Rating</div>
          <div class="reg-mode-desc">按赛前 Rating 计算预期排名，赛后结算根据本场表现更新个人 Rating 与曲线。</div>
        </div>
      </label>
      <label class="reg-mode-opt${initialRated ? '' : ' active'}" data-rm-opt="0">
        <input type="radio" name="reg-mode" value="0" ${initialRated ? '' : 'checked'}>
        <div>
          <div class="reg-mode-title"><span class="chip unrated">Unrated</span> 不计 Rating</div>
          <div class="reg-mode-desc">正常答题、判题与上榜，赛后结算不影响个人 Rating。</div>
        </div>
      </label>
    </div>
    <div class="actions">
      <button type="button" class="btn ghost" id="rm-cancel">取消</button>
      <button type="button" class="btn green" id="rm-confirm">${isEdit ? '保存设置' : '确认报名'}</button>
    </div>
  `);

  const syncActive = () => {
    const val = (mask.querySelector('input[name="reg-mode"]:checked') || {}).value;
    mask.querySelectorAll('.reg-mode-opt').forEach(el => {
      el.classList.toggle('active', el.dataset.rmOpt === val);
    });
  };
  mask.querySelectorAll('input[name="reg-mode"]').forEach(inp => inp.addEventListener('change', syncActive));
  mask.querySelector('#rm-cancel').addEventListener('click', closeModal);
  const confirmBtn = mask.querySelector('#rm-confirm');
  confirmBtn.addEventListener('click', async () => {
    const checked = mask.querySelector('input[name="reg-mode"]:checked');
    const isRated = checked ? checked.value === '1' : true;
    confirmBtn.disabled = true;
    try {
      if (onConfirm) await onConfirm(isRated);
      closeModal();
    } catch (err) {
      confirmBtn.disabled = false;
      if (err && err.message) toast(err.message, false);
    }
  });
  return mask;
}

/* ---------- 图片压缩（统一转 JPEG，控制体积） ---------- */
function fileToJpeg(file, maxDim = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const loadFromUrl = (url, shouldRevoke) => {
      const cleanup = () => { if (shouldRevoke) URL.revokeObjectURL(url); };
      const img = new Image();
      img.onerror = () => { cleanup(); reject(new Error('无法解析图片')); };
      img.onload = () => {
        try {
          const srcW = img.naturalWidth || img.width;
          const srcH = img.naturalHeight || img.height;
          if (!srcW || !srcH) { cleanup(); reject(new Error('无法解析图片')); return; }
          const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
          const w = Math.max(1, Math.round(srcW * scale));
          const h = Math.max(1, Math.round(srcH * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) { cleanup(); reject(new Error('浏览器不支持图片处理')); return; }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          canvas.width = 0;
          canvas.height = 0;
          cleanup();
          resolve(dataUrl);
        } catch {
          cleanup();
          reject(new Error('图片处理失败，请重试'));
        }
      };
      img.src = url;
    };

    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        loadFromUrl(URL.createObjectURL(file), true);
        return;
      } catch { /* 回退 FileReader */ }
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => loadFromUrl(reader.result, false);
    reader.readAsDataURL(file);
  });
}
function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = (head.match(/data:(.*?);/) || [, 'image/jpeg'])[1];
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

/* ---------- 轻提示 ---------- */
function toast(msg, ok = true) {
  let box = document.querySelector('.toast-box');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toast-box';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = 'toast ' + (ok ? 'ok' : 'err');
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* ---------- 弹窗 ---------- */
function openModal(html, opts) {
  closeModal();
  const closable = !(opts && opts.closable === false);
  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = `<div class="modal">${html}</div>`;
  if (opts && typeof opts.onClose === 'function') mask._onClose = opts.onClose;
  if (closable) {
    mask.addEventListener('click', e => { if (e.target === mask) closeModal(); });
  }
  document.body.appendChild(mask);
  return mask;
}
function closeModal() {
  document.querySelectorAll('.modal-mask').forEach(m => {
    if (typeof m._onClose === 'function') {
      const fn = m._onClose;
      m._onClose = null;
      try { fn(); } catch { /* 忽略清理异常 */ }
    }
    m.remove();
  });
}

/* 兼容提取单图（answer_image）与多图（answer_images）文件名列表 */
function submissionImages(s) {
  if (!s) return [];
  if (Array.isArray(s.answer_images) && s.answer_images.length) return s.answer_images.filter(Boolean);
  if (typeof s.answer_images === 'string' && s.answer_images.trim()) {
    try {
      const arr = JSON.parse(s.answer_images);
      if (Array.isArray(arr) && arr.length) return arr.filter(Boolean);
    } catch { /* 回退到单图字段 */ }
  }
  return s.answer_image ? [s.answer_image] : [];
}

/* 带 token 的图片地址（<img> 无法带请求头） */
function tokenUrl(url) {
  const t = API.token();
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t || '');
}
function tokenUrlAdmin(url) {
  const t = API.adminToken();
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(t || '');
}

/* ---------- 独立全屏图片放大查看器（手机 / 平板 / 电脑均可清晰放大题面与提交图） ---------- */
function closeImageLightbox() {
  document.querySelectorAll('.lightbox-mask').forEach(m => {
    if (typeof m._closeLightbox === 'function') {
      const fn = m._closeLightbox;
      m._closeLightbox = null;
      try { fn(); } catch { /* 忽略 */ }
    } else {
      m.remove();
    }
  });
}

function openImageLightbox(url, title) {
  if (!url) return;
  closeImageLightbox();
  const mask = document.createElement('div');
  mask.className = 'lightbox-mask';
  mask.innerHTML = `
    <div class="lightbox-bar">
      <span class="lightbox-title">${esc(title || '图片预览')}</span>
      <span class="lightbox-ops">
        <button type="button" class="btn ghost sm lightbox-btn" id="lb-zoom">放大 180%</button>
        <a class="btn ghost sm lightbox-btn" href="${esc(url)}" target="_blank" rel="noopener">原图</a>
        <button type="button" class="btn sm" id="lb-close">关闭</button>
      </span>
    </div>
    <div class="lightbox-stage" id="lb-stage">
      <img class="lightbox-img" id="lb-img" src="${esc(url)}" alt="${esc(title || '图片预览')}">
    </div>
  `;
  document.body.appendChild(mask);

  const img = mask.querySelector('#lb-img');
  const zoomBtn = mask.querySelector('#lb-zoom');
  const stage = mask.querySelector('#lb-stage');
  let zoomed = false;

  const toggleZoom = () => {
    zoomed = !zoomed;
    img.classList.toggle('zoomed', zoomed);
    if (zoomBtn) zoomBtn.textContent = zoomed ? '适应屏幕' : '放大 180%';
  };

  const onKeyDown = e => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
  const close = () => {
    window.removeEventListener('keydown', onKeyDown);
    mask._closeLightbox = null;
    mask.remove();
  };
  mask._closeLightbox = close;

  window.addEventListener('keydown', onKeyDown);
  if (zoomBtn) zoomBtn.addEventListener('click', toggleZoom);
  if (img) img.addEventListener('click', e => { e.stopPropagation(); toggleZoom(); });
  mask.querySelector('#lb-close').addEventListener('click', close);
  if (stage) stage.addEventListener('click', e => { if (e.target === stage) close(); });
}

/* ---------- 独立图片裁剪弹窗（支持鼠标 / 触屏 / 手写笔框选、微调、90° 旋转与还原原图） ---------- */
function closeImageCropper() {
  document.querySelectorAll('.crop-mask').forEach(m => {
    if (typeof m._cancelCrop === 'function') {
      const fn = m._cancelCrop;
      m._cancelCrop = null;
      try { fn(); } catch { /* 忽略 */ }
    } else {
      m.remove();
    }
  });
}

function openImageCropper(file, opts) {
  closeImageCropper();
  const origFile = (opts && opts.origFile) || file;
  const canRestore = Boolean(opts && opts.canRestore);

  return new Promise(resolve => {
    const mask = document.createElement('div');
    mask.className = 'crop-mask';
    mask.innerHTML = `
      <div class="crop-modal" role="dialog" aria-modal="true" aria-label="裁剪图片">
        <div class="crop-head">
          <div>
            <h2>截取本题区域</h2>
            <p class="crop-sub">拖动选框可移动，拖动四角或四边可调整范围，只保留当前题目的解答内容</p>
          </div>
          <span class="crop-dim" id="crop-dim">加载中…</span>
        </div>
        <div class="crop-stage" id="crop-stage">
          <div class="crop-wrap hidden" id="crop-wrap">
            <canvas class="crop-canvas" id="crop-canvas"></canvas>
            <div class="crop-box" id="crop-box" data-mode="move">
              <div class="crop-grid"></div>
              <span class="crop-handle nw" data-mode="nw" aria-label="调整左上角"></span>
              <span class="crop-handle ne" data-mode="ne" aria-label="调整右上角"></span>
              <span class="crop-handle sw" data-mode="sw" aria-label="调整左下角"></span>
              <span class="crop-handle se" data-mode="se" aria-label="调整右下角"></span>
              <span class="crop-handle n" data-mode="n" aria-label="调整上边"></span>
              <span class="crop-handle s" data-mode="s" aria-label="调整下边"></span>
              <span class="crop-handle w" data-mode="w" aria-label="调整左边"></span>
              <span class="crop-handle e" data-mode="e" aria-label="调整右边"></span>
            </div>
          </div>
          <div class="crop-loading" id="crop-loading">正在加载图片…</div>
        </div>
        <div class="crop-tools">
          <div class="crop-tool-group">
            <button type="button" class="btn ghost sm" id="crop-rot-l">左转 90°</button>
            <button type="button" class="btn ghost sm" id="crop-rot-r">右转 90°</button>
            <button type="button" class="btn ghost sm" id="crop-full">全选整图</button>
            <button type="button" class="btn ghost sm${canRestore ? '' : ' hidden'}" id="crop-restore">还原原图</button>
          </div>
          <div class="crop-tool-group">
            <button type="button" class="btn ghost" id="crop-cancel">取消</button>
            <button type="button" class="btn" id="crop-apply" disabled>应用裁剪</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(mask);

    const stage = mask.querySelector('#crop-stage');
    const wrap = mask.querySelector('#crop-wrap');
    const canvas = mask.querySelector('#crop-canvas');
    const boxEl = mask.querySelector('#crop-box');
    const dimEl = mask.querySelector('#crop-dim');
    const loadingEl = mask.querySelector('#crop-loading');
    const applyBtn = mask.querySelector('#crop-apply');
    const restoreBtn = mask.querySelector('#crop-restore');

    const MAX_WORK_DIM = 2048;
    let sourceImg = null;
    let currentSourceFile = file;
    let rotation = 0; // 0 | 90 | 180 | 270
    let workW = 0;
    let workH = 0;
    let box = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
    let restoredToOrig = false;
    let settled = false;
    let activeDrag = null;

    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    const updateBoxUi = () => {
      boxEl.style.left = (box.x * 100) + '%';
      boxEl.style.top = (box.y * 100) + '%';
      boxEl.style.width = (box.w * 100) + '%';
      boxEl.style.height = (box.h * 100) + '%';
      if (workW && workH) {
        const pxW = Math.max(1, Math.round(box.w * workW));
        const pxH = Math.max(1, Math.round(box.h * workH));
        dimEl.textContent = `选区 ${pxW} × ${pxH} px`;
      }
    };

    const fitCanvasDisplay = () => {
      if (!workW || !workH) return;
      const availW = Math.max(160, stage.clientWidth - 44);
      const availH = Math.max(140, Math.min(window.innerHeight * 0.48, 500));
      const scale = Math.min(availW / workW, availH / workH, 1);
      const dispW = Math.max(1, Math.round(workW * scale));
      const dispH = Math.max(1, Math.round(workH * scale));
      canvas.style.width = dispW + 'px';
      canvas.style.height = dispH + 'px';
      wrap.style.width = dispW + 'px';
      wrap.style.height = dispH + 'px';
    };

    const renderWorkCanvas = resetBoxMode => {
      if (!sourceImg) return;
      const srcW = sourceImg.naturalWidth || sourceImg.width;
      const srcH = sourceImg.naturalHeight || sourceImg.height;
      const scale = Math.min(1, MAX_WORK_DIM / Math.max(srcW, srcH));
      const baseW = Math.max(1, Math.round(srcW * scale));
      const baseH = Math.max(1, Math.round(srcH * scale));
      const swap = rotation === 90 || rotation === 270;
      workW = swap ? baseH : baseW;
      workH = swap ? baseW : baseH;
      canvas.width = workW;
      canvas.height = workH;
      const ctx = canvas.getContext('2d');
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, workW, workH);
      ctx.translate(workW / 2, workH / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(sourceImg, -baseW / 2, -baseH / 2, baseW, baseH);
      ctx.restore();
      if (resetBoxMode === 'full') box = { x: 0, y: 0, w: 1, h: 1 };
      else if (resetBoxMode === 'inset') box = { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
      fitCanvasDisplay();
      updateBoxUi();
    };

    const loadFileIntoCropper = (targetFile, resetBoxMode) => {
      applyBtn.disabled = true;
      wrap.classList.add('hidden');
      loadingEl.classList.remove('hidden');
      const loadFromUrl = (srcUrl, shouldRevoke) => {
        const img = new Image();
        img.onload = () => {
          if (shouldRevoke) URL.revokeObjectURL(srcUrl);
          if (settled) return;
          sourceImg = img;
          currentSourceFile = targetFile;
          rotation = 0;
          loadingEl.classList.add('hidden');
          wrap.classList.remove('hidden');
          renderWorkCanvas(resetBoxMode);
          applyBtn.disabled = false;
        };
        img.onerror = () => {
          if (shouldRevoke) URL.revokeObjectURL(srcUrl);
          if (settled) return;
          toast('无法加载该图片进行裁剪', false);
          finish(null);
        };
        img.src = srcUrl;
      };
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          loadFromUrl(URL.createObjectURL(targetFile), true);
          return;
        } catch { /* 回退 FileReader */ }
      }
      const reader = new FileReader();
      reader.onerror = () => {
        if (settled) return;
        toast('无法加载该图片进行裁剪', false);
        finish(null);
      };
      reader.onload = () => loadFromUrl(reader.result, false);
      reader.readAsDataURL(targetFile);
    };

    const moveDragAt = (clientX, clientY) => {
      if (!activeDrag) return;
      const { mode, rect, startX, startY, startBox, anchorX, anchorY } = activeDrag;
      const minW = Math.min(0.5, Math.max(24 / rect.width, 16 / workW, 0.04));
      const minH = Math.min(0.5, Math.max(24 / rect.height, 16 / workH, 0.04));
      const dx = (clientX - startX) / rect.width;
      const dy = (clientY - startY) / rect.height;

      if (mode === 'move') {
        box.x = clamp(startBox.x + dx, 0, 1 - startBox.w);
        box.y = clamp(startBox.y + dy, 0, 1 - startBox.h);
      } else if (mode === 'new') {
        if (Math.hypot(clientX - startX, clientY - startY) < 6) return;
        const curX = clamp((clientX - rect.left) / rect.width, 0, 1);
        const curY = clamp((clientY - rect.top) / rect.height, 0, 1);
        let nx = Math.min(anchorX, curX);
        let ny = Math.min(anchorY, curY);
        let nw = Math.max(minW, Math.abs(curX - anchorX));
        let nh = Math.max(minH, Math.abs(curY - anchorY));
        if (nx + nw > 1) nx = Math.max(0, 1 - nw);
        if (ny + nh > 1) ny = Math.max(0, 1 - nh);
        box = { x: nx, y: ny, w: Math.min(1, nw), h: Math.min(1, nh) };
      } else {
        const right = startBox.x + startBox.w;
        const bottom = startBox.y + startBox.h;
        let nx = startBox.x, ny = startBox.y, nw = startBox.w, nh = startBox.h;
        if (mode.includes('w')) {
          nx = clamp(startBox.x + dx, 0, right - minW);
          nw = right - nx;
        }
        if (mode.includes('e')) {
          nw = clamp(right + dx, startBox.x + minW, 1) - startBox.x;
        }
        if (mode.includes('n')) {
          ny = clamp(startBox.y + dy, 0, bottom - minH);
          nh = bottom - ny;
        }
        if (mode.includes('s')) {
          nh = clamp(bottom + dy, startBox.y + minH, 1) - startBox.y;
        }
        box = { x: nx, y: ny, w: nw, h: nh };
      }
      updateBoxUi();
    };

    const startDragAt = (id, targetEl, clientX, clientY) => {
      if (activeDrag) return;
      const rect = wrap.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const target = targetEl && targetEl.closest ? targetEl.closest('[data-mode]') : null;
      const mode = target ? target.dataset.mode : 'new';
      activeDrag = {
        pointerId: id,
        mode,
        rect,
        startX: clientX,
        startY: clientY,
        startBox: { ...box },
        anchorX: clamp((clientX - rect.left) / rect.width, 0, 1),
        anchorY: clamp((clientY - rect.top) / rect.height, 0, 1)
      };
    };

    const onPointerMove = e => {
      if (!activeDrag || e.pointerId !== activeDrag.pointerId) return;
      e.preventDefault();
      moveDragAt(e.clientX, e.clientY);
    };

    const endDrag = e => {
      if (!activeDrag || (e && e.pointerId !== activeDrag.pointerId)) return;
      activeDrag = null;
    };

    const supportsPointer = typeof window !== 'undefined' && 'PointerEvent' in window;
    const onWrapTouchStart = e => {
      if (!e.touches || !e.touches.length) return;
      if (e.cancelable) e.preventDefault();
      if (!supportsPointer) {
        const t = e.touches[0];
        startDragAt(t.identifier, e.target, t.clientX, t.clientY);
      }
    };
    const onWinTouchMove = e => {
      if (!activeDrag) return;
      if (e.cancelable) e.preventDefault();
      if (!supportsPointer && e.touches) {
        const t = Array.from(e.touches).find(x => x.identifier === activeDrag.pointerId);
        if (t) moveDragAt(t.clientX, t.clientY);
      }
    };
    const onWinTouchEnd = e => {
      if (!supportsPointer && activeDrag && e.changedTouches) {
        const ended = Array.from(e.changedTouches).some(x => x.identifier === activeDrag.pointerId);
        if (ended) activeDrag = null;
      }
    };

    if (supportsPointer) {
      wrap.addEventListener('pointerdown', e => {
        if (e.button !== undefined && e.button !== 0) return;
        if (activeDrag) return;
        e.preventDefault();
        try { wrap.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        startDragAt(e.pointerId, e.target, e.clientX, e.clientY);
      });
    }
    wrap.addEventListener('touchstart', onWrapTouchStart, { passive: false });

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(null);
      }
    };
    const onResize = () => fitCanvasDisplay();

    if (supportsPointer) {
      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', endDrag);
      window.addEventListener('pointercancel', endDrag);
    }
    window.addEventListener('touchmove', onWinTouchMove, { passive: false });
    window.addEventListener('touchend', onWinTouchEnd);
    window.addEventListener('touchcancel', onWinTouchEnd);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);

    const finish = result => {
      if (settled) return;
      settled = true;
      activeDrag = null;
      if (supportsPointer) {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', endDrag);
        window.removeEventListener('pointercancel', endDrag);
      }
      window.removeEventListener('touchmove', onWinTouchMove);
      window.removeEventListener('touchend', onWinTouchEnd);
      window.removeEventListener('touchcancel', onWinTouchEnd);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      try { canvas.width = 0; canvas.height = 0; } catch { /* 忽略 */ }
      mask._cancelCrop = null;
      mask.remove();
      resolve(result);
    };
    mask._cancelCrop = () => finish(null);

    mask.addEventListener('click', e => { if (e.target === mask) finish(null); });
    mask.querySelector('#crop-cancel').addEventListener('click', () => finish(null));
    mask.querySelector('#crop-rot-l').addEventListener('click', () => {
      rotation = (rotation + 270) % 360;
      renderWorkCanvas('full');
    });
    mask.querySelector('#crop-rot-r').addEventListener('click', () => {
      rotation = (rotation + 90) % 360;
      renderWorkCanvas('full');
    });
    mask.querySelector('#crop-full').addEventListener('click', () => {
      box = { x: 0, y: 0, w: 1, h: 1 };
      updateBoxUi();
    });
    if (restoreBtn) {
      restoreBtn.addEventListener('click', () => {
        restoredToOrig = true;
        restoreBtn.classList.add('hidden');
        loadFileIntoCropper(origFile, 'full');
        toast('已恢复原图，可重新框选或点击「应用裁剪」保存');
      });
    }

    applyBtn.addEventListener('click', async () => {
      if (!workW || !workH) return;
      applyBtn.disabled = true;
      try {
        const isFullBox = box.x <= 0.002 && box.y <= 0.002 && box.w >= 0.996 && box.h >= 0.996;
        // 还原原图后未旋转且保持全图时，直接无损恢复原始文件
        if (restoredToOrig && rotation === 0 && isFullBox) {
          finish({ file: origFile, restored: true });
          return;
        }
        const sx = Math.max(0, Math.round(box.x * workW));
        const sy = Math.max(0, Math.round(box.y * workH));
        const sw = Math.max(1, Math.min(workW - sx, Math.round(box.w * workW)));
        const sh = Math.max(1, Math.min(workH - sy, Math.round(box.h * workH)));
        const outCanvas = document.createElement('canvas');
        outCanvas.width = sw;
        outCanvas.height = sh;
        const outCtx = outCanvas.getContext('2d');
        outCtx.fillStyle = '#ffffff';
        outCtx.fillRect(0, 0, sw, sh);
        outCtx.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);

        const blob = await new Promise((res, rej) => {
          if (typeof outCanvas.toBlob === 'function') {
            outCanvas.toBlob(b => (b ? res(b) : rej(new Error('导出裁剪图片失败'))), 'image/jpeg', 0.92);
          } else {
            try { res(dataUrlToBlob(outCanvas.toDataURL('image/jpeg', 0.92))); } catch (err) { rej(err); }
          }
        });
        outCanvas.width = 0;
        outCanvas.height = 0;
        const baseName = ((currentSourceFile && currentSourceFile.name) || 'image').replace(/\.[^.]+$/, '');
        const croppedFile = makeImageFile(blob, `${baseName}.jpg`, 'image/jpeg');
        finish({ file: croppedFile, restored: false });
      } catch (err) {
        toast((err && err.message) || '裁剪失败，请重试', false);
        applyBtn.disabled = false;
      }
    });

    loadFileIntoCropper(file, 'inset');
  });
}

/* ---------- 独立手写画板弹窗（适配平板手写笔 / 触屏 / 鼠标，支持直接写过程并提交） ---------- */
function closeDrawingBoard() {
  document.querySelectorAll('.draw-mask').forEach(m => {
    if (typeof m._closeBoard === 'function') {
      const fn = m._closeBoard;
      m._closeBoard = null;
      try { fn(); } catch { /* 忽略 */ }
    } else {
      m.remove();
    }
  });
}

function openDrawingBoard(opts) {
  closeDrawingBoard();
  const title = (opts && opts.title) || '手写画板';
  const problem = (opts && opts.problem) || null;
  const statementUrl = (opts && opts.statementUrl) || '';
  const existingCount = Math.max(0, parseInt((opts && opts.existingCount) || 0, 10) || 0);
  const draft = (opts && opts.draft) || null;
  const onDraftChange = opts && typeof opts.onDraftChange === 'function' ? opts.onDraftChange : null;

  const isPortraitViewport = window.innerHeight > window.innerWidth * 1.05;
  const boardW = (draft && draft.boardW) || (isPortraitViewport ? 1080 : 1600);
  const boardH = (draft && draft.boardH) || (isPortraitViewport ? 1350 : 1080);

  return new Promise(resolve => {
    const mask = document.createElement('div');
    mask.className = 'draw-mask';
    const directLabel = existingCount > 0 ? `一并提交（共 ${existingCount + 1} 张）` : '直接提交';
    const probTitle = problem
      ? `${problem.letter ? `${problem.letter}. ` : ''}${problem.title || '题目'}`
      : title.replace(/^手写画板\s*·\s*/, '');
    const probType = problem && problem.typeName ? problem.typeName : '';
    mask.innerHTML = `
      <div class="draw-modal" role="dialog" aria-modal="true" aria-label="手写画板">
        <div class="draw-head">
          <div class="draw-title-wrap">
            <h2>${esc(title)}</h2>
            <span class="draw-hint">支持手写笔、触屏或鼠标书写，提交自动导出高清白底图</span>
          </div>
          <div class="draw-head-ops">
            <button type="button" class="btn ghost sm" id="draw-toggle-stmt">隐藏题目</button>
            <button type="button" class="btn ghost sm" id="draw-close">暂存关闭</button>
          </div>
        </div>
        <div class="draw-toolbar">
          <div class="draw-group">
            <button type="button" class="draw-tool active" id="draw-tool-pen" data-tool="pen">画笔</button>
            <button type="button" class="draw-tool" id="draw-tool-eraser" data-tool="eraser">橡皮</button>
          </div>
          <div class="draw-group draw-colors" aria-label="画笔颜色">
            <button type="button" class="draw-color active" data-color="#111827" style="background:#111827" title="黑色"></button>
            <button type="button" class="draw-color" data-color="#1d4ed8" style="background:#1d4ed8" title="蓝色"></button>
            <button type="button" class="draw-color" data-color="#dc2626" style="background:#dc2626" title="红色"></button>
          </div>
          <div class="draw-group draw-size-control" aria-label="画笔与橡皮大小">
            <span class="draw-size-label" id="draw-size-label">画笔</span>
            <input type="range" class="draw-size-range" id="draw-size-range" min="2" max="40" step="1" value="6" aria-label="调整画笔或橡皮大小">
            <span class="draw-size-preview" title="当前大小预览"><i class="draw-size-dot" id="draw-size-dot"></i></span>
            <span class="draw-size-val" id="draw-size-val">6px</span>
          </div>
          <div class="draw-group">
            <button type="button" class="draw-tool" id="draw-grid-btn" title="切换辅助方格底纹（仅辅助对齐，导出仍为纯白底）">方格纸</button>
            <button type="button" class="draw-tool draw-pen-only" id="draw-pen-only" title="仅响应手写笔输入，防止手掌误触">仅手写笔</button>
          </div>
          <div class="draw-group draw-spacer-left">
            <button type="button" class="draw-tool" id="draw-undo" disabled>撤销</button>
            <button type="button" class="draw-tool" id="draw-redo" disabled>重做</button>
            <button type="button" class="draw-tool danger" id="draw-clear" disabled>清空</button>
          </div>
        </div>
        <div class="draw-body">
          <aside class="draw-problem-pane" id="draw-stmt-wrap" aria-label="对应题目">
            <div class="draw-problem-head">
              <div class="draw-problem-title">${esc(probTitle)}</div>
              ${probType ? `<span class="chip upcoming">${esc(probType)}</span>` : ''}
            </div>
            <div class="draw-problem-body">
              ${statementUrl
                ? `<img class="draw-stmt-img" id="draw-stmt-img" src="${esc(statementUrl)}" alt="题面图片" title="点击放大/还原题面"><div class="draw-stmt-tip">点击题面图片可放大查看</div>`
                : '<div class="draw-stmt-empty">本题未上传题面图片</div>'}
            </div>
          </aside>
          <div class="draw-canvas-pane">
            <div class="draw-stage" id="draw-stage">
              <div class="draw-paper" id="draw-paper">
                <canvas class="draw-canvas" id="draw-canvas"></canvas>
              </div>
            </div>
          </div>
        </div>
        <div class="draw-foot">
          <span class="draw-status" id="draw-status">可在画板上直接写解题步骤或最终答案</span>
          <div class="draw-foot-actions">
            <button type="button" class="btn ghost" id="draw-add">加入提交列表</button>
            <button type="button" class="btn" id="draw-submit">${esc(directLabel)}</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(mask);

    const stage = mask.querySelector('#draw-stage');
    const paper = mask.querySelector('#draw-paper');
    const canvas = mask.querySelector('#draw-canvas');
    const ctx = canvas.getContext('2d');
    const undoBtn = mask.querySelector('#draw-undo');
    const redoBtn = mask.querySelector('#draw-redo');
    const clearBtn = mask.querySelector('#draw-clear');
    const gridBtn = mask.querySelector('#draw-grid-btn');
    const penOnlyBtn = mask.querySelector('#draw-pen-only');
    const sizeLabelEl = mask.querySelector('#draw-size-label');
    const sizeRangeEl = mask.querySelector('#draw-size-range');
    const sizeDotEl = mask.querySelector('#draw-size-dot');
    const sizeValEl = mask.querySelector('#draw-size-val');
    const statusEl = mask.querySelector('#draw-status');
    const addBtn = mask.querySelector('#draw-add');
    const submitBtn = mask.querySelector('#draw-submit');
    const stmtToggleBtn = mask.querySelector('#draw-toggle-stmt');
    const stmtWrap = mask.querySelector('#draw-stmt-wrap');
    const stmtImgEl = mask.querySelector('#draw-stmt-img');

    canvas.width = boardW;
    canvas.height = boardH;

    let strokes = draft && Array.isArray(draft.strokes)
      ? draft.strokes.map(s => ({ ...s, points: s.points.map(pt => ({ ...pt })) }))
      : [];
    let redoStack = [];
    let clearedBackup = null;
    let tool = 'pen';
    let color = '#111827';
    let penWidth = 6;
    let eraserWidth = 48;
    let showGrid = false;
    let penOnly = false;
    let activePointerId = null;
    let currentStroke = null;
    let settled = false;

    const saveDraft = () => {
      if (!onDraftChange) return;
      if (!strokes.length) { onDraftChange(null); return; }
      onDraftChange({
        boardW,
        boardH,
        strokes: strokes.map(s => ({ ...s, points: s.points.map(pt => ({ ...pt })) }))
      });
    };

    const hasInk = () => strokes.some(s => s.tool === 'pen' && s.points.length > 0);

    const updateToolbarState = () => {
      undoBtn.disabled = strokes.length === 0 && !clearedBackup;
      redoBtn.disabled = redoStack.length === 0;
      clearBtn.disabled = strokes.length === 0;
      if (statusEl) {
        statusEl.textContent = strokes.length
          ? `已书写 ${strokes.length} 笔${penOnly ? ' · 仅手写笔模式已开启' : ''}`
          : `可在画板上直接写解题步骤或最终答案${penOnly ? ' · 仅手写笔模式已开启' : ''}`;
      }
    };

    const fitPaperDisplay = () => {
      const availW = Math.max(140, stage.clientWidth - 16);
      const availH = Math.max(120, stage.clientHeight - 16);
      const scale = Math.min(availW / boardW, availH / boardH);
      const dispW = Math.max(1, Math.round(boardW * scale));
      const dispH = Math.max(1, Math.round(boardH * scale));
      paper.style.width = dispW + 'px';
      paper.style.height = dispH + 'px';
      canvas.style.width = dispW + 'px';
      canvas.style.height = dispH + 'px';
    };

    const drawStroke = (targetCtx, stroke, isExport) => {
      const pts = stroke.points;
      if (!pts || !pts.length) return;
      targetCtx.save();
      targetCtx.lineCap = 'round';
      targetCtx.lineJoin = 'round';
      const w = stroke.width;
      if (stroke.tool === 'eraser') {
        if (isExport) {
          targetCtx.globalCompositeOperation = 'source-over';
          targetCtx.strokeStyle = '#ffffff';
          targetCtx.fillStyle = '#ffffff';
        } else {
          // 屏幕绘制使用透明擦除，确保下方可选的方格底纹不被白块遮挡
          targetCtx.globalCompositeOperation = 'destination-out';
          targetCtx.strokeStyle = 'rgba(0,0,0,1)';
          targetCtx.fillStyle = 'rgba(0,0,0,1)';
        }
      } else {
        targetCtx.globalCompositeOperation = 'source-over';
        targetCtx.strokeStyle = stroke.color;
        targetCtx.fillStyle = stroke.color;
      }
      targetCtx.lineWidth = w;
      if (pts.length === 1) {
        targetCtx.beginPath();
        targetCtx.arc(pts[0].x, pts[0].y, w / 2, 0, Math.PI * 2);
        targetCtx.fill();
        targetCtx.restore();
        return;
      }
      targetCtx.beginPath();
      targetCtx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length - 1; i++) {
        const midX = (pts[i].x + pts[i + 1].x) / 2;
        const midY = (pts[i].y + pts[i + 1].y) / 2;
        targetCtx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
      }
      const last = pts[pts.length - 1];
      targetCtx.lineTo(last.x, last.y);
      targetCtx.stroke();
      targetCtx.restore();
    };

    const redrawAll = () => {
      ctx.clearRect(0, 0, boardW, boardH);
      for (const s of strokes) drawStroke(ctx, s, false);
      if (currentStroke) drawStroke(ctx, currentStroke, false);
    };

    const pointFromCoords = (clientX, clientY) => {
      const rect = canvas.getBoundingClientRect();
      return {
        x: ((clientX - rect.left) / Math.max(1, rect.width)) * boardW,
        y: ((clientY - rect.top) / Math.max(1, rect.height)) * boardH
      };
    };

    const shouldIgnorePointer = e => {
      if (e.pointerType === 'pen' && penOnlyBtn) {
        penOnlyBtn.style.display = 'inline-block';
      }
      if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return true;
      if (penOnly && e.pointerType === 'touch') return true;
      if (e.pointerType === 'touch') {
        if (e.isPrimary === false) return true;
        // 仅过滤明显手掌大面积误触（>85px），避免拦截部分安卓机型正常指尖触控
        if ((e.width && e.width > 85) || (e.height && e.height > 85)) return true;
      }
      return false;
    };

    const beginStrokeAt = (id, clientX, clientY) => {
      activePointerId = id;
      clearedBackup = null;
      redoStack = [];
      const pt = pointFromCoords(clientX, clientY);
      currentStroke = { tool, color, width: tool === 'eraser' ? eraserWidth : penWidth, points: [pt] };
      drawStroke(ctx, currentStroke, false);
      updateToolbarState();
    };

    const appendPoints = coordsList => {
      if (!currentStroke) return;
      let added = false;
      for (const c of coordsList) {
        const pt = pointFromCoords(c.clientX, c.clientY);
        const prev = currentStroke.points[currentStroke.points.length - 1];
        if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 1.2) {
          currentStroke.points.push(pt);
          added = true;
        }
      }
      if (added) redrawAll();
    };

    const finishStrokeById = id => {
      if (activePointerId === null || (id !== null && id !== activePointerId)) return;
      activePointerId = null;
      if (currentStroke) {
        strokes.push(currentStroke);
        currentStroke = null;
        redrawAll();
        saveDraft();
        updateToolbarState();
      }
    };

    const supportsPointer = typeof window !== 'undefined' && 'PointerEvent' in window;
    if (supportsPointer) {
      canvas.addEventListener('pointerdown', e => {
        if (activePointerId !== null || shouldIgnorePointer(e)) return;
        e.preventDefault();
        try { canvas.setPointerCapture(e.pointerId); } catch { /* 忽略 */ }
        beginStrokeAt(e.pointerId, e.clientX, e.clientY);
      });
    }

    const onPointerMove = e => {
      if (activePointerId === null || e.pointerId !== activePointerId || !currentStroke) return;
      e.preventDefault();
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [e];
      const list = events && events.length ? events : [e];
      appendPoints(list);
    };

    const endStroke = e => {
      finishStrokeById(e ? e.pointerId : null);
    };

    // 阻止 iOS Safari 触屏书写时的页面回弹滚动与长按放大镜；在无 PointerEvent 的老设备上自动回退触控绘制
    const onCanvasTouchStart = e => {
      if (e.cancelable) e.preventDefault();
      if (!supportsPointer && activePointerId === null && e.touches && e.touches.length) {
        const t = e.touches[0];
        beginStrokeAt(t.identifier, t.clientX, t.clientY);
      }
    };
    const onCanvasTouchMove = e => {
      if (e.cancelable) e.preventDefault();
      if (!supportsPointer && activePointerId !== null && e.touches) {
        const t = Array.from(e.touches).find(x => x.identifier === activePointerId);
        if (t) appendPoints([t]);
      }
    };
    const onCanvasTouchEnd = e => {
      if (!supportsPointer && activePointerId !== null && e.changedTouches) {
        const ended = Array.from(e.changedTouches).find(x => x.identifier === activePointerId);
        if (ended) finishStrokeById(ended.identifier);
      }
    };
    canvas.addEventListener('touchstart', onCanvasTouchStart, { passive: false });
    canvas.addEventListener('touchmove', onCanvasTouchMove, { passive: false });
    canvas.addEventListener('touchend', onCanvasTouchEnd);
    canvas.addEventListener('touchcancel', onCanvasTouchEnd);

    const doUndo = () => {
      if (strokes.length > 0) {
        redoStack.push(strokes.pop());
      } else if (clearedBackup) {
        strokes = clearedBackup;
        clearedBackup = null;
      } else {
        return;
      }
      redrawAll();
      saveDraft();
      updateToolbarState();
    };

    const doRedo = () => {
      if (!redoStack.length) return;
      strokes.push(redoStack.pop());
      redrawAll();
      saveDraft();
      updateToolbarState();
    };

    const doClear = () => {
      if (!strokes.length) return;
      clearedBackup = strokes;
      strokes = [];
      redoStack = [];
      redrawAll();
      saveDraft();
      updateToolbarState();
      toast('已清空画板（点「撤销」可恢复）');
    };

    const onKeyDown = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(null);
        return;
      }
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) doRedo();
        else doUndo();
      } else if (mod && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        doRedo();
      }
    };
    const onResize = () => fitPaperDisplay();
    let stageObserver = null;
    if (typeof ResizeObserver === 'function') {
      stageObserver = new ResizeObserver(() => fitPaperDisplay());
      stageObserver.observe(stage);
    }

    if (supportsPointer) {
      window.addEventListener('pointermove', onPointerMove, { passive: false });
      window.addEventListener('pointerup', endStroke);
      window.addEventListener('pointercancel', endStroke);
    }
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onResize);

    const finish = result => {
      if (settled) return;
      settled = true;
      if (stageObserver) { stageObserver.disconnect(); stageObserver = null; }
      if (supportsPointer) {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', endStroke);
        window.removeEventListener('pointercancel', endStroke);
      }
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      try { canvas.width = 0; canvas.height = 0; } catch { /* 忽略 */ }
      mask._closeBoard = null;
      mask.remove();
      resolve(result);
    };
    mask._closeBoard = () => { saveDraft(); finish(null); };

    // 同步大小滑块：画笔（2~40px）与橡皮（10~160px）各自记住上次设置
    const syncSizeSlider = () => {
      const isEraser = tool === 'eraser';
      const min = isEraser ? 10 : 2;
      const max = isEraser ? 160 : 40;
      const step = isEraser ? 2 : 1;
      const val = isEraser ? eraserWidth : penWidth;
      sizeLabelEl.textContent = isEraser ? '橡皮' : '画笔';
      sizeRangeEl.min = String(min);
      sizeRangeEl.max = String(max);
      sizeRangeEl.step = String(step);
      sizeRangeEl.value = String(val);
      sizeValEl.textContent = `${val}px`;
      const ratio = (val - min) / Math.max(1, max - min);
      const dotPx = Math.round(4 + ratio * 18);
      sizeDotEl.style.width = `${dotPx}px`;
      sizeDotEl.style.height = `${dotPx}px`;
      sizeDotEl.classList.toggle('eraser', isEraser);
      sizeDotEl.style.background = isEraser ? '#ffffff' : color;
    };

    // 工具栏事件绑定
    mask.querySelectorAll('[data-tool]').forEach(btn => {
      btn.addEventListener('click', () => {
        tool = btn.dataset.tool;
        mask.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b === btn));
        canvas.classList.toggle('eraser-cursor', tool === 'eraser');
        syncSizeSlider();
      });
    });
    mask.querySelectorAll('[data-color]').forEach(btn => {
      btn.addEventListener('click', () => {
        color = btn.dataset.color;
        tool = 'pen';
        mask.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('active', b === btn));
        mask.querySelector('#draw-tool-pen').classList.add('active');
        mask.querySelector('#draw-tool-eraser').classList.remove('active');
        canvas.classList.remove('eraser-cursor');
        syncSizeSlider();
      });
    });
    const onSizeChange = () => {
      const val = parseFloat(sizeRangeEl.value);
      if (!Number.isFinite(val)) return;
      if (tool === 'eraser') eraserWidth = val;
      else penWidth = val;
      syncSizeSlider();
    };
    sizeRangeEl.addEventListener('input', onSizeChange);
    sizeRangeEl.addEventListener('change', onSizeChange);
    syncSizeSlider();
    gridBtn.addEventListener('click', () => {
      showGrid = !showGrid;
      gridBtn.classList.toggle('active', showGrid);
      paper.classList.toggle('with-grid', showGrid);
    });
    if (penOnlyBtn) {
      penOnlyBtn.addEventListener('click', () => {
        penOnly = !penOnly;
        penOnlyBtn.classList.toggle('active', penOnly);
        updateToolbarState();
      });
    }
    undoBtn.addEventListener('click', doUndo);
    redoBtn.addEventListener('click', doRedo);
    clearBtn.addEventListener('click', doClear);
    mask.querySelector('#draw-close').addEventListener('click', () => { saveDraft(); finish(null); });

    if (stmtToggleBtn && stmtWrap) {
      stmtToggleBtn.addEventListener('click', () => {
        const hidden = stmtWrap.classList.toggle('hidden');
        stmtToggleBtn.textContent = hidden ? '显示题目' : '隐藏题目';
        requestAnimationFrame(fitPaperDisplay);
      });
    }
    if (stmtImgEl) {
      stmtImgEl.addEventListener('click', () => {
        stmtImgEl.classList.toggle('zoomed');
      });
    }

    const exportDrawingFile = async action => {
      if (!hasInk()) {
        toast('画板还是空白的，请先写下答案或解题步骤', false);
        return;
      }
      addBtn.disabled = true;
      submitBtn.disabled = true;
      try {
        const outCanvas = document.createElement('canvas');
        outCanvas.width = boardW;
        outCanvas.height = boardH;
        const outCtx = outCanvas.getContext('2d');
        outCtx.fillStyle = '#ffffff';
        outCtx.fillRect(0, 0, boardW, boardH);
        for (const s of strokes) drawStroke(outCtx, s, true);
        const blob = await new Promise((res, rej) => {
          if (typeof outCanvas.toBlob === 'function') {
            outCanvas.toBlob(b => (b ? res(b) : rej(new Error('导出画板图片失败'))), 'image/jpeg', 0.92);
          } else {
            try { res(dataUrlToBlob(outCanvas.toDataURL('image/jpeg', 0.92))); } catch (err) { rej(err); }
          }
        });
        outCanvas.width = 0;
        outCanvas.height = 0;
        const file = makeImageFile(blob, '手写画板.jpg', 'image/jpeg');
        finish({ action, file });
      } catch (err) {
        toast((err && err.message) || '导出画板失败，请重试', false);
        addBtn.disabled = false;
        submitBtn.disabled = false;
      }
    };

    addBtn.addEventListener('click', () => exportDrawingFile('add'));
    submitBtn.addEventListener('click', () => exportDrawingFile('submit'));

    // 首次布局与恢复草稿绘制
    requestAnimationFrame(() => {
      fitPaperDisplay();
      redrawAll();
      updateToolbarState();
    });
  });
}

/* ---------- 赛后排行榜提交查看弹窗（参考 Codeforces：点击榜单成绩格 / 选手名查看他人提交） ---------- */
function openBoardSubmissionsModal(opts) {
  const contest = opts && opts.contest;
  const sb = opts && opts.scoreboard;
  if (!contest || !sb) return;
  const adminMode = Boolean(opts && opts.adminMode);
  let curUserId = opts && opts.userId ? String(opts.userId) : '';
  let curProbId = opts && opts.problemId ? String(opts.problemId) : '';
  let curVerdict = opts && opts.verdict ? String(opts.verdict) : '';
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };

  const userOptions = (sb.rows || []).map(r =>
    `<option value="${r.userId}" ${String(r.userId) === curUserId ? 'selected' : ''}>#${r.rank} ${esc(r.username)}</option>`
  ).join('');
  const probOptions = (sb.problems || []).map(p =>
    `<option value="${p.id}" ${String(p.id) === curProbId ? 'selected' : ''}>${esc(p.letter)}. ${esc(p.title || '题目')}</option>`
  ).join('');

  let reqSeq = 0;
  let onKeyDown = null;

  const mask = openModal(`
    <div class="sv-head">
      <div>
        <h2 id="sv-title">提交详情</h2>
        <div class="sv-sub" id="sv-count">加载中…</div>
      </div>
      <div style="display:inline-flex;gap:8px;align-items:center;flex-shrink:0">
        <a class="btn ghost sm hidden" id="sv-profile-link" href="#">个人主页 →</a>
        <button type="button" class="btn ghost sm" id="sv-close-top">关闭</button>
      </div>
    </div>
    <div class="sv-filters">
      <select id="sv-user" aria-label="按选手筛选">
        <option value="">全部选手</option>
        ${userOptions}
      </select>
      <select id="sv-prob" aria-label="按题目筛选">
        <option value="">全部题目</option>
        ${probOptions}
      </select>
      <select id="sv-verdict" aria-label="按结果筛选">
        <option value="">全部结果</option>
        <option value="AC" ${curVerdict === 'AC' ? 'selected' : ''}>Accept</option>
        <option value="WA" ${curVerdict === 'WA' ? 'selected' : ''}>Wrong Answer</option>
        <option value="pending" ${curVerdict === 'pending' ? 'selected' : ''}>Pending...</option>
        <option value="error" ${curVerdict === 'error' ? 'selected' : ''}>判题异常</option>
      </select>
      <button type="button" class="btn ghost sm" id="sv-refresh">刷新</button>
    </div>
    <div class="sv-list" id="sv-list"><div class="empty-tip">正在加载提交记录…</div></div>
    <div class="actions">
      <button type="button" class="btn ghost" id="sv-close">关闭</button>
    </div>
  `, {
    onClose: () => {
      if (onKeyDown) {
        window.removeEventListener('keydown', onKeyDown);
        onKeyDown = null;
      }
    }
  });
  const modalBox = mask.querySelector('.modal');
  if (modalBox) modalBox.classList.add('sub-viewer-modal');

  onKeyDown = e => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeModal();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  const titleEl = mask.querySelector('#sv-title');
  const countEl = mask.querySelector('#sv-count');
  const listEl = mask.querySelector('#sv-list');
  const userSel = mask.querySelector('#sv-user');
  const probSel = mask.querySelector('#sv-prob');
  const verdictSel = mask.querySelector('#sv-verdict');

  const updateTitle = () => {
    const u = curUserId ? (sb.rows || []).find(r => String(r.userId) === curUserId) : null;
    const p = curProbId ? (sb.problems || []).find(x => String(x.id) === curProbId) : null;
    if (u && p) titleEl.textContent = `${u.username} · ${p.letter}. ${p.title || '题目'}`;
    else if (u) titleEl.textContent = `${u.username} 的全部提交`;
    else if (p) titleEl.textContent = `${p.letter}. ${p.title || '题目'} · 全部提交`;
    else titleEl.textContent = `${contest.name || '本场'} · 全部提交`;
    const profLink = mask.querySelector('#sv-profile-link');
    if (profLink) {
      if (u && u.accountId) {
        profLink.href = `profile.html?id=${encodeURIComponent(u.accountId)}`;
        profLink.classList.remove('hidden');
      } else {
        profLink.classList.add('hidden');
      }
    }
  };

  const fmtRelTime = submitMs => {
    if (!contest.start_time || !submitMs) return '';
    const mins = Math.max(0, Math.floor((submitMs - contest.start_time) / 60000));
    return `+${Math.floor(mins / 60)}:${pad2(mins % 60)}`;
  };

  const loadList = async () => {
    const seq = ++reqSeq;
    updateTitle();
    countEl.textContent = '加载中…';
    listEl.innerHTML = '<div class="empty-tip">正在加载提交记录…</div>';
    try {
      const q = new URLSearchParams();
      if (adminMode) q.set('contest_id', String(contest.id));
      if (curUserId) q.set('user_id', curUserId);
      if (curProbId) q.set('problem_id', curProbId);
      if (curVerdict) q.set('verdict', curVerdict);
      const qs = q.toString();
      const subs = adminMode
        ? await API.aget('/api/admin/submissions' + (qs ? '?' + qs : ''))
        : await API.get(`/api/public/contests/${encodeURIComponent(contest.id)}/submissions${qs ? '?' + qs : ''}`);
      if (seq !== reqSeq || !document.body.contains(mask)) return;

      const isSingleCell = Boolean(curUserId && curProbId);
      countEl.textContent = `共 ${subs.length} 条提交${isSingleCell ? '（按提交时间先后排列）' : '（按提交时间倒序）'}`;
      if (!subs.length) {
        listEl.innerHTML = '<div class="empty-tip">暂无符合条件的提交记录</div>';
        return;
      }

      listEl.innerHTML = subs.map((s, idx) => {
        const imgs = submissionImages(s);
        const rel = fmtRelTime(s.submit_time);
        const tag = isSingleCell ? `第 ${idx + 1} 次` : `#${s.id}`;
        const imgsHtml = imgs.length
          ? `<div class="sub-imgs">${imgs.map((f, i) => {
              const rawUrl = `/api/files/submissions/${encodeURIComponent(f)}`;
              const imgUrl = adminMode ? tokenUrlAdmin(rawUrl) : rawUrl;
              return `
                <div class="sub-img-wrap">
                  ${imgs.length > 1 ? `<span class="sub-img-idx">${i + 1}/${imgs.length}</span>` : ''}
                  <img class="img" src="${imgUrl}" alt="提交图片 ${i + 1}" title="点击放大/还原">
                  <a class="sv-img-open" href="${imgUrl}" target="_blank" rel="noopener">原图</a>
                </div>`;
            }).join('')}</div>`
          : '';
        return `
          <div class="sub-card sv-card">
            <div class="head">
              <span class="sv-seq">${esc(tag)}</span>
              <b>${esc(s.username || `选手#${s.user_id}`)}</b>
              <span>${esc(s.letter)}. ${esc(s.title) || ''}（${typeName[s.type] || esc(s.type)}）</span>
              <span>${verdictChip(s.verdict)}${s.judged_by === 'admin' ? '<span class="chip upcoming">管理员</span>' : ''}</span>
              <span>${fmtDate(s.submit_time)}${rel ? `（${rel}）` : ''}</span>
              ${imgs.length > 1 ? `<span>共 ${imgs.length} 张图</span>` : ''}
            </div>
            ${s.answer_text ? `<div class="sv-answer-text">作答内容：<b>${esc(s.answer_text)}</b></div>` : ''}
            ${imgsHtml}
            ${s.judge_reason ? `<div class="reason">判题评语：${esc(s.judge_reason)}</div>` : ''}
          </div>`;
      }).join('');

      listEl.querySelectorAll('.img').forEach(img => {
        img.addEventListener('click', () => {
          const zoomed = img.dataset.zoomed === '1';
          img.dataset.zoomed = zoomed ? '0' : '1';
          img.style.maxWidth = zoomed ? '320px' : '100%';
          img.style.maxHeight = zoomed ? '220px' : 'none';
          img.style.cursor = zoomed ? 'zoom-in' : 'zoom-out';
        });
      });
    } catch (err) {
      if (seq !== reqSeq || !document.body.contains(mask)) return;
      countEl.textContent = '加载失败';
      listEl.innerHTML = `<div class="empty-tip">加载失败：${esc((err && err.message) || '请稍后重试')}</div>`;
    }
  };

  userSel.addEventListener('change', () => { curUserId = userSel.value; loadList(); });
  probSel.addEventListener('change', () => { curProbId = probSel.value; loadList(); });
  verdictSel.addEventListener('change', () => { curVerdict = verdictSel.value; loadList(); });
  mask.querySelector('#sv-refresh').addEventListener('click', loadList);
  mask.querySelector('#sv-close').addEventListener('click', closeModal);
  mask.querySelector('#sv-close-top').addEventListener('click', closeModal);

  loadList();
}

/* ---------- 排行榜关注列表（按比赛隔离存储于 localStorage） ---------- */
const BoardFollow = {
  _key(contestId) {
    return `acmath_follows_${contestId || 'default'}`;
  },
  list(contestId) {
    try {
      const raw = storageGet(this._key(contestId));
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && x.trim()) : [];
    } catch { return []; }
  },
  _save(contestId, arr) {
    storageSet(this._key(contestId), JSON.stringify(arr));
  },
  has(contestId, username) {
    const norm = String(username || '').trim().toLowerCase();
    if (!norm) return false;
    return this.list(contestId).some(x => x.toLowerCase() === norm);
  },
  add(contestId, username) {
    const clean = String(username || '').trim();
    if (!clean) return false;
    const cur = this.list(contestId);
    if (cur.some(x => x.toLowerCase() === clean.toLowerCase())) return false;
    cur.push(clean);
    this._save(contestId, cur);
    return true;
  },
  remove(contestId, username) {
    const norm = String(username || '').trim().toLowerCase();
    const cur = this.list(contestId);
    const next = cur.filter(x => x.toLowerCase() !== norm);
    if (next.length === cur.length) return false;
    this._save(contestId, next);
    return true;
  },
  toggle(contestId, username) {
    if (this.has(contestId, username)) {
      this.remove(contestId, username);
      return false;
    }
    this.add(contestId, username);
    return true;
  },
  clear(contestId) {
    this._save(contestId, []);
  },
  // 进入比赛时默认关注自己（按比赛+选手隔离记录，手动取消后刷新不会强行加回）
  ensureDefaultSelf(contestId, username, userId) {
    const clean = String(username || '').trim();
    if (!contestId || !clean) return false;
    const initKey = `acmath_follow_self_${contestId}_${userId || ''}_${clean.toLowerCase()}`;
    if (storageGet(initKey)) return false;
    this.add(contestId, clean);
    storageSet(initKey, '1');
    return true;
  },
  // 将榜单行拆分为：前 x 行（已关注选手，按原排名升序） + 其余未关注选手（按原排名升序）
  orderRows(contestId, rows) {
    const followedSet = new Set(this.list(contestId).map(x => x.toLowerCase()));
    const followed = [];
    const rest = [];
    for (const r of (rows || [])) {
      if (followedSet.has(String(r.username || '').trim().toLowerCase())) followed.push(r);
      else rest.push(r);
    }
    return { followed, rest, ordered: [...followed, ...rest], followedSet };
  },
  // 按输入文本匹配当前榜单选手（优先精确匹配，其次唯一子串匹配）
  resolveTarget(rows, rawInput) {
    const q = String(rawInput || '').trim();
    if (!q) return { error: '请输入要关注的选手用户名' };
    const low = q.toLowerCase();
    const exact = (rows || []).find(r => String(r.username || '').trim().toLowerCase() === low);
    if (exact) return { username: exact.username };
    const partials = (rows || []).filter(r => String(r.username || '').trim().toLowerCase().includes(low));
    if (partials.length === 1) return { username: partials[0].username };
    if (partials.length > 1) {
      const sample = partials.slice(0, 3).map(r => r.username).join('、');
      return { error: `匹配到多位选手（${sample}${partials.length > 3 ? ' 等' : ''}），请输入完整用户名` };
    }
    return { error: `当前榜单中未找到选手「${q}」` };
  },
  // 跨端自定义联想下拉（解决 iOS Safari / 微信等内置浏览器不支持 <datalist> 的问题）
  bindAutocomplete(inputEl, rows, contestId, onPick) {
    if (!inputEl || !inputEl.parentElement) return;
    const host = inputEl.parentElement;
    let menu = host.querySelector('.follow-suggest');
    if (!menu) {
      menu = document.createElement('div');
      menu.className = 'follow-suggest hidden';
      host.appendChild(menu);
    }
    const hide = () => menu.classList.add('hidden');
    const render = () => {
      const q = String(inputEl.value || '').trim().toLowerCase();
      if (!q) { hide(); return; }
      const followedSet = new Set(this.list(contestId).map(x => x.toLowerCase()));
      const matched = (rows || [])
        .filter(r => String(r.username || '').toLowerCase().includes(q))
        .slice(0, 8);
      if (!matched.length) { hide(); return; }
      menu.innerHTML = matched.map(r => {
        const done = followedSet.has(String(r.username || '').trim().toLowerCase());
        return `<button type="button" class="follow-suggest-item${done ? ' is-followed' : ''}" data-pick="${esc(r.username)}"><span class="fs-name">${esc(r.username)}</span><span class="fs-meta">#${r.rank} · ${done ? '已关注' : '关注'}</span></button>`;
      }).join('');
      menu.classList.remove('hidden');
    };
    inputEl.addEventListener('input', render);
    inputEl.addEventListener('focus', render);
    inputEl.addEventListener('blur', () => setTimeout(hide, 160));
    menu.addEventListener('mousedown', e => e.preventDefault());
    menu.addEventListener('click', e => {
      const btn = e.target.closest('[data-pick]');
      if (!btn) return;
      hide();
      if (typeof onPick === 'function') onPick(btn.dataset.pick);
    });
  }
};

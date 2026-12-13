'use strict';

// 前端版本号（页面底部展示，便于确认加载的是否为新版）
const AC_VERSION = '0.6.0';

/* ---------- 通用请求封装 ----------
 * 选手令牌与管理令牌分开存储，互不覆盖：
 * - API.*    选手端接口（acmath_token）
 * - API.a*   管理端接口（acmath_admin_token）
 * 401 时抛出的错误带 status 属性，页面据此自动跳回登录。
 */
const API = {
  token() { return localStorage.getItem('acmath_token'); },
  setToken(t) { localStorage.setItem('acmath_token', t); },
  clearToken() { localStorage.removeItem('acmath_token'); },
  adminToken() { return localStorage.getItem('acmath_admin_token'); },
  setAdminToken(t) { localStorage.setItem('acmath_admin_token', t); },
  clearAdminToken() { localStorage.removeItem('acmath_admin_token'); },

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
function tokenContestId() {
  const p = tokenPayload();
  return p && p.contest_id ? parseInt(p.contest_id, 10) : null;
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
function verdictChip(v) {
  const map = { AC: 'AC', WA: 'WA', pending: '判题中', error: '判题异常' };
  return `<span class="chip ${esc(v)}">${map[v] || esc(v)}</span>`;
}

/* ---------- 图片压缩（统一转 JPEG，控制体积） ---------- */
function fileToJpeg(file, maxDim = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('无法解析图片'));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = reader.result;
    };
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
  if (closable) {
    mask.addEventListener('click', e => { if (e.target === mask) closeModal(); });
  }
  document.body.appendChild(mask);
  return mask;
}
function closeModal() {
  document.querySelectorAll('.modal-mask').forEach(m => m.remove());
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

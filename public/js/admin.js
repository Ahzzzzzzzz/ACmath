'use strict';

const A = {
  contests: [],
  problems: [],
  users: [],
  accounts: [],
  subAdmins: [],
  subAdminGenList: [],
  scoreboard: null,
  publicUrl: null,
  socket: null,
  tab: 'contests',
  tabsBound: false,
  adminType: null,      // 'primary' | 'sub'
  isPrimary: false,
  adminLabel: ''
};

/* ================= 登录态与角色 ================= */
function clearSubAdminView() {
  A.subAdmins = [];
  A.subAdminGenList = [];
  const resEl = document.getElementById('sa-result');
  const opsEl = document.getElementById('sa-ops');
  const bodyEl = document.getElementById('subadmins-body');
  if (resEl) { resEl.textContent = ''; resEl.classList.add('hidden'); }
  if (opsEl) opsEl.classList.add('hidden');
  if (bodyEl) bodyEl.innerHTML = '';
}

function applyAdminRole(info) {
  const isPrimary = !!(info && (info.is_primary === true || info.admin_type === 'primary'));
  A.adminType = isPrimary ? 'primary' : 'sub';
  A.isPrimary = isPrimary;
  A.adminLabel = (info && info.label) ? String(info.label) : '';

  const subEl = document.getElementById('admin-subtitle');
  const badgeEl = document.getElementById('admin-role-badge');
  const tabBtn = document.getElementById('tab-btn-subadmins');
  const tabSec = document.getElementById('tab-subadmins');
  const fn = document.querySelector('.footer-note');

  if (isPrimary) {
    document.title = '主管理员后台 · ACmath';
    if (subEl) subEl.textContent = '主管理员后台';
    if (badgeEl) {
      badgeEl.textContent = '主管理员';
      badgeEl.className = 'role-badge primary';
    }
    if (tabBtn) tabBtn.classList.remove('hidden');
    if (fn) fn.textContent = `ACmath v${AC_VERSION} · 主管理员后台`;
  } else {
    document.title = '次管理员后台 · ACmath';
    if (subEl) subEl.textContent = '次管理员后台';
    if (badgeEl) {
      badgeEl.textContent = A.adminLabel ? `次管理员 · ${A.adminLabel}` : '次管理员';
      badgeEl.className = 'role-badge sub';
    }
    if (tabBtn) tabBtn.classList.add('hidden');
    if (tabSec) tabSec.classList.add('hidden');
    clearSubAdminView();
    if (fn) fn.textContent = `ACmath v${AC_VERSION} · 次管理员后台`;
  }
}

function showLogin() {
  if (A.socket) { try { A.socket.close(); } catch { /* 忽略 */ } A.socket = null; }
  A.adminType = null;
  A.isPrimary = false;
  A.adminLabel = '';
  clearSubAdminView();
  document.title = '管理后台 · ACmath';
  const subEl = document.getElementById('admin-subtitle');
  const badgeEl = document.getElementById('admin-role-badge');
  const tabBtn = document.getElementById('tab-btn-subadmins');
  const tabSec = document.getElementById('tab-subadmins');
  const logoutEl = document.getElementById('logout');
  const fn = document.querySelector('.footer-note');
  if (subEl) subEl.textContent = '管理后台';
  if (badgeEl) { badgeEl.textContent = ''; badgeEl.className = 'role-badge hidden'; }
  if (tabBtn) tabBtn.classList.add('hidden');
  if (tabSec) tabSec.classList.add('hidden');
  if (logoutEl) logoutEl.classList.add('hidden');
  if (fn) fn.textContent = `ACmath v${AC_VERSION} · 管理后台`;

  document.getElementById('dashboard').classList.add('hidden');
  document.getElementById('login-panel').classList.remove('hidden');
  const pwdEl = document.getElementById('admin-pwd');
  const btnEl = document.getElementById('admin-login-btn');
  if (pwdEl) pwdEl.value = '';
  if (btnEl) btnEl.disabled = false;
  setTimeout(() => pwdEl && pwdEl.focus(), 50);
}

// 统一错误处理：401 表示管理登录过期或次管理员密码被删除，自动回到登录页
function handleErr(err, fallback) {
  if (err && err.status === 401) {
    API.clearAdminToken();
    toast((err && err.message) || '管理员登录已过期，请重新登录', false);
    showLogin();
  } else {
    toast((err && err.message) || fallback || '操作失败', false);
  }
}

/* ================= 入口 ================= */
(async function init() {
  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION} · 管理后台`;
  document.getElementById('logout').addEventListener('click', e => {
    e.preventDefault();
    API.clearAdminToken();
    API.clearToken();
    showLogin();
  });
  document.getElementById('admin-login-btn').addEventListener('click', doLogin);
  document.getElementById('admin-pwd').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });

  if (API.adminToken()) {
    try {
      const me = await API.aget('/api/admin/me'); // 校验 token 并获取主/次管理员身份
      applyAdminRole(me);
      await loadContests(true);
      enterDashboard();
      return;
    } catch (err) {
      API.clearAdminToken();
    }
  }
  showLogin();
})();

async function doLogin() {
  const pwdEl = document.getElementById('admin-pwd');
  const pwd = pwdEl.value;
  const btn = document.getElementById('admin-login-btn');
  btn.disabled = true;
  try {
    const data = await API.post('/api/admin/login', { password: pwd });
    API.setAdminToken(data.token);
    pwdEl.value = '';
    applyAdminRole(data);
    document.getElementById('login-panel').classList.add('hidden');
    await loadContests(true);
    enterDashboard();
  } catch (err) {
    toast((err && err.message) || '登录失败', false);
  } finally {
    btn.disabled = false;
  }
}

function enterDashboard() {
  document.getElementById('dashboard').classList.remove('hidden');
  const logoutEl = document.getElementById('logout');
  if (logoutEl) logoutEl.classList.remove('hidden');
  bindTabs();
  connectSocket();
  loadTunnel();
  // 恢复上次的标签页（次管理员不可恢复到次管理员管理页）
  const saved = storageGet('acmath_admin_tab');
  const allowed = availableTabs();
  activateTab(allowed.includes(saved) ? saved : 'contests');
  renderAll();
}

/* ================= cpolar 公网地址 ================= */
async function loadTunnel(manual) {
  const statusEl = document.getElementById('t-status');
  const urlEl = document.getElementById('t-url');
  const metaEl = document.getElementById('t-meta');
  const copyBtn = document.getElementById('t-copy');
  if (!statusEl) return;
  try {
    const data = await API.aget('/api/admin/tunnel');
    if (data.running && data.publicUrl) {
      A.publicUrl = data.publicUrl;
      statusEl.className = 'tunnel-status online';
      statusEl.innerHTML = '<span class="dot"></span>公网已连通';
      urlEl.href = data.publicUrl;
      urlEl.textContent = data.publicUrl;
      urlEl.classList.remove('hidden');
      copyBtn.classList.remove('hidden');
      metaEl.textContent = `本机：${data.localUrl}`;
      if (manual) toast('已获取最新公网地址');
    } else {
      A.publicUrl = null;
      statusEl.className = 'tunnel-status offline';
      statusEl.innerHTML = '<span class="dot"></span>未检测到 cpolar 公网隧道';
      urlEl.classList.add('hidden');
      copyBtn.classList.add('hidden');
      metaEl.textContent = `本机：${data.localUrl}（启动 cpolar 后点刷新）`;
      if (manual) toast('未检测到运行中的 cpolar 隧道', false);
    }
  } catch (err) {
    if (err && err.status === 401) { handleErr(err); return; }
    A.publicUrl = null;
    statusEl.className = 'tunnel-status offline';
    statusEl.innerHTML = '<span class="dot"></span>公网地址检测失败';
    urlEl.classList.add('hidden');
    copyBtn.classList.add('hidden');
    if (manual) handleErr(err, '读取公网地址失败');
  }
}

document.getElementById('t-copy').addEventListener('click', async () => {
  if (!A.publicUrl) return;
  const ok = await copyText(A.publicUrl);
  toast(ok ? '已复制公网地址' : '复制失败，请手动长按地址复制', ok);
});
document.getElementById('t-refresh').addEventListener('click', () => loadTunnel(true));

/* ================= 通用 ================= */
function currentContestId() {
  const v = document.getElementById('contest-select').value;
  return v ? parseInt(v, 10) : null;
}

async function loadContests(silent) {
  A.contests = await API.aget('/api/admin/contests');
  const sel = document.getElementById('contest-select');
  // 优先恢复上次选中的比赛
  const prev = sel.value || storageGet('acmath_admin_contest');
  sel.innerHTML = A.contests.map(c =>
    `<option value="${c.id}">#${c.id} ${esc(c.name)}（${c.status === 'upcoming' ? '未开始' : c.status === 'running' ? '进行中' : '已结束'}）</option>`
  ).join('');
  if (prev && A.contests.some(c => String(c.id) === prev)) sel.value = prev;
  if (!silent) renderAll();
}

/* ================= 刷新后恢复上次所在标签页与所选比赛 ================= */
const BASE_ADMIN_TABS = ['contests', 'problems', 'users', 'accounts', 'board', 'judge', 'exceptions'];
function availableTabs() {
  return A.isPrimary ? [...BASE_ADMIN_TABS, 'subadmins'] : BASE_ADMIN_TABS;
}
function activateTab(tab) {
  const allowed = availableTabs();
  const target = allowed.includes(tab) ? tab : 'contests';
  A.tab = target;
  storageSet('acmath_admin_tab', target);
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === target));
  document.querySelectorAll('main section[id^="tab-"]').forEach(sec => {
    sec.classList.toggle('hidden', sec.id !== 'tab-' + target);
  });
}

function bindTabs() {
  if (A.tabsBound) return;
  A.tabsBound = true;
  document.querySelectorAll('.tabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      activateTab(btn.dataset.tab);
      renderTab();
    });
  });
}

async function renderAll() {
  await renderContests();
  await renderProblems();
  await renderUsers();
  await renderAccounts();
  await renderBoard();
  await renderJudge();
  await renderExceptions();
  if (A.isPrimary) await renderSubAdmins();
}

function renderTab() {
  if (A.tab === 'contests') renderContests();
  if (A.tab === 'problems') renderProblems();
  if (A.tab === 'users') renderUsers();
  if (A.tab === 'accounts') renderAccounts();
  if (A.tab === 'board') renderBoard();
  if (A.tab === 'judge') renderJudge();
  if (A.tab === 'exceptions') renderExceptions();
  if (A.tab === 'subadmins' && A.isPrimary) renderSubAdmins();
}

/* ================= 比赛管理 ================= */
const cLimitModeEl = document.getElementById('c-limit-mode');
const cMaxWrapEl = document.getElementById('c-max-wrap');
if (cLimitModeEl && cMaxWrapEl) {
  cLimitModeEl.addEventListener('change', () => {
    const limited = cLimitModeEl.value === 'limited';
    cMaxWrapEl.classList.toggle('hidden', !limited);
    if (limited) {
      const inp = document.getElementById('c-max');
      if (inp && !inp.value) inp.value = '50';
      if (inp) inp.focus();
    }
  });
}

async function renderContests() {
  const body = document.getElementById('contests-body');
  if (!A.contests.length) {
    body.innerHTML = '<tr><td colspan="10" style="text-align:center;color:var(--muted)">暂无比赛，先创建一个吧</td></tr>';
    return;
  }
  body.innerHTML = A.contests.map(c => {
    const cnt = Number(c.participant_count) || 0;
    const maxP = c.max_participants;
    const isFull = maxP != null && maxP > 0 && cnt >= maxP;
    const quotaHtml = maxP
      ? `${cnt} / ${maxP}${isFull ? ' <span class="chip full">已满</span>' : ''}`
      : `${cnt} / <span style="color:var(--muted)">不限</span>`;
    const edHtml = c.has_editorial
      ? `<span class="chip editorial" title="${esc(c.editorial_name || '已上传题解 PDF')}">已上传</span>`
      : '<span style="color:var(--muted);font-size:12px">未上传</span>';
    const canSettle = c.status === 'ended' && c.is_rated && !c.rating_applied;
    const canUnsettle = Boolean(c.rating_applied);
    return `
    <tr>
      <td>${c.id}</td>
      <td>${esc(c.name)}</td>
      <td>${c.author ? esc(c.author) : '<span style="color:var(--muted)">—</span>'}</td>
      <td>${statusChip(c.status)}</td>
      <td>${ratedBadge(c.is_rated, c.rating_applied)}</td>
      <td>${quotaHtml}</td>
      <td>${edHtml}</td>
      <td>${fmtDate(c.start_time)}</td>
      <td>${fmtDate(c.end_time)}</td>
      <td>
        <button class="btn ghost sm" data-edit="${c.id}">编辑</button>
        <button class="btn ghost sm" data-editorial="${c.id}">题解</button>
        ${canSettle ? `<button class="btn green sm" data-settle="${c.id}">一键结算 Rating</button>` : ''}
        ${canUnsettle ? `<button class="btn gray sm" data-unsettle="${c.id}">撤销结算</button>` : ''}
        ${A.isPrimary ? `<button class="btn red sm" data-del="${c.id}">删除</button>` : ''}
      </td>
    </tr>`;
  }).join('');
  body.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => openEditContest(parseInt(b.dataset.edit, 10))));
  body.querySelectorAll('[data-editorial]').forEach(b => b.addEventListener('click', () => openEditorialModal(parseInt(b.dataset.editorial, 10))));
  body.querySelectorAll('[data-settle]').forEach(b => b.addEventListener('click', () => settleContestRating(parseInt(b.dataset.settle, 10), b)));
  body.querySelectorAll('[data-unsettle]').forEach(b => b.addEventListener('click', () => unsettleContestRating(parseInt(b.dataset.unsettle, 10), b)));
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除比赛将同时删除其题目、选手与提交记录，确定？')) return;
    try {
      await API.adel('/api/admin/contests/' + b.dataset.del);
      toast('已删除');
      await loadContests();
    } catch (err) { handleErr(err); }
  }));
}

async function settleContestRating(cid, btn) {
  const c = A.contests.find(x => x.id === cid);
  const name = c ? c.name : `#${cid}`;
  const cnt = c ? (Number(c.participant_count) || 0) : 0;
  if (!confirm(`确定一键结算「${name}」所有报名选手（共 ${cnt} 人）的 Rating？\n结算后将根据最终排名与预期排名更新每位选手的个人主页 Rating 与历史曲线。`)) return;
  if (btn) btn.disabled = true;
  const fmtSigned = n => (n > 0 ? `+${n}` : String(n));
  try {
    const res = await API.apost(`/api/admin/contests/${cid}/settle-rating`, {});
    toast(`已按本场实际 ${res.count} 人结算 Rating（最高 ${fmtSigned(res.max_gain)}，最低 ${fmtSigned(res.max_drop)}）`);
    await loadContests();
    await renderAccounts();
  } catch (err) {
    if (err && err.status === 400 && err.data && err.data.pending_count > 0) {
      if (confirm(`${err.message}\n\n是否仍要忽略未判提交并强制结算本场 Rating？`)) {
        try {
          const res2 = await API.apost(`/api/admin/contests/${cid}/settle-rating`, { force: true });
          toast(`已按本场实际 ${res2.count} 人强制结算 Rating（最高 ${fmtSigned(res2.max_gain)}，最低 ${fmtSigned(res2.max_drop)}）`);
          await loadContests();
          await renderAccounts();
          return;
        } catch (err2) {
          handleErr(err2);
        }
      }
    } else {
      handleErr(err);
    }
    if (btn) btn.disabled = false;
  }
}

async function unsettleContestRating(cid, btn) {
  const c = A.contests.find(x => x.id === cid);
  const name = c ? c.name : `#${cid}`;
  if (!confirm(`确定撤销「${name}」的 Rating 结算？\n所有参赛选手的 Rating 将回退到本场赛前数值，之后可修改判题并重新结算。`)) return;
  if (btn) btn.disabled = true;
  try {
    await API.adel(`/api/admin/contests/${cid}/settle-rating`);
    toast('已撤销本场 Rating 结算');
    await loadContests();
    await renderAccounts();
  } catch (err) {
    handleErr(err);
    if (btn) btn.disabled = false;
  }
}

function openEditorialModal(id) {
  const c = A.contests.find(x => x.id === id);
  if (!c) return;
  const previewUrl = c.has_editorial ? tokenUrlAdmin(`/api/contests/${c.id}/editorial`) : '';
  const mask = openModal(`
    <h2>题解管理 · ${esc(c.name)}</h2>
    <p style="color:var(--muted);font-size:13px;margin-bottom:12px">
      上传 PDF 格式的官方题解（上限 50MB）。管理员可随时上传或替换；选手仅在<b>比赛结束后</b>可见并在「题解」页面观看或下载。
    </p>
    ${c.has_editorial ? `
      <div class="editorial-admin-cur">
        <div class="editorial-admin-file">当前题解：<b>${esc(c.editorial_name || 'editorial.pdf')}</b></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
          <a class="btn ghost sm" href="${previewUrl}" target="_blank" rel="noopener">在线预览 PDF</a>
          <button type="button" class="btn red sm" id="ed-del">删除当前题解</button>
        </div>
      </div>
    ` : '<p style="color:var(--muted);font-size:13px;margin-bottom:10px">当前尚未上传题解 PDF。</p>'}
    <label for="ed-file">${c.has_editorial ? '替换题解 PDF' : '选择题解 PDF'}</label>
    <input type="file" id="ed-file" accept="application/pdf,.pdf">
    <div class="actions">
      <button type="button" class="btn ghost" id="ed-close">关闭</button>
      <button type="button" class="btn" id="ed-upload">${c.has_editorial ? '替换上传' : '上传题解'}</button>
    </div>
  `);

  mask.querySelector('#ed-close').addEventListener('click', closeModal);
  const delBtn = mask.querySelector('#ed-del');
  if (delBtn) {
    delBtn.addEventListener('click', async () => {
      if (!confirm('确定删除当前比赛的题解 PDF？')) return;
      delBtn.disabled = true;
      try {
        await API.adel(`/api/admin/contests/${c.id}/editorial`);
        toast('已删除题解 PDF');
        closeModal();
        await loadContests();
      } catch (err) {
        handleErr(err);
        delBtn.disabled = false;
      }
    });
  }

  const upBtn = mask.querySelector('#ed-upload');
  const fileInp = mask.querySelector('#ed-file');
  upBtn.addEventListener('click', async () => {
    const file = fileInp.files && fileInp.files[0];
    if (!file) { toast('请先选择 PDF 文件', false); return; }
    if (file.type && file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name || '')) {
      toast('仅支持 PDF 格式文件', false);
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      toast('题解 PDF 不能超过 50MB', false);
      return;
    }
    upBtn.disabled = true;
    upBtn.textContent = '上传中…';
    try {
      const form = new FormData();
      form.append('editorial', file, file.name || 'editorial.pdf');
      await API.apost(`/api/admin/contests/${c.id}/editorial`, form, true);
      toast('题解 PDF 上传成功');
      closeModal();
      await loadContests();
    } catch (err) {
      handleErr(err);
      upBtn.disabled = false;
      upBtn.textContent = c.has_editorial ? '替换上传' : '上传题解';
    }
  });
}

function openEditContest(id) {
  const c = A.contests.find(x => x.id === id);
  const hasLimit = c.max_participants != null && c.max_participants > 0;
  const mask = openModal(`
    <h2>编辑比赛 #${c.id}</h2>
    <label>比赛名称</label><input type="text" id="e-name" value="${esc(c.name)}">
    <label>出题人（可选）</label><input type="text" id="e-author" maxlength="80" value="${esc(c.author || '')}">
    <label>开始时间</label><input type="datetime-local" id="e-start" value="${datetimeLocal(c.start_time)}">
    <label>结束时间</label><input type="datetime-local" id="e-end" value="${datetimeLocal(c.end_time)}">
    <label>计分性质${c.rating_applied ? '（已结算 Rating，如需修改请先撤销结算）' : ''}</label>
    <select id="e-rated" ${c.rating_applied ? 'disabled' : ''}>
      <option value="0" ${c.is_rated ? '' : 'selected'}>Unrated（不计 Rating）</option>
      <option value="1" ${c.is_rated ? 'selected' : ''}>Rated（计入 Rating）</option>
    </select>
    <label>报名人数限制</label>
    <select id="e-limit-mode">
      <option value="unlimited" ${hasLimit ? '' : 'selected'}>不限人数</option>
      <option value="limited" ${hasLimit ? 'selected' : ''}>限制人数</option>
    </select>
    <div id="e-max-wrap" class="${hasLimit ? '' : 'hidden'}">
      <label>人数上限（1 ~ 100000）</label>
      <input type="number" id="e-max" min="1" max="100000" inputmode="numeric" value="${hasLimit ? c.max_participants : 50}" placeholder="如：50">
    </div>
    <div class="actions">
      <button class="btn ghost" id="cancel">取消</button>
      <button class="btn" id="save">保存</button>
    </div>
  `);
  const eMode = mask.querySelector('#e-limit-mode');
  const eMaxWrap = mask.querySelector('#e-max-wrap');
  const eMaxInp = mask.querySelector('#e-max');
  eMode.addEventListener('change', () => {
    const limited = eMode.value === 'limited';
    eMaxWrap.classList.toggle('hidden', !limited);
    if (limited && !eMaxInp.value) eMaxInp.value = '50';
  });
  mask.querySelector('#cancel').addEventListener('click', closeModal);
  mask.querySelector('#save').addEventListener('click', async () => {
    try {
      const startMs = new Date(mask.querySelector('#e-start').value).getTime();
      const endMs = new Date(mask.querySelector('#e-end').value).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        toast('请选择有效的起止时间', false);
        return;
      }
      let maxParticipants = null;
      if (eMode.value === 'limited') {
        const raw = eMaxInp.value.trim();
        if (!/^\d+$/.test(raw) || parseInt(raw, 10) < 1 || parseInt(raw, 10) > 100000) {
          toast('请输入 1 ~ 100000 的有效人数上限', false);
          eMaxInp.focus();
          return;
        }
        maxParticipants = parseInt(raw, 10);
      }
      const body = {
        name: mask.querySelector('#e-name').value,
        author: mask.querySelector('#e-author').value,
        start_time: startMs,
        end_time: endMs,
        max_participants: maxParticipants
      };
      if (!c.rating_applied) {
        body.is_rated = mask.querySelector('#e-rated').value === '1';
      }
      await API.aput('/api/admin/contests/' + id, body);
      toast('已保存');
      closeModal();
      await loadContests();
    } catch (err) { handleErr(err); }
  });
}

document.getElementById('c-create').addEventListener('click', async () => {
  const name = document.getElementById('c-name').value;
  const author = (document.getElementById('c-author') && document.getElementById('c-author').value) || '';
  const s = new Date(document.getElementById('c-start').value).getTime();
  const e = new Date(document.getElementById('c-end').value).getTime();
  const isRated = document.getElementById('c-rated') && document.getElementById('c-rated').value === '1';
  if (!name || !s || !e) { toast('请填写名称与起止时间', false); return; }
  let maxParticipants = null;
  if (cLimitModeEl && cLimitModeEl.value === 'limited') {
    const raw = (document.getElementById('c-max').value || '').trim();
    if (!/^\d+$/.test(raw) || parseInt(raw, 10) < 1 || parseInt(raw, 10) > 100000) {
      toast('请输入 1 ~ 100000 的有效人数上限', false);
      document.getElementById('c-max').focus();
      return;
    }
    maxParticipants = parseInt(raw, 10);
  }
  try {
    await API.apost('/api/admin/contests', { name, author, start_time: s, end_time: e, max_participants: maxParticipants, is_rated: isRated });
    toast('比赛已创建');
    document.getElementById('c-name').value = '';
    if (document.getElementById('c-author')) document.getElementById('c-author').value = '';
    if (cLimitModeEl) {
      cLimitModeEl.value = 'unlimited';
      if (cMaxWrapEl) cMaxWrapEl.classList.add('hidden');
    }
    await loadContests();
  } catch (err) { handleErr(err); }
});

document.getElementById('refresh-contests').addEventListener('click', async () => {
  try { await loadContests(); } catch (err) { handleErr(err); }
});

/* ================= 题目管理 ================= */
let addAnsPreviewUrl = null;
const resetAddAnsPreview = () => {
  if (addAnsPreviewUrl) { URL.revokeObjectURL(addAnsPreviewUrl); addAnsPreviewUrl = null; }
  const img = document.getElementById('p-ans-preview');
  if (img) { img.removeAttribute('src'); img.classList.add('hidden'); }
};

const pTypeRowToggle = () => {
  const t = document.getElementById('p-type').value;
  document.getElementById('p-answer-row').classList.toggle('hidden', t === 'proof');
  document.getElementById('p-answer-img-row').classList.toggle('hidden', t === 'choice');
  document.getElementById('p-rubric-row').classList.toggle('hidden', t === 'choice');
  if (t === 'choice') {
    const ansInput = document.getElementById('p-ans-img');
    if (ansInput) ansInput.value = '';
    resetAddAnsPreview();
  }
};
document.getElementById('p-type').addEventListener('change', pTypeRowToggle);
document.getElementById('p-ans-img').addEventListener('change', () => {
  const input = document.getElementById('p-ans-img');
  const preview = document.getElementById('p-ans-preview');
  const file = input.files && input.files[0];
  resetAddAnsPreview();
  if (!file) return;
  if (file.type && !file.type.startsWith('image/')) {
    input.value = '';
    toast('请选择图片文件作为标准答案', false);
    return;
  }
  if (file.size > 20 * 1024 * 1024) {
    input.value = '';
    toast('标准答案图片超过 20MB', false);
    return;
  }
  addAnsPreviewUrl = URL.createObjectURL(file);
  preview.src = addAnsPreviewUrl;
  preview.classList.remove('hidden');
});

async function renderProblems() {
  const cid = currentContestId();
  const body = document.getElementById('problems-body');
  if (!cid) { body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted)">请先选择比赛</td></tr>'; return; }
  try {
    A.problems = await API.aget('/api/admin/problems?contest_id=' + cid);
  } catch (err) { handleErr(err); return; }
  if (!A.problems.length) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted)">暂无题目</td></tr>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  body.innerHTML = A.problems.map(p => {
    const ansParts = [];
    if (p.answer_image) {
      ansParts.push(`<a href="${tokenUrlAdmin(`/api/admin/files/answers/${encodeURIComponent(p.answer_image)}`)}" target="_blank">查看答案图</a>`);
    }
    if (p.answer_text) ansParts.push(esc(p.answer_text));
    if (p.rubric) ansParts.push(esc(p.rubric));
    return `
    <tr>
      <td>${esc(p.letter)}</td>
      <td>${esc(p.title) || '（无标题）'}</td>
      <td>${typeName[p.type] || esc(p.type)}</td>
      <td>${p.statement_image ? `<a href="${tokenUrlAdmin(`/api/files/statements/${encodeURIComponent(p.statement_image)}`)}" target="_blank">查看</a>` : '—'}</td>
      <td style="max-width:260px;white-space:normal">${ansParts.length ? ansParts.join(' ｜ ') : '—'}</td>
      <td>
        <button class="btn ghost sm" data-edit="${p.id}">编辑</button>
        <button class="btn red sm" data-del="${p.id}">删除</button>
      </td>
    </tr>`;
  }).join('');
  body.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => openEditProblem(parseInt(b.dataset.edit, 10))));
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除题目将同时删除其所有提交，确定？')) return;
    try {
      await API.adel('/api/admin/problems/' + b.dataset.del);
      toast('已删除');
      await renderProblems();
      await renderJudge();
    } catch (err) { handleErr(err); }
  }));
}

function openEditProblem(id) {
  const p = A.problems.find(x => x.id === id);
  const currentAnsUrl = p.answer_image ? tokenUrlAdmin(`/api/admin/files/answers/${encodeURIComponent(p.answer_image)}`) : '';
  let epAnsPreviewUrl = null;
  const cleanupEpPreview = () => {
    if (epAnsPreviewUrl) { URL.revokeObjectURL(epAnsPreviewUrl); epAnsPreviewUrl = null; }
  };
  const mask = openModal(`
    <h2>编辑题目 ${esc(p.letter)}</h2>
    <label>题型</label>
    <select id="ep-type">
      <option value="choice" ${p.type === 'choice' ? 'selected' : ''}>选择题</option>
      <option value="blank" ${p.type === 'blank' ? 'selected' : ''}>填空题（提交图片）</option>
      <option value="proof" ${p.type === 'proof' ? 'selected' : ''}>大题（提交图片）</option>
    </select>
    <label>题目名称</label><input type="text" id="ep-title" value="${esc(p.title)}">
    <label>替换题面图片（可选）</label><input type="file" id="ep-stmt" accept="image/*">
    <div id="ep-answer-text-box" class="${p.type === 'proof' ? 'hidden' : ''}">
      <label>标准答案文本</label><input type="text" id="ep-answer" value="${esc(p.answer_text || '')}">
    </div>
    <div id="ep-answer-img-box" class="${p.type === 'choice' ? 'hidden' : ''}">
      <label>标准答案 / 参考解答图片（可选，供填空题 / 大题 AI 视觉判题对照）</label>
      ${currentAnsUrl ? `
        <div class="admin-ans-current">
          <a href="${currentAnsUrl}" target="_blank">查看当前答案图</a>
          <label class="admin-check-inline"><input type="checkbox" id="ep-clear-ans-img"> 删除当前答案图</label>
        </div>
        <img class="preview-img" id="ep-ans-current-img" src="${currentAnsUrl}" alt="当前标准答案图片">
      ` : ''}
      <input type="file" id="ep-ans-img" accept="image/*">
      <img class="preview-img hidden" id="ep-ans-preview" alt="新标准答案图片预览">
    </div>
    <div id="ep-rubric-box" class="${p.type === 'choice' ? 'hidden' : ''}">
      <label>评分要点（填空题 / 大题 AI 判题参考，可选）</label><textarea id="ep-rubric" rows="2">${esc(p.rubric || '')}</textarea>
    </div>
    <div class="actions">
      <button class="btn ghost" id="cancel">取消</button>
      <button class="btn" id="save">保存</button>
    </div>
  `, { onClose: cleanupEpPreview });

  const epTypeSel = mask.querySelector('#ep-type');
  const epAnsInput = mask.querySelector('#ep-ans-img');
  const epAnsPreview = mask.querySelector('#ep-ans-preview');
  const epClearChk = mask.querySelector('#ep-clear-ans-img');

  epTypeSel.addEventListener('change', () => {
    const t = epTypeSel.value;
    mask.querySelector('#ep-answer-text-box').classList.toggle('hidden', t === 'proof');
    mask.querySelector('#ep-answer-img-box').classList.toggle('hidden', t === 'choice');
    mask.querySelector('#ep-rubric-box').classList.toggle('hidden', t === 'choice');
  });
  epAnsInput.addEventListener('change', () => {
    const f = epAnsInput.files && epAnsInput.files[0];
    cleanupEpPreview();
    if (!f) { epAnsPreview.removeAttribute('src'); epAnsPreview.classList.add('hidden'); return; }
    if (f.type && !f.type.startsWith('image/')) { epAnsInput.value = ''; toast('请选择图片文件', false); return; }
    if (f.size > 20 * 1024 * 1024) { epAnsInput.value = ''; toast('标准答案图片超过 20MB', false); return; }
    if (epClearChk) epClearChk.checked = false;
    epAnsPreviewUrl = URL.createObjectURL(f);
    epAnsPreview.src = epAnsPreviewUrl;
    epAnsPreview.classList.remove('hidden');
  });

  mask.querySelector('#cancel').addEventListener('click', closeModal);
  mask.querySelector('#save').addEventListener('click', async () => {
    try {
      const nextType = epTypeSel.value;
      const stmtInput = mask.querySelector('#ep-stmt');
      const hasStmt = stmtInput.files.length > 0;
      const hasAnsImg = nextType !== 'choice' && epAnsInput.files.length > 0;
      const clearAnsImg = Boolean(epClearChk && epClearChk.checked && !hasAnsImg);
      const isForm = hasStmt || hasAnsImg;
      let form;
      if (isForm) {
        toast('正在压缩上传图片…');
        form = new FormData();
        form.append('type', nextType);
        form.append('title', mask.querySelector('#ep-title').value);
        form.append('answer_text', mask.querySelector('#ep-answer').value);
        form.append('rubric', mask.querySelector('#ep-rubric').value);
        if (clearAnsImg) form.append('clear_answer_image', '1');
        if (hasStmt) {
          const sf = stmtInput.files[0];
          if (sf.type && !sf.type.startsWith('image/')) { toast('题面请选择图片文件', false); return; }
          if (sf.size > 20 * 1024 * 1024) { toast('题面图片超过 20MB', false); return; }
          const dataUrl = await fileToJpeg(sf);
          form.append('statement_image', dataUrlToBlob(dataUrl), 'statement.jpg');
        }
        if (hasAnsImg) {
          const dataUrl = await fileToJpeg(epAnsInput.files[0]);
          form.append('answer_image', dataUrlToBlob(dataUrl), 'answer-key.jpg');
        }
      } else {
        form = {
          type: nextType,
          title: mask.querySelector('#ep-title').value,
          answer_text: mask.querySelector('#ep-answer').value,
          rubric: mask.querySelector('#ep-rubric').value,
          clear_answer_image: clearAnsImg
        };
      }
      await API.aput('/api/admin/problems/' + id, form, isForm);
      toast('已保存');
      closeModal();
      await renderProblems();
    } catch (err) { handleErr(err); }
  });
}

document.getElementById('p-create').addEventListener('click', async () => {
  const cid = currentContestId();
  if (!cid) { toast('请先选择比赛', false); return; }
  const type = document.getElementById('p-type').value;
  const title = document.getElementById('p-title').value;
  const stmtInput = document.getElementById('p-stmt');
  const ansImgInput = document.getElementById('p-ans-img');
  const hasStmt = stmtInput.files.length > 0;
  const hasAnsImg = type !== 'choice' && ansImgInput.files.length > 0;
  const isForm = hasStmt || hasAnsImg;
  try {
    let payload;
    if (isForm) {
      toast('正在压缩上传图片…');
      const form = new FormData();
      form.append('contest_id', String(cid));
      form.append('type', type);
      form.append('title', title);
      form.append('answer_text', document.getElementById('p-answer').value);
      form.append('rubric', document.getElementById('p-rubric').value);
      if (hasStmt) {
        const sf = stmtInput.files[0];
        if (sf.type && !sf.type.startsWith('image/')) { toast('题面请选择图片文件', false); return; }
        if (sf.size > 20 * 1024 * 1024) { toast('题面图片超过 20MB', false); return; }
        const dataUrl = await fileToJpeg(sf);
        form.append('statement_image', dataUrlToBlob(dataUrl), 'statement.jpg');
      }
      if (hasAnsImg) {
        const dataUrl = await fileToJpeg(ansImgInput.files[0]);
        form.append('answer_image', dataUrlToBlob(dataUrl), 'answer-key.jpg');
      }
      payload = form;
    } else {
      payload = {
        contest_id: cid, type, title,
        answer_text: document.getElementById('p-answer').value,
        rubric: document.getElementById('p-rubric').value
      };
    }
    const created = await API.apost('/api/admin/problems', payload, isForm);
    toast(`题目 ${created.letter} 已添加`);
    document.getElementById('p-title').value = '';
    document.getElementById('p-answer').value = '';
    document.getElementById('p-rubric').value = '';
    stmtInput.value = '';
    ansImgInput.value = '';
    resetAddAnsPreview();
    await renderProblems();
    await refreshJudgeProblems();
  } catch (err) { handleErr(err); }
});

/* ================= 本场选手（已报名名单） ================= */
async function renderUsers() {
  const cid = currentContestId();
  const body = document.getElementById('users-body');
  if (!cid) { body.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted)">请先选择比赛</td></tr>'; return; }
  try {
    A.users = await API.aget('/api/admin/users?contest_id=' + cid);
  } catch (err) { handleErr(err); return; }
  if (!A.users.length) {
    body.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted)">暂无报名选手</td></tr>';
    return;
  }
  body.innerHTML = A.users.map(u => `
    <tr>
      <td>${u.id}</td>
      <td>${esc(u.username || '（未设置）')}${u.account_disabled ? ' <span class="chip disabled-acct">已禁用</span>' : ''}</td>
      <td>${u.is_rated ? '<span class="chip rated">Rated</span>' : '<span class="chip unrated">Unrated</span>'}</td>
      <td>${u.email ? esc(u.email) : '<span style="color:var(--muted)">历史选手</span>'}</td>
      <td>${u.created_at ? fmtDate(u.created_at) : '<span style="color:var(--muted)">—</span>'}</td>
      <td>${u.sub_count}</td>
      <td>
        <button class="btn red sm" data-del="${u.id}">移除报名</button>
      </td>
    </tr>`).join('');
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('移除该选手本场报名将同时删除其在本场比赛的所有提交，确定？')) return;
    try {
      await API.adel('/api/admin/users/' + b.dataset.del);
      toast('已移除报名');
      await renderUsers();
      await renderBoard();
    } catch (err) { handleErr(err); }
  }));
}

document.getElementById('users-refresh').addEventListener('click', renderUsers);

/* ================= 全站注册账户管理 ================= */
async function renderAccounts() {
  const body = document.getElementById('accounts-body');
  const countEl = document.getElementById('accounts-count');
  if (!body) return;
  const searchEl = document.getElementById('acc-search');
  const q = searchEl ? searchEl.value.trim() : '';
  try {
    const qs = q ? ('?q=' + encodeURIComponent(q)) : '';
    A.accounts = await API.aget('/api/admin/accounts' + qs);
  } catch (err) { handleErr(err); return; }
  if (countEl) countEl.textContent = `共 ${A.accounts.length} 个账户`;
  if (!A.accounts.length) {
    body.innerHTML = `<tr><td colspan="10" style="text-align:center;color:var(--muted)">${q ? '未找到匹配的注册账户' : '暂无注册账户'}</td></tr>`;
    return;
  }
  body.innerHTML = A.accounts.map(a => {
    const tier = ratingTierInfo(a.rating, a.rated_contests);
    return `
    <tr>
      <td>${a.id}</td>
      <td><a class="rt-${esc(tier.key)}" style="font-weight:700" href="profile.html?id=${a.id}" target="_blank">${esc(a.username)}</a></td>
      <td>${ratingPill(a.rating, a.rated_contests, a.id)}</td>
      <td style="font-family:Consolas,monospace;font-size:13px">${esc(a.email)}</td>
      <td>${a.disabled ? '<span class="chip disabled-acct">已禁用</span>' : '<span class="chip AC">正常</span>'}</td>
      <td>${a.contest_count || 0}${a.rated_contests ? `（${a.rated_contests} Rated）` : ''}</td>
      <td>${a.sub_count || 0}</td>
      <td>${a.created_at ? fmtDate(a.created_at) : '—'}</td>
      <td>${a.last_login_at ? fmtDate(a.last_login_at) : '<span style="color:var(--muted)">—</span>'}</td>
      <td>
        <button class="btn ghost sm" data-acc-rename="${a.id}">改名</button>
        <button class="btn ${a.disabled ? 'green' : 'gray'} sm" data-acc-toggle="${a.id}">${a.disabled ? '启用' : '禁用'}</button>
        <button class="btn red sm" data-acc-del="${a.id}">删除</button>
      </td>
    </tr>`;
  }).join('');

  body.querySelectorAll('[data-acc-rename]').forEach(b => b.addEventListener('click', () => {
    const acct = A.accounts.find(x => String(x.id) === b.dataset.accRename);
    if (acct) openRenameAccountModal(acct);
  }));
  body.querySelectorAll('[data-acc-toggle]').forEach(b => b.addEventListener('click', async () => {
    const acct = A.accounts.find(x => String(x.id) === b.dataset.accToggle);
    if (!acct) return;
    const nextDisabled = !acct.disabled;
    if (nextDisabled && !confirm(`禁用账户「${acct.username}」后，该用户将被立即强制退出且无法登录，确定禁用？`)) return;
    try {
      await API.aput('/api/admin/accounts/' + acct.id, { disabled: nextDisabled });
      toast(nextDisabled ? '已禁用该账户' : '已重新启用该账户');
      await renderAccounts();
      await renderUsers();
    } catch (err) { handleErr(err); }
  }));
  body.querySelectorAll('[data-acc-del]').forEach(b => b.addEventListener('click', async () => {
    const acct = A.accounts.find(x => String(x.id) === b.dataset.accDel);
    if (!acct) return;
    if (!confirm(`删除账户「${acct.username}（${acct.email}）」将同时删除其所有报名记录与提交记录（不可恢复），确定删除？`)) return;
    try {
      await API.adel('/api/admin/accounts/' + acct.id);
      toast('已删除账户');
      await renderAccounts();
      await renderUsers();
      await renderBoard();
    } catch (err) { handleErr(err); }
  }));
}

function openRenameAccountModal(acct) {
  const mask = openModal(`
    <h2>修改用户名 · #${acct.id}</h2>
    <p style="color:var(--muted);font-size:13px;margin-bottom:8px">邮箱：${esc(acct.email)}（修改后将同步更新所有已报名比赛的排行榜显示名）</p>
    <label for="acc-new-name">新用户名</label>
    <input type="text" id="acc-new-name" value="${esc(acct.username)}" maxlength="20" autocomplete="off">
    <div class="actions">
      <button type="button" class="btn ghost" id="cancel">取消</button>
      <button type="button" class="btn" id="save">保存</button>
    </div>
  `);
  const input = mask.querySelector('#acc-new-name');
  const saveBtn = mask.querySelector('#save');
  mask.querySelector('#cancel').addEventListener('click', closeModal);
  const submit = async () => {
    saveBtn.disabled = true;
    try {
      await API.aput('/api/admin/accounts/' + acct.id, { username: input.value });
      toast('用户名已修改');
      closeModal();
      await renderAccounts();
      await renderUsers();
      await renderBoard();
    } catch (err) {
      handleErr(err);
      saveBtn.disabled = false;
    }
  };
  saveBtn.addEventListener('click', submit);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !saveBtn.disabled) submit(); });
  setTimeout(() => { input.focus(); input.select(); }, 40);
}

document.getElementById('acc-search-btn').addEventListener('click', renderAccounts);
document.getElementById('acc-refresh').addEventListener('click', renderAccounts);
document.getElementById('acc-search').addEventListener('keydown', e => { if (e.key === 'Enter') renderAccounts(); });

/* ================= 实时榜单 ================= */
async function renderBoard() {
  const el = document.getElementById('admin-board');
  const cid = currentContestId();
  if (!cid) {
    A.scoreboard = null;
    el.innerHTML = '<div class="empty-tip">请先选择比赛</div>';
    return;
  }
  try {
    A.scoreboard = await API.aget('/api/admin/scoreboard?contest_id=' + cid);
    renderAdminBoardView();
  } catch (err) { handleErr(err); }
}

function renderAdminBoardView() {
  const el = document.getElementById('admin-board');
  const sb = A.scoreboard;
  if (!el) return;
  if (!sb || !sb.rows.length) {
    el.innerHTML = '<div class="empty-tip">暂无已报名选手数据。</div>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  const cStatus = (sb.contest && sb.contest.status) || 'running';
  const contestId = (sb.contest && sb.contest.id) || currentContestId();
  const isRated = Boolean(sb.contest && sb.contest.is_rated);
  const ratingApplied = Boolean(sb.contest && sb.contest.rating_applied);
  const canSettleBoard = cStatus === 'ended' && isRated && !ratingApplied;
  const statusText = cStatus === 'running' ? '进行中 · 实时榜单'
    : cStatus === 'upcoming' ? '未开始 · 预期排名'
    : '已结束 · 终榜';
  const totalAc = sb.problems.reduce((s, p) => s + (p.acCount || 0), 0);
  const totalSub = sb.problems.reduce((s, p) => s + (p.subCount || 0), 0);
  const userCount = sb.rows.length;

  const prevInput = el.querySelector('#ab-follow-input');
  const preserveInput = prevInput && document.activeElement === prevInput
    ? { val: prevInput.value, start: prevInput.selectionStart, end: prevInput.selectionEnd }
    : (prevInput && prevInput.value ? { val: prevInput.value, focused: false } : null);

  const { followed, ordered, followedSet } = BoardFollow.orderRows(contestId, sb.rows);
  const followedCount = followed.length;

  const toolbar = `
    <div class="board-head">
      <div class="board-stats">
        <span class="board-live ${esc(cStatus)}"><span class="dot"></span>${statusText}</span>
        ${ratedBadge(isRated, ratingApplied)}
        <span class="board-stat">选手 <b>${userCount}</b></span>
        <span class="board-stat">通过 <b>${totalAc}</b></span>
        <span class="board-stat">提交 <b>${totalSub}</b></span>
      </div>
      <div class="board-legend">
        <span class="leg"><i class="sw fb">★</i>一血</span>
        <span class="leg"><i class="sw ac">+</i>通过</span>
        <span class="leg"><i class="sw wa">-</i>未通过</span>
        <span class="leg"><i class="sw pend">…</i>Pending...</span>
        ${canSettleBoard ? `<button class="btn green sm" id="ab-settle-rating">一键结算 Rating</button>` : ''}
        ${ratingApplied ? `<button class="btn gray sm" id="ab-unsettle-rating">撤销结算</button>` : ''}
        <button class="btn ghost sm" id="ab-refresh">刷新</button>
      </div>
    </div>
    <div class="board-follow-bar">
      <div class="follow-input-group">
        <input type="text" id="ab-follow-input" placeholder="输入用户名关注选手（点击星标也可快速关注）" autocomplete="off">
        <button type="button" class="btn sm" id="ab-follow-add">关注</button>
      </div>
      ${followedCount > 0 ? `
        <div class="follow-tags">
          <span class="follow-tags-label">已置顶关注 ${followedCount} 人：</span>
          ${followed.map(r => `<span class="follow-tag"><i>★</i>${esc(r.username)}<button type="button" class="follow-tag-rm" data-unfollow="${esc(r.username)}" title="取消关注">×</button></span>`).join('')}
          <button type="button" class="follow-clear-btn" id="ab-follow-clear">清空</button>
        </div>
      ` : ''}
    </div>`;

  const probHeaders = sb.problems.map(p => {
    const ac = p.acCount || 0;
    const sub = p.subCount || 0;
    const pct = userCount > 0 ? Math.min(100, Math.round((ac / userCount) * 100)) : 0;
    const tip = `${p.letter}. ${p.title || '题目'}（${typeName[p.type] || p.type}）· 通过 ${ac} 人 / 提交 ${sub} 次（点击前往判题筛选）`;
    return `
      <th class="prob-h clickable" data-pid="${p.id}" title="${esc(tip)}">
        <div class="prob-letter">${esc(p.letter)}</div>
        <div class="prob-stat">${ac}/${sub}</div>
        <div class="prob-bar"><i style="width:${pct}%"></i></div>
      </th>`;
  }).join('');

  const head = `
    <thead>
      <tr>
        <th class="col-rank">排名</th>
        <th class="name">选手</th>
        <th class="col-exp" title="按赛前 Rating 从高到低排序的预期排名">预期</th>
        ${ratingApplied ? '<th class="col-rchg">Rating 变化</th>' : ''}
        <th class="col-solved">解题</th>
        <th class="col-penalty">罚时</th>
        ${probHeaders}
      </tr>
    </thead>`;

  const rows = ordered.map((r, rowIdx) => {
    const cells = sb.problems.map(p => {
      const d = (r.per && r.per[p.id]) || { solved: false, wrongs: 0, pending: 0, attempts: 0 };
      const hasSub = Boolean(d.solved || d.wrongs > 0 || d.pending > 0 || d.attempts > 0);
      const clickableAttr = hasSub ? ` data-sub-user="${r.userId}" data-sub-prob="${p.id}" role="button" tabindex="0"` : '';
      const clickCls = hasSub ? ' clickable' : '';
      const clickTip = hasSub ? ' · 点击查看提交详情' : '';
      let inner;
      if (d.solved) {
        const isFb = sb.firstBlood && sb.firstBlood[p.id] === r.userId;
        const cls = (isFb ? 'b-tile fb' : 'b-tile ac') + clickCls;
        const plus = d.wrongs > 0 ? `+${d.wrongs}` : '+';
        const showTime = d.wrongs > 0 ? (d.rawTime || d.time) : d.time;
        const tip = `${isFb ? '一血 · ' : ''}通过用时 ${d.rawTime || d.time}${d.wrongs > 0 ? `（罚时 ${d.wrongs} 次，计 ${d.time}）` : ''}${clickTip}`;
        inner = `<span class="${cls}"${clickableAttr} title="${esc(tip)}">${isFb ? '<span class="b-star">★</span>' : ''}<span class="b-main">${esc(plus)}</span><span class="b-sub">${esc(showTime)}</span></span>`;
      } else if (d.pending > 0) {
        const tip = `Pending...${d.wrongs > 0 ? `（已有 ${d.wrongs} 次错误）` : ''}${clickTip}`;
        inner = d.wrongs > 0
          ? `<span class="b-tile pend${clickCls}"${clickableAttr} title="${esc(tip)}"><span class="b-main">?</span><span class="b-sub">-${d.wrongs}</span></span>`
          : `<span class="b-tile pend${clickCls}"${clickableAttr} title="${esc(tip)}"><span class="b-main">…</span></span>`;
      } else if (d.wrongs > 0) {
        const tip = `未通过（错误 ${d.wrongs} 次）${clickTip}`;
        inner = `<span class="b-tile wa${clickCls}"${clickableAttr} title="${esc(tip)}"><span class="b-main">-${d.wrongs}</span></span>`;
      } else {
        inner = `<span class="b-none" title="未提交">·</span>`;
      }
      return `<td class="cell">${inner}</td>`;
    }).join('');

    const isFollowed = followedSet.has(String(r.username || '').trim().toLowerCase());
    const isFollowedLast = isFollowed && rowIdx === followedCount - 1 && followedCount < ordered.length;
    const trCls = [isFollowed ? 'followed-row' : '', isFollowedLast ? 'followed-last' : ''].filter(Boolean).join(' ');
    const rankHtml = r.solved > 0 && r.rank <= 3
      ? `<span class="rank-badge r${r.rank}">${r.rank}</span>`
      : String(r.rank);
    const userClickable = r.totalSubs == null || r.totalSubs > 0;
    const tier = ratingTierInfo(r.rating, r.ratedContests);
    const nameHtml = r.accountId
      ? `<a class="name-text rt-${esc(tier.key)} clickable" href="profile.html?id=${encodeURIComponent(r.accountId)}" target="_blank" rel="noopener" title="查看 ${esc(r.username)} 的个人主页">${esc(r.username)}</a>`
      : (userClickable
        ? `<span class="name-text rt-${esc(tier.key)} clickable" data-sub-user="${r.userId}" role="button" tabindex="0">${esc(r.username)}</span>`
        : `<span class="name-text rt-${esc(tier.key)}">${esc(r.username)}</span>`);
    const isUnratedInRated = isRated && !r.isRatedEntry;
    const expRank = isUnratedInRated
      ? '<span style="color:var(--muted);font-size:11.5px;font-weight:600">Unrated</span>'
      : (r.expectedRank != null ? `#${r.expectedRank}` : '—');
    const expTip = isUnratedInRated
      ? '该选手本场选择 Unrated 参赛，不参与 Rating 预期排名与结算'
      : `预期排名 #${r.expectedRank || '—'} · 赛前 Rating ${r.preRating != null ? r.preRating : 0}（期望名次 ${r.expectedSeed || '—'}）`;
    const rchgTd = ratingApplied
      ? `<td class="rchg">${r.ratingChange ? `${fmtRatingDelta(r.ratingChange.delta)}<div class="rchg-sub">${r.ratingChange.oldRating}→${r.ratingChange.newRating}</div>` : (isUnratedInRated ? '<span style="color:var(--muted);font-size:11.5px">Unrated</span>' : '<span style="color:var(--muted)">—</span>')}</td>`
      : '';
    return `
      <tr class="${trCls}">
        <td class="rank">${rankHtml}</td>
        <td class="name" title="${esc(r.username)}${r.accountId ? ' · 点击进入个人主页' : (userClickable ? ' · 点击查看该选手全部提交' : '')}"><span class="name-wrap"><button type="button" class="follow-star${isFollowed ? ' active' : ''}" data-follow-name="${esc(r.username)}" aria-label="${isFollowed ? '取消关注' : '关注'} ${esc(r.username)}" title="${isFollowed ? '点击取消关注' : '点击关注该选手'}">${isFollowed ? '★' : '☆'}</button>${nameHtml}</span></td>
        <td class="exp-rank" title="${esc(expTip)}">${expRank}</td>
        ${rchgTd}
        <td class="solved${r.solved === 0 ? ' zero' : ''}">${r.solved}</td>
        <td class="penalty">${Math.floor(r.penalty)}</td>
        ${cells}
      </tr>`;
  }).join('');

  const foot = sb.problems.length ? `
    <tfoot>
      <tr>
        <td class="foot-label" colspan="2">汇总统计</td>
        <td>—</td>
        ${ratingApplied ? '<td>已结算</td>' : ''}
        <td><span class="foot-ac">${totalAc}</span></td>
        <td class="foot-sep">${totalSub} 次</td>
        ${sb.problems.map(p => {
          const ac = p.acCount || 0;
          const sub = p.subCount || 0;
          const rate = sub > 0 ? Math.round((ac / sub) * 100) : 0;
          return `<td><div class="foot-ac">${ac}/${sub}</div><div class="foot-rate">${sub > 0 ? `${rate}%` : '—'}</div></td>`;
        }).join('')}
      </tr>
    </tfoot>` : '';

  el.innerHTML = `${toolbar}<div class="board-scroll"><table class="board">${head}<tbody>${rows}</tbody>${foot}</table></div>`;
  const refreshBtn = el.querySelector('#ab-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', renderBoard);
  const settleBtn = el.querySelector('#ab-settle-rating');
  if (settleBtn) settleBtn.addEventListener('click', () => settleContestRating(contestId, settleBtn));
  const unsettleBtn = el.querySelector('#ab-unsettle-rating');
  if (unsettleBtn) unsettleBtn.addEventListener('click', () => unsettleContestRating(contestId, unsettleBtn));

  const followInput = el.querySelector('#ab-follow-input');
  const followAddBtn = el.querySelector('#ab-follow-add');
  if (followInput && preserveInput) {
    followInput.value = preserveInput.val;
    if (preserveInput.focused !== false) {
      followInput.focus();
      try { followInput.setSelectionRange(preserveInput.start, preserveInput.end); } catch { /* 忽略 */ }
    }
  }
  const doFollowByInput = () => {
    if (!followInput) return;
    const res = BoardFollow.resolveTarget(sb.rows, followInput.value);
    if (res.error) { toast(res.error, false); followInput.focus(); return; }
    if (!BoardFollow.add(contestId, res.username)) {
      toast(`已关注过「${res.username}」`);
      followInput.value = '';
      return;
    }
    followInput.value = '';
    toast(`已关注「${res.username}」并高亮置顶`);
    renderAdminBoardView();
  };
  if (followAddBtn) followAddBtn.addEventListener('click', doFollowByInput);
  if (followInput) {
    followInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doFollowByInput(); } });
    BoardFollow.bindAutocomplete(followInput, sb.rows, contestId, pickedName => {
      followInput.value = pickedName;
      doFollowByInput();
    });
  }
  const followClearBtn = el.querySelector('#ab-follow-clear');
  if (followClearBtn) {
    followClearBtn.addEventListener('click', () => {
      BoardFollow.clear(contestId);
      toast('已清空关注列表');
      renderAdminBoardView();
    });
  }
  el.querySelectorAll('[data-unfollow]').forEach(btn => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.unfollow;
      BoardFollow.remove(contestId, name);
      toast(`已取消关注「${name}」`);
      renderAdminBoardView();
    });
  });
  el.querySelectorAll('.follow-star').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const name = btn.dataset.followName;
      const nowFollowed = BoardFollow.toggle(contestId, name);
      toast(nowFollowed ? `已关注「${name}」并高亮置顶` : `已取消关注「${name}」`);
      renderAdminBoardView();
    });
  });

  el.querySelectorAll('th.prob-h.clickable').forEach(th => {
    th.addEventListener('click', async () => {
      const pid = th.dataset.pid;
      await refreshJudgeProblems();
      document.getElementById('j-problem').value = pid;
      document.getElementById('j-verdict').value = '';
      activateTab('judge');
      renderJudge();
    });
  });
  const openTarget = target => openBoardSubmissionsModal({
    contest: sb.contest,
    scoreboard: sb,
    userId: target.dataset.subUser ? parseInt(target.dataset.subUser, 10) : null,
    problemId: target.dataset.subProb ? parseInt(target.dataset.subProb, 10) : null,
    adminMode: true
  });
  el.querySelectorAll('[data-sub-user]').forEach(node => {
    node.addEventListener('click', () => openTarget(node));
    node.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTarget(node); }
    });
  });
}

/* ================= 判题中心 ================= */
async function refreshJudgeProblems() {
  const cid = currentContestId();
  const sel = document.getElementById('j-problem');
  const prev = sel.value;
  if (!cid) { sel.innerHTML = '<option value="">全部</option>'; return; }
  try {
    const list = await API.aget('/api/admin/problems?contest_id=' + cid);
    sel.innerHTML = '<option value="">全部</option>' + list.map(p =>
      `<option value="${p.id}">${esc(p.letter)} ${esc(p.title) || ''}</option>`).join('');
    if (prev) sel.value = prev;
  } catch (err) { handleErr(err); }
}

async function fetchSubmissions(params) {
  const q = new URLSearchParams();
  const cid = currentContestId();
  if (cid) q.set('contest_id', String(cid));
  for (const k of Object.keys(params || {})) if (params[k]) q.set(k, params[k]);
  return API.aget('/api/admin/submissions?' + q.toString());
}

function submissionCard(s) {
  const meta = (() => { try { return JSON.parse(s.judge_meta || '{}'); } catch { return {}; } })();
  const imgs = submissionImages(s);
  const metaLine = [
    meta.provider,
    meta.model,
    meta.latencyMs != null ? `${meta.latencyMs}ms` : '',
    imgs.length > 1 ? `共 ${imgs.length} 张图` : ''
  ].filter(Boolean).join(' · ');
  const imgsHtml = imgs.length
    ? `<div class="sub-imgs">${imgs.map((f, idx) =>
        `<div class="sub-img-wrap">${imgs.length > 1 ? `<span class="sub-img-idx">${idx + 1}/${imgs.length}</span>` : ''}<img class="img" src="${tokenUrlAdmin(`/api/files/submissions/${encodeURIComponent(f)}`)}" alt="提交图片 ${idx + 1}"></div>`
      ).join('')}</div>`
    : '';
  return `
    <div class="sub-card" data-id="${s.id}">
      <div class="head">
        <b>${esc(s.username || `选手#${s.user_id}`)}</b>
        <span>${esc(s.letter)}. ${esc(s.title) || ''}（${s.type === 'choice' ? '选择' : s.type === 'blank' ? '填空' : '大题'}）</span>
        <span>提交于 ${fmtDate(s.submit_time)}</span>
        <span>判定：${verdictChip(s.verdict)}${s.judged_by === 'admin' ? '<span class="chip upcoming">管理员</span>' : ''}</span>
        ${metaLine ? `<span>${esc(metaLine)}</span>` : ''}
      </div>
      ${s.answer_text ? `<div style="font-size:14px">答案：<b>${esc(s.answer_text)}</b></div>` : ''}
      ${imgsHtml}
      ${s.judge_reason ? `<div class="reason">判题理由：${esc(s.judge_reason)}</div>` : ''}
      <div class="ops">
        <button class="btn green sm" data-act="AC">判为 Accept</button>
        <button class="btn red sm" data-act="WA">判为 Wrong Answer</button>
        <button class="btn gray sm" data-act="rejudge">重新 AI 判题</button>
        <button class="btn ghost sm" data-act="del">删除此提交</button>
      </div>
    </div>`;
}

async function renderJudge() {
  const el = document.getElementById('judge-list');
  const cid = currentContestId();
  if (!cid) { el.innerHTML = '<div class="empty-tip">请先选择比赛</div>'; return; }
  try {
    const verdict = document.getElementById('j-verdict').value;
    const problemId = document.getElementById('j-problem').value;
    const subs = await fetchSubmissions({ verdict, problem_id: problemId });
    if (!subs.length) { el.innerHTML = '<div class="empty-tip">暂无提交</div>'; return; }
    el.innerHTML = subs.map(submissionCard).join('');
    bindSubCards(el);
  } catch (err) { handleErr(err); }
}

function bindSubCards(root) {
  root.querySelectorAll('.sub-card').forEach(card => {
    const id = parseInt(card.dataset.id, 10);
    card.querySelector('[data-act="AC"]').addEventListener('click', () => actJudge(id, 'AC'));
    card.querySelector('[data-act="WA"]').addEventListener('click', () => actJudge(id, 'WA'));
    card.querySelector('[data-act="rejudge"]').addEventListener('click', async () => {
      try { await API.apost(`/api/admin/submissions/${id}/rejudge`); toast('已提交重新判题'); } catch (err) { handleErr(err); }
    });
    card.querySelector('[data-act="del"]').addEventListener('click', async () => {
      if (!confirm('删除该提交？')) return;
      try { await API.adel('/api/admin/submissions/' + id); toast('已删除'); renderJudge(); } catch (err) { handleErr(err); }
    });
    card.querySelectorAll('.img').forEach(img => {
      img.addEventListener('click', () => {
        const zoomed = img.dataset.zoomed === '1';
        img.dataset.zoomed = zoomed ? '0' : '1';
        img.style.maxWidth = zoomed ? '320px' : '100%';
        img.style.maxHeight = zoomed ? '220px' : 'none';
        img.style.cursor = zoomed ? 'zoom-in' : 'zoom-out';
      });
    });
  });
}

async function actJudge(id, verdict) {
  try {
    await API.apost(`/api/admin/submissions/${id}/judge`, { verdict, reason: '管理员手动判定' });
    toast(`已判为 ${verdictLabel(verdict)}`);
  } catch (err) { handleErr(err); }
}

document.getElementById('j-refresh').addEventListener('click', renderJudge);
document.getElementById('j-verdict').addEventListener('change', renderJudge);
document.getElementById('j-problem').addEventListener('change', renderJudge);

/* ================= 异常处理 ================= */
async function renderExceptions() {
  const el = document.getElementById('exception-list');
  const cid = currentContestId();
  if (!cid) { el.innerHTML = '<div class="empty-tip">请先选择比赛</div>'; return; }
  try {
    const subs = await fetchSubmissions({});
    const cutoff = Date.now() - 10 * 60 * 1000;
    const abnormal = subs.filter(s => s.verdict === 'error' || (s.verdict === 'pending' && s.submit_time < cutoff));
    if (!abnormal.length) { el.innerHTML = '<div class="empty-tip">没有异常提交 🎉</div>'; return; }
    el.innerHTML = abnormal.map(submissionCard).join('');
    bindSubCards(el);
  } catch (err) { handleErr(err); }
}

document.getElementById('e-refresh').addEventListener('click', renderExceptions);
document.getElementById('e-rejudge-all').addEventListener('click', async () => {
  const cid = currentContestId();
  if (!cid) { toast('请先选择比赛', false); return; }
  try {
    const data = await API.apost('/api/admin/submissions/rejudge-error', { contest_id: cid });
    toast(`已提交 ${data.count} 个异常重判`);
    renderExceptions();
  } catch (err) { handleErr(err); }
});

/* ================= 次管理员管理（仅主管理员） ================= */
async function renderSubAdmins() {
  if (!A.isPrimary) return;
  const body = document.getElementById('subadmins-body');
  if (!body) return;
  try {
    A.subAdmins = await API.aget('/api/admin/sub-admins');
  } catch (err) { handleErr(err); return; }
  if (!A.subAdmins.length) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted)">暂无次管理员密码，可在上方生成</td></tr>';
    return;
  }
  body.innerHTML = A.subAdmins.map(sa => `
    <tr>
      <td>${sa.id}</td>
      <td style="font-family:Consolas,monospace;font-weight:600">${esc(sa.password)}</td>
      <td>${esc(sa.label || '—')}</td>
      <td>${fmtDate(sa.created_at)}</td>
      <td>${sa.last_login_at ? fmtDate(sa.last_login_at) : '<span style="color:var(--muted)">从未登录</span>'}</td>
      <td>
        <button class="btn ghost sm" data-sa-copy="${sa.id}">复制密码</button>
        <button class="btn red sm" data-sa-del="${sa.id}">删除</button>
      </td>
    </tr>`).join('');
  body.querySelectorAll('[data-sa-copy]').forEach(b => b.addEventListener('click', async () => {
    const row = A.subAdmins.find(x => String(x.id) === b.dataset.saCopy);
    if (!row) return;
    const ok = await copyText(row.password);
    toast(ok ? '已复制次管理员密码' : '复制失败，请手动长按密码复制', ok);
  }));
  body.querySelectorAll('[data-sa-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除该次管理员密码后，使用此密码登录的次管理员将立即失效并退出登录，确定删除？')) return;
    try {
      await API.adel('/api/admin/sub-admins/' + b.dataset.saDel);
      toast('已删除次管理员密码');
      await renderSubAdmins();
    } catch (err) { handleErr(err); }
  }));
}

document.getElementById('sa-go').addEventListener('click', async () => {
  if (!A.isPrimary) return;
  const label = document.getElementById('sa-label').value.trim();
  const count = parseInt(document.getElementById('sa-count').value, 10) || 1;
  const length = parseInt(document.getElementById('sa-len').value, 10) || 10;
  try {
    const data = await API.apost('/api/admin/sub-admins/generate', { label, count, length });
    const created = (data && data.created) || [];
    A.subAdminGenList = created;
    if (!created.length) { toast('生成失败，请重试', false); return; }
    const resEl = document.getElementById('sa-result');
    resEl.classList.remove('hidden');
    resEl.textContent = created.map(x => x.label ? `${x.label}：${x.password}` : x.password).join('　');
    document.getElementById('sa-ops').classList.remove('hidden');
    document.getElementById('sa-label').value = '';
    toast(`已生成 ${created.length} 个次管理员密码`);
    await renderSubAdmins();
  } catch (err) { handleErr(err); }
});

document.getElementById('sa-copy').addEventListener('click', async () => {
  if (!A.subAdminGenList.length) return;
  const ok = await copyText(A.subAdminGenList.map(x => x.password).join('\n'));
  toast(ok ? '已复制本次生成的次管理员密码' : '复制失败，请长按手动复制', ok);
});

document.getElementById('sa-copy-guide').addEventListener('click', async () => {
  if (!A.subAdminGenList.length) return;
  const baseUrl = (A.publicUrl || location.origin).replace(/\/$/, '');
  const lines = [
    `ACmath 次管理员后台：${baseUrl}/admin.html`,
    ...A.subAdminGenList.map(x => x.label ? `次管理员密码（${x.label}）：${x.password}` : `次管理员密码：${x.password}`)
  ];
  const ok = await copyText(lines.join('\n'));
  toast(ok ? '已复制次管理员登录指引' : '复制失败，请长按手动复制', ok);
});

document.getElementById('sa-refresh').addEventListener('click', () => {
  if (A.isPrimary) renderSubAdmins();
});

/* ================= 实时更新与移动端切后台恢复同步 ================= */
let adminVisBound = false;
function connectSocket() {
  if (A.socket) return;
  const socket = io({ auth: { token: API.adminToken() } });
  A.socket = socket;
  let hasConnectedOnce = false;
  socket.on('connect', () => {
    if (hasConnectedOnce && API.adminToken()) renderTab();
    hasConnectedOnce = true;
  });
  if (!adminVisBound) {
    adminVisBound = true;
    let lastHiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAt = Date.now();
      } else if (document.visibilityState === 'visible' && API.adminToken() && lastHiddenAt && Date.now() - lastHiddenAt > 5000) {
        lastHiddenAt = 0;
        renderTab();
      }
    });
  }
  socket.on('admin-revoked', data => {
    API.clearAdminToken();
    toast((data && data.reason) || '次管理员密码已被删除，已退出登录', false);
    showLogin();
  });
  socket.on('connect_error', err => {
    if (err && err.message === 'unauthorized' && API.adminToken()) {
      API.clearAdminToken();
      toast('管理员登录已失效，请重新登录', false);
      showLogin();
    }
  });
  socket.on('submission-new', () => {
    if (A.tab === 'judge' || A.tab === 'exceptions') renderTab();
    if (A.tab === 'users') renderUsers();
  });
  socket.on('submission-updated', () => {
    if (A.tab === 'judge' || A.tab === 'exceptions') renderTab();
  });
  socket.on('submission-deleted', () => {
    if (A.tab === 'judge' || A.tab === 'exceptions') renderTab();
  });
  socket.on('scoreboard', sb => {
    if (!sb || !sb.contest) return;
    if (String(sb.contest.id) !== String(currentContestId())) return;
    A.scoreboard = sb;
    renderAdminBoardView();
  });
}

/* 切换比赛时联动刷新，并记住选择（刷新后恢复） */
document.getElementById('contest-select').addEventListener('change', async () => {
  storageSet('acmath_admin_contest', document.getElementById('contest-select').value);
  await renderTab();
  refreshJudgeProblems();
});

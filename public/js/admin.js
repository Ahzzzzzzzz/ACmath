'use strict';

const A = {
  contests: [],
  problems: [],
  users: [],
  subAdmins: [],
  subAdminGenList: [],
  scoreboard: null,
  publicUrl: null,
  socket: null,
  tab: 'contests',
  genList: [],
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
const BASE_ADMIN_TABS = ['contests', 'problems', 'users', 'board', 'judge', 'exceptions', 'export'];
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
  await renderBoard();
  await renderJudge();
  await renderExceptions();
  await renderExport();
  if (A.isPrimary) await renderSubAdmins();
}

function renderTab() {
  if (A.tab === 'contests') renderContests();
  if (A.tab === 'problems') renderProblems();
  if (A.tab === 'users') renderUsers();
  if (A.tab === 'board') renderBoard();
  if (A.tab === 'judge') renderJudge();
  if (A.tab === 'exceptions') renderExceptions();
  if (A.tab === 'export') renderExport();
  if (A.tab === 'subadmins' && A.isPrimary) renderSubAdmins();
}

/* ================= 比赛管理 ================= */
async function renderContests() {
  const body = document.getElementById('contests-body');
  if (!A.contests.length) {
    body.innerHTML = '<tr><td colspan="6" style="text-align:center;color:var(--muted)">暂无比赛，先创建一个吧</td></tr>';
    return;
  }
  body.innerHTML = A.contests.map(c => `
    <tr>
      <td>${c.id}</td>
      <td>${esc(c.name)}</td>
      <td>${statusChip(c.status)}</td>
      <td>${fmtDate(c.start_time)}</td>
      <td>${fmtDate(c.end_time)}</td>
      <td>
        <button class="btn ghost sm" data-edit="${c.id}">编辑</button>
        ${A.isPrimary ? `<button class="btn red sm" data-del="${c.id}">删除</button>` : ''}
      </td>
    </tr>`).join('');
  body.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => openEditContest(parseInt(b.dataset.edit, 10))));
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除比赛将同时删除其题目、选手与提交记录，确定？')) return;
    try {
      await API.adel('/api/admin/contests/' + b.dataset.del);
      toast('已删除');
      await loadContests();
    } catch (err) { handleErr(err); }
  }));
}

function openEditContest(id) {
  const c = A.contests.find(x => x.id === id);
  const mask = openModal(`
    <h2>编辑比赛 #${c.id}</h2>
    <label>比赛名称</label><input type="text" id="e-name" value="${esc(c.name)}">
    <label>开始时间</label><input type="datetime-local" id="e-start" value="${datetimeLocal(c.start_time)}">
    <label>结束时间</label><input type="datetime-local" id="e-end" value="${datetimeLocal(c.end_time)}">
    <div class="actions">
      <button class="btn ghost" id="cancel">取消</button>
      <button class="btn" id="save">保存</button>
    </div>
  `);
  mask.querySelector('#cancel').addEventListener('click', closeModal);
  mask.querySelector('#save').addEventListener('click', async () => {
    try {
      const startMs = new Date(mask.querySelector('#e-start').value).getTime();
      const endMs = new Date(mask.querySelector('#e-end').value).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
        toast('请选择有效的起止时间', false);
        return;
      }
      const body = {
        name: mask.querySelector('#e-name').value,
        start_time: startMs,
        end_time: endMs
      };
      await API.aput('/api/admin/contests/' + id, body);
      toast('已保存');
      closeModal();
      await loadContests();
    } catch (err) { handleErr(err); }
  });
}

document.getElementById('c-create').addEventListener('click', async () => {
  const name = document.getElementById('c-name').value;
  const s = new Date(document.getElementById('c-start').value).getTime();
  const e = new Date(document.getElementById('c-end').value).getTime();
  if (!name || !s || !e) { toast('请填写名称与起止时间', false); return; }
  try {
    await API.apost('/api/admin/contests', { name, start_time: s, end_time: e });
    toast('比赛已创建');
    document.getElementById('c-name').value = '';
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

/* ================= 选手管理 ================= */
async function renderUsers() {
  const cid = currentContestId();
  const body = document.getElementById('users-body');
  if (!cid) { body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted)">请先选择比赛</td></tr>'; return; }
  try {
    A.users = await API.aget('/api/admin/users?contest_id=' + cid);
  } catch (err) { handleErr(err); return; }
  if (!A.users.length) {
    body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted)">暂无选手，先生成密码吧</td></tr>';
    return;
  }
  body.innerHTML = A.users.map(u => `
    <tr>
      <td>${u.id}</td>
      <td style="font-family:Consolas,monospace">${esc(u.password)}</td>
      <td>${esc(u.username || '（未设置）')}</td>
      <td>${u.sub_count}</td>
      <td>
        ${u.username ? `<button class="btn ghost sm" data-clear="${u.id}">清除用户名</button>` : ''}
        <button class="btn red sm" data-del="${u.id}">删除</button>
      </td>
    </tr>`).join('');
  body.querySelectorAll('[data-clear]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('清除用户名后该选手需重新登录并设置用户名，确定？')) return;
    try {
      await API.apost('/api/admin/users/' + b.dataset.clear + '/clear-username');
      toast('已清除');
      await renderUsers();
    } catch (err) { handleErr(err); }
  }));
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除选手将同时删除其所有提交，确定？')) return;
    try {
      await API.adel('/api/admin/users/' + b.dataset.del);
      toast('已删除');
      await renderUsers();
    } catch (err) { handleErr(err); }
  }));
}

document.getElementById('g-go').addEventListener('click', async () => {
  const cid = currentContestId();
  if (!cid) { toast('请先选择比赛', false); return; }
  const count = parseInt(document.getElementById('g-count').value, 10) || 10;
  const length = parseInt(document.getElementById('g-len').value, 10) || 8;
  try {
    const data = await API.apost('/api/admin/users/generate', { contest_id: cid, count, length });
    A.genList = data.created;
    if (!A.genList.length) { toast('生成失败：数量过多或冲突', false); return; }
    document.getElementById('g-result').classList.remove('hidden');
    document.getElementById('g-result').textContent = A.genList.join('　');
    document.getElementById('g-ops').classList.remove('hidden');
    toast(`已生成 ${A.genList.length} 个密码，请及时发放给选手`);
    await renderUsers();
  } catch (err) { handleErr(err); }
});

document.getElementById('g-copy').addEventListener('click', async () => {
  const ok = await copyText(A.genList.join('\n'));
  toast(ok ? '已复制到剪贴板' : '复制失败，请长按上方密码手动复制', ok);
});

document.getElementById('g-download').addEventListener('click', () => {
  const blob = new Blob([A.genList.join('\r\n')], { type: 'text/plain;charset=utf-8' });
  downloadBlob(blob, '选手密码.txt');
});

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
    el.innerHTML = '<div class="empty-tip">暂无选手数据（选手设置用户名后出现在榜单）。</div>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  const cStatus = (sb.contest && sb.contest.status) || 'running';
  const contestId = (sb.contest && sb.contest.id) || currentContestId();
  const statusText = cStatus === 'running' ? '进行中 · 实时榜单'
    : cStatus === 'upcoming' ? '未开始'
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
        <span class="board-stat">选手 <b>${userCount}</b></span>
        <span class="board-stat">通过 <b>${totalAc}</b></span>
        <span class="board-stat">提交 <b>${totalSub}</b></span>
      </div>
      <div class="board-legend">
        <span class="leg"><i class="sw fb">★</i>一血</span>
        <span class="leg"><i class="sw ac">+</i>通过</span>
        <span class="leg"><i class="sw wa">-</i>未通过</span>
        <span class="leg"><i class="sw pend">…</i>Pending...</span>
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
    return `
      <tr class="${trCls}">
        <td class="rank">${rankHtml}</td>
        <td class="name" title="${esc(r.username)}${userClickable ? ' · 点击查看该选手全部提交' : ''}"><span class="name-wrap"><button type="button" class="follow-star${isFollowed ? ' active' : ''}" data-follow-name="${esc(r.username)}" aria-label="${isFollowed ? '取消关注' : '关注'} ${esc(r.username)}" title="${isFollowed ? '点击取消关注' : '点击关注该选手'}">${isFollowed ? '★' : '☆'}</button><span class="name-text${userClickable ? ' clickable' : ''}"${userClickable ? ` data-sub-user="${r.userId}" role="button" tabindex="0"` : ''}>${esc(r.username)}</span></span></td>
        <td class="solved${r.solved === 0 ? ' zero' : ''}">${r.solved}</td>
        <td class="penalty">${Math.floor(r.penalty)}</td>
        ${cells}
      </tr>`;
  }).join('');

  const foot = sb.problems.length ? `
    <tfoot>
      <tr>
        <td class="foot-label" colspan="2">汇总统计</td>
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

/* ================= 导出报告 ================= */
async function renderExport() {
  const cid = currentContestId();
  const sel = document.getElementById('x-user');
  if (!cid) { sel.innerHTML = '<option value="">请先选择比赛</option>'; return; }
  try {
    const users = await API.aget('/api/admin/users?contest_id=' + cid);
    const list = users.filter(u => u.username);
    sel.innerHTML = '<option value="">选择选手…</option>' + list.map(u =>
      `<option value="${u.id}">${esc(u.username)}（${u.sub_count} 次提交）</option>`).join('');
  } catch (err) { handleErr(err); }
}

document.getElementById('x-download').addEventListener('click', async () => {
  const uid = document.getElementById('x-user').value;
  if (!uid) { toast('请先选择选手', false); return; }
  const btn = document.getElementById('x-download');
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在导出…';
  try {
    const res = await fetch(`/api/admin/export/${encodeURIComponent(uid)}/report.pdf`, {
      headers: { Authorization: 'Bearer ' + (API.adminToken() || '') }
    });
    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch { /* 非 JSON */ }
      const err = new Error((data && data.error) || `导出失败（${res.status}）`);
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename\*=UTF-8''([^;]+)/i);
    const fname = m ? decodeURIComponent(m[1]) : `提交报告-${uid}.pdf`;
    downloadBlob(blob, fname);
    toast('PDF 报告已开始下载');
  } catch (err) {
    handleErr(err, '导出 PDF 失败');
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
});

document.getElementById('x-download-all').addEventListener('click', async () => {
  const cid = currentContestId();
  if (!cid) { toast('请先选择比赛', false); return; }
  const btn = document.getElementById('x-download-all');
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = '正在打包导出…';
  try {
    const res = await fetch(`/api/admin/export/contest/${cid}/reports.zip`, {
      headers: { Authorization: 'Bearer ' + (API.adminToken() || '') }
    });
    if (!res.ok) {
      let data = null;
      try { data = await res.json(); } catch { /* 非 JSON */ }
      const err = new Error((data && data.error) || `导出失败（${res.status}）`);
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename\*=UTF-8''([^;]+)/i);
    const fname = m ? decodeURIComponent(m[1]) : `比赛${cid}-全部提交报告.zip`;
    downloadBlob(blob, fname);
    toast('批量导出成功');
  } catch (err) {
    handleErr(err, '批量导出失败');
  } finally {
    btn.disabled = false;
    btn.textContent = oldText;
  }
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

'use strict';

const A = {
  contests: [],
  problems: [],
  users: [],
  socket: null,
  tab: 'contests',
  genList: []
};

/* ================= 登录态 ================= */
function showLogin() {
  if (A.socket) { try { A.socket.close(); } catch { /* 忽略 */ } A.socket = null; }
  document.getElementById('dashboard').classList.add('hidden');
  document.getElementById('login-panel').classList.remove('hidden');
  setTimeout(() => document.getElementById('admin-pwd').focus(), 50);
}

// 统一错误处理：401 表示管理登录过期，自动回到登录页
function handleErr(err, fallback) {
  if (err && err.status === 401) {
    API.clearAdminToken();
    toast('管理员登录已过期，请重新登录', false);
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
      await loadContests(true); // token 无效会抛 401
      enterDashboard();
      return;
    } catch (err) {
      API.clearAdminToken();
    }
  }
  showLogin();
})();

async function doLogin() {
  const pwd = document.getElementById('admin-pwd').value;
  const btn = document.getElementById('admin-login-btn');
  btn.disabled = true;
  try {
    const data = await API.post('/api/admin/login', { password: pwd });
    API.setAdminToken(data.token);
    document.getElementById('login-panel').classList.add('hidden');
    await loadContests(true);
    enterDashboard();
  } catch (err) {
    toast((err && err.message) || '登录失败', false);
    btn.disabled = false;
  }
}

function enterDashboard() {
  document.getElementById('dashboard').classList.remove('hidden');
  bindTabs();
  connectSocket();
  // 恢复上次的标签页（默认比赛管理）
  const saved = localStorage.getItem('acmath_admin_tab');
  activateTab(ADMIN_TABS.includes(saved) ? saved : 'contests');
  renderAll();
}

/* ================= 通用 ================= */
function currentContestId() {
  const v = document.getElementById('contest-select').value;
  return v ? parseInt(v, 10) : null;
}

async function loadContests(silent) {
  A.contests = await API.aget('/api/admin/contests');
  const sel = document.getElementById('contest-select');
  // 优先恢复上次选中的比赛
  const prev = sel.value || localStorage.getItem('acmath_admin_contest');
  sel.innerHTML = A.contests.map(c =>
    `<option value="${c.id}">#${c.id} ${esc(c.name)}（${c.status === 'upcoming' ? '未开始' : c.status === 'running' ? '进行中' : '已结束'}）</option>`
  ).join('');
  if (prev && A.contests.some(c => String(c.id) === prev)) sel.value = prev;
  if (!silent) renderAll();
}

/* ================= 刷新后恢复上次所在标签页与所选比赛 ================= */
const ADMIN_TABS = ['contests', 'problems', 'users', 'judge', 'exceptions', 'export'];
function activateTab(tab) {
  A.tab = tab;
  localStorage.setItem('acmath_admin_tab', tab);
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('main section[id^="tab-"]').forEach(sec => {
    sec.classList.toggle('hidden', sec.id !== 'tab-' + tab);
  });
}

function bindTabs() {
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
  await renderJudge();
  await renderExceptions();
  await renderExport();
}

function renderTab() {
  if (A.tab === 'contests') renderContests();
  if (A.tab === 'problems') renderProblems();
  if (A.tab === 'users') renderUsers();
  if (A.tab === 'judge') renderJudge();
  if (A.tab === 'exceptions') renderExceptions();
  if (A.tab === 'export') renderExport();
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
        <button class="btn red sm" data-del="${c.id}">删除</button>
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
      const body = {
        name: mask.querySelector('#e-name').value,
        start_time: new Date(mask.querySelector('#e-start').value).getTime(),
        end_time: new Date(mask.querySelector('#e-end').value).getTime()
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
const pTypeRowToggle = () => {
  const t = document.getElementById('p-type').value;
  document.getElementById('p-answer-row').classList.toggle('hidden', t === 'proof');
  document.getElementById('p-rubric-row').classList.toggle('hidden', t !== 'proof');
};
document.getElementById('p-type').addEventListener('change', pTypeRowToggle);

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
  body.innerHTML = A.problems.map(p => `
    <tr>
      <td>${esc(p.letter)}</td>
      <td>${esc(p.title) || '（无标题）'}</td>
      <td>${typeName[p.type] || esc(p.type)}</td>
      <td>${p.statement_image ? `<a href="${tokenUrlAdmin(`/api/files/statements/${encodeURIComponent(p.statement_image)}`)}" target="_blank">查看</a>` : '—'}</td>
      <td style="max-width:220px;white-space:normal">${esc(p.answer_text || p.rubric || '—')}</td>
      <td>
        <button class="btn ghost sm" data-edit="${p.id}">编辑</button>
        <button class="btn red sm" data-del="${p.id}">删除</button>
      </td>
    </tr>`).join('');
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
  const mask = openModal(`
    <h2>编辑题目 ${esc(p.letter)}</h2>
    <label>题型</label>
    <select id="ep-type">
      <option value="choice" ${p.type === 'choice' ? 'selected' : ''}>选择题</option>
      <option value="blank" ${p.type === 'blank' ? 'selected' : ''}>填空题</option>
      <option value="proof" ${p.type === 'proof' ? 'selected' : ''}>大题</option>
    </select>
    <label>题目名称</label><input type="text" id="ep-title" value="${esc(p.title)}">
    <label>替换题面图片（可选）</label><input type="file" id="ep-stmt" accept="image/*">
    <label>标准答案</label><input type="text" id="ep-answer" value="${esc(p.answer_text || '')}">
    <label>评分要点（大题用）</label><textarea id="ep-rubric" rows="2">${esc(p.rubric || '')}</textarea>
    <div class="actions">
      <button class="btn ghost" id="cancel">取消</button>
      <button class="btn" id="save">保存</button>
    </div>
  `);
  mask.querySelector('#cancel').addEventListener('click', closeModal);
  mask.querySelector('#save').addEventListener('click', async () => {
    try {
      const fileInput = mask.querySelector('#ep-stmt');
      const hasFile = fileInput.files.length > 0;
      let form;
      if (hasFile) {
        const dataUrl = await fileToJpeg(fileInput.files[0]);
        form = new FormData();
        form.append('statement_image', dataUrlToBlob(dataUrl), 'statement.jpg');
        form.append('type', mask.querySelector('#ep-type').value);
        form.append('title', mask.querySelector('#ep-title').value);
        form.append('answer_text', mask.querySelector('#ep-answer').value);
        form.append('rubric', mask.querySelector('#ep-rubric').value);
      } else {
        form = {
          type: mask.querySelector('#ep-type').value,
          title: mask.querySelector('#ep-title').value,
          answer_text: mask.querySelector('#ep-answer').value,
          rubric: mask.querySelector('#ep-rubric').value
        };
      }
      await API.aput('/api/admin/problems/' + id, form, hasFile);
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
  const fileInput = document.getElementById('p-stmt');
  const hasFile = fileInput.files.length > 0;
  try {
    let payload;
    if (hasFile) {
      toast('正在压缩上传题面…');
      const dataUrl = await fileToJpeg(fileInput.files[0]);
      const form = new FormData();
      form.append('contest_id', String(cid));
      form.append('type', type);
      form.append('title', title);
      form.append('answer_text', document.getElementById('p-answer').value);
      form.append('rubric', document.getElementById('p-rubric').value);
      form.append('statement_image', dataUrlToBlob(dataUrl), 'statement.jpg');
      payload = form;
    } else {
      payload = {
        contest_id: cid, type, title,
        answer_text: document.getElementById('p-answer').value,
        rubric: document.getElementById('p-rubric').value
      };
    }
    const created = await API.apost('/api/admin/problems', payload, hasFile);
    toast(`题目 ${created.letter} 已添加`);
    document.getElementById('p-title').value = '';
    document.getElementById('p-answer').value = '';
    document.getElementById('p-rubric').value = '';
    fileInput.value = '';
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
  try {
    await navigator.clipboard.writeText(A.genList.join('\n'));
    toast('已复制到剪贴板');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = A.genList.join('\n');
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast('已复制到剪贴板');
  }
});

document.getElementById('g-download').addEventListener('click', () => {
  const blob = new Blob([A.genList.join('\r\n')], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = '选手密码.txt';
  a.click();
  URL.revokeObjectURL(a.href);
});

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
  const metaLine = [meta.provider, meta.model, meta.latencyMs != null ? `${meta.latencyMs}ms` : ''].filter(Boolean).join(' · ');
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
      ${s.answer_image ? `<img class="img" src="${tokenUrlAdmin(`/api/files/submissions/${encodeURIComponent(s.answer_image)}`)}" alt="提交图片">` : ''}
      ${s.judge_reason ? `<div class="reason">判题理由：${esc(s.judge_reason)}</div>` : ''}
      <div class="ops">
        <button class="btn green sm" data-act="AC">判为 AC</button>
        <button class="btn red sm" data-act="WA">判为 WA</button>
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
    const img = card.querySelector('.img');
    if (img) img.addEventListener('click', e => {
      img.style.maxWidth = img.style.maxWidth === '100%' ? '320px' : '100%';
      img.style.maxHeight = img.style.maxHeight === '100%' ? '220px' : '100%';
    });
  });
}

async function actJudge(id, verdict) {
  try {
    await API.apost(`/api/admin/submissions/${id}/judge`, { verdict, reason: '管理员手动判定' });
    toast(`已判为 ${verdict}`);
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

document.getElementById('x-download').addEventListener('click', () => {
  const uid = document.getElementById('x-user').value;
  if (!uid) { toast('请先选择选手', false); return; }
  window.open(`/api/admin/export/${uid}/report.pdf?token=${encodeURIComponent(API.adminToken() || '')}`, '_blank');
});

/* ================= 实时更新 ================= */
function connectSocket() {
  if (A.socket) return;
  const socket = io({ auth: { token: API.adminToken() } });
  A.socket = socket;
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
}

/* 切换比赛时联动刷新，并记住选择（刷新后恢复） */
document.getElementById('contest-select').addEventListener('change', async () => {
  localStorage.setItem('acmath_admin_contest', document.getElementById('contest-select').value);
  await renderTab();
  refreshJudgeProblems();
});

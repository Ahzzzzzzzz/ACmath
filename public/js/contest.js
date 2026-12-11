'use strict';

const state = {
  contest: null,
  me: null,
  problems: [],
  mine: [],            // 我的提交（含 verdict）
  scoreboard: null,
  tab: 'problems',
  socket: null
};

/* ================= 会话失效处理：被踢下线时带提示回登录页 ================= */
function sessionFail(err) {
  API.clearToken();
  const msg = (err && err.message) || '';
  if (msg.includes('其他设备')) localStorage.setItem('acmath_kick_msg', msg);
  location.href = 'index.html';
}

/* ================= 初始化 ================= */
(async function init() {
  const role = tokenRole();
  if (!role) { location.href = 'index.html'; return; }
  if (role === 'admin') { location.href = 'admin.html'; return; }
  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION} · ICPC 制考研数学训练`;
  document.getElementById('logout').addEventListener('click', e => {
    e.preventDefault();
    API.clearToken();
    location.href = 'index.html';
  });

  try {
    await loadContest();
  } catch (err) {
    if (err.status === 401) { sessionFail(err); return; }
    document.getElementById('problems').innerHTML = `<div class="empty-tip">加载失败：${esc(err.message)}</div>`;
    toast(err.message, false);
    return;
  }
  connectSocket();
  bindTabs();
  activateTab(storedTab('problems'));
  startClock();
  await refreshMine();
  renderProblems();
  renderRecords();
  loadScoreboard();
})();

async function loadContest() {
  const data = await API.get('/api/contest');
  state.contest = data.contest;
  state.me = data.me;
  state.problems = data.problems;
  document.getElementById('contest-name').textContent = state.contest.name;
  document.getElementById('who').textContent = state.me.username ? `选手：${state.me.username}` : '';
  renderBanner();
}

/* ================= 刷新后恢复上次所在标签页 ================= */
const CONTEST_TABS = ['problems', 'records', 'board'];
function storedTab(def) {
  const t = localStorage.getItem('acmath_tab');
  return CONTEST_TABS.includes(t) ? t : def;
}
function activateTab(tab) {
  state.tab = tab;
  localStorage.setItem('acmath_tab', tab);
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.getElementById('tab-problems').classList.toggle('hidden', tab !== 'problems');
  document.getElementById('tab-records').classList.toggle('hidden', tab !== 'records');
  document.getElementById('tab-board').classList.toggle('hidden', tab !== 'board');
}

function bindTabs() {
  document.querySelectorAll('.tabs button').forEach(btn => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });
}

function statusOf(c) { return statusOfAt(c, Date.now()); }
function statusOfAt(c, now) {
  if (now < c.start_time) return 'upcoming';
  if (now <= c.end_time) return 'running';
  return 'ended';
}

function renderBanner() {
  const el = document.getElementById('banner');
  const st = statusOf(state.contest);
  const map = {
    upcoming: `比赛尚未开始，开始后可浏览题目并提交。`,
    running: `比赛进行中，倒计时结束前可提交。`,
    ended: `比赛已结束，可以查看题目与提交记录，无法继续提交。`
  };
  el.innerHTML = `<div class="banner ${st}">${map[st]}</div>`;
}

/* ================= 倒计时（客户端按服务器时间校准） ================= */
let offsetMs = 0; // clientNow - serverNow
function startClock() {
  offsetMs = Date.now() - state.contest.server_time;
  tick();
  setInterval(tick, 500);
}
function tick() {
  const c = state.contest;
  const serverNow = Date.now() - offsetMs;
  const el = document.getElementById('clock');
  const label = document.getElementById('clock-label');
  if (serverNow < c.start_time) {
    el.textContent = fmtClock(c.start_time - serverNow);
    label.textContent = '距开始';
  } else if (serverNow <= c.end_time) {
    el.textContent = fmtClock(c.end_time - serverNow);
    label.textContent = '距结束';
  } else {
    el.textContent = '00:00:00';
    label.textContent = '已结束';
    const st = statusOf(c);
    if (document.getElementById('banner').querySelector('.banner')?.classList.contains('running')) renderBanner();
  }
}

/* ================= 题目列表 ================= */
async function refreshMine() {
  try {
    state.mine = await API.get('/api/submissions/mine');
  } catch (err) {
    if (err.status === 401) sessionFail(err);
    throw err;
  }
}

function myProblemStatus(pid) {
  const subs = state.mine.filter(s => s.problem_id === pid);
  if (subs.some(s => s.verdict === 'AC')) return 'AC';
  if (subs.some(s => s.verdict === 'pending')) return 'pending';
  if (subs.some(s => s.verdict === 'WA') && !subs.some(s => s.verdict === 'pending')) return 'WA';
  if (subs.some(s => s.verdict === 'error')) return 'error';
  return null;
}

function renderProblems() {
  const el = document.getElementById('problems');
  if (statusOf(state.contest) === 'upcoming') {
    el.innerHTML = '<div class="empty-tip">比赛尚未开始，题目将在开始后展示。</div>';
    return;
  }
  if (!state.problems.length) {
    el.innerHTML = '<div class="empty-tip">暂无题目。</div>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  el.innerHTML = state.problems.map(p => {
    const st = myProblemStatus(p.id);
    const chip = st === 'AC' ? '<span class="chip AC">AC</span>'
      : st === 'WA' ? '<span class="chip WA">WA</span>'
      : st === 'pending' ? '<span class="chip pending">判题中</span>'
      : st === 'error' ? '<span class="chip error">判题异常</span>'
      : '<span class="chip upcoming">未提交</span>';
    return `
      <div class="problem-card" data-id="${p.id}">
        <div class="status">${chip}</div>
        <div class="letter">${esc(p.letter)}</div>
        <div class="title">${esc(p.title) || '（无标题）'}</div>
        <div style="font-size:12px;color:var(--muted)">${typeName[p.type] || esc(p.type)}</div>
      </div>`;
  }).join('');
  el.querySelectorAll('.problem-card').forEach(card => {
    card.addEventListener('click', () => openProblem(parseInt(card.dataset.id, 10)));
  });
}

/* ================= 题目弹窗与提交 ================= */
function openProblem(pid) {
  const p = state.problems.find(x => x.id === pid);
  if (!p) return;
  const st = statusOf(state.contest);
  const canSubmit = st === 'running';
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  const typeHint = p.type === 'choice' ? '请输入你的选项（如 A）'
    : p.type === 'blank' ? '请输入你的答案（数字或表达式）'
    : '请上传你的解答过程图片';

  const mask = openModal(`
    <h2>${esc(p.letter)}. ${esc(p.title) || '题目'}</h2>
    <div style="font-size:13px;color:var(--muted);margin-bottom:8px">${typeName[p.type] || esc(p.type)}</div>
    <img class="statement-img hidden" id="stmt-img" alt="题面图片">
    ${p.type === 'proof'
      ? `<div id="submit-area">
           <input type="file" id="img-input" accept="image/*" capture="environment">
           <img class="preview-img hidden" id="preview" alt="预览">
         </div>`
      : `<div id="submit-area">
           <label>${typeHint}</label>
           <input type="text" id="ans-input" placeholder="${typeHint}" maxlength="500">
         </div>`}
    <div class="actions">
      <button class="btn ghost" id="close">关闭</button>
      <button class="btn" id="submit" ${canSubmit ? '' : 'disabled'}>${canSubmit ? '提交' : (st === 'upcoming' ? '比赛未开始' : '比赛已结束')}</button>
    </div>
  `);

  // 题面图片（若管理员上传了）
  const stmtImg = mask.querySelector('#stmt-img');
  if (p.statement_image) {
    stmtImg.src = tokenUrl(`/api/files/statements/${encodeURIComponent(p.statement_image)}`);
    stmtImg.classList.remove('hidden');
  }

  mask.querySelector('#close').addEventListener('click', closeModal);

  let pendingFile = null;
  if (p.type === 'proof') {
    const input = mask.querySelector('#img-input');
    const preview = mask.querySelector('#preview');
    input.addEventListener('change', () => {
      const file = input.files[0];
      if (!file) return;
      if (file.size > 20 * 1024 * 1024) { toast('图片超过 20MB', false); return; }
      pendingFile = file;
      preview.src = URL.createObjectURL(file);
      preview.classList.remove('hidden');
    });
  }

  mask.querySelector('#submit').addEventListener('click', async () => {
    const btn = mask.querySelector('#submit');
    btn.disabled = true;
    try {
      if (p.type === 'proof') {
        if (!pendingFile) { toast('请先选择解答图片', false); btn.disabled = false; return; }
        toast('正在压缩并上传…');
        const dataUrl = await fileToJpeg(pendingFile);
        const form = new FormData();
        form.append('problem_id', String(p.id));
        form.append('image', dataUrlToBlob(dataUrl), 'answer.jpg');
        await API.post('/api/submissions', form, true);
      } else {
        const val = mask.querySelector('#ans-input').value;
        if (!val.trim()) { toast('请填写答案', false); btn.disabled = false; return; }
        await API.post('/api/submissions', { problem_id: p.id, answer_text: val });
      }
      toast('已提交，等待 AI 判题…');
      closeModal();
      await refreshMine();
      renderProblems();
      renderRecords();
    } catch (err) {
      if (err.status === 401) { sessionFail(err); return; }
      toast(err.message, false);
      btn.disabled = false;
    }
  });
}

/* ================= 提交记录（不显示判题理由） ================= */
function renderRecords() {
  const body = document.getElementById('records-body');
  if (!state.mine.length) {
    body.innerHTML = '<tr><td colspan="4" style="text-align:center;color:var(--muted)">暂无提交</td></tr>';
    return;
  }
  body.innerHTML = state.mine.map(s => `
    <tr>
      <td>${fmtDate(s.submit_time)}</td>
      <td>${esc(s.letter)}. ${esc(s.title) || ''}</td>
      <td>${verdictChip(s.verdict)}</td>
      <td>${s.answer_image
        ? `<a href="${tokenUrl(`/api/files/submissions/${encodeURIComponent(s.answer_image)}`)}" target="_blank">查看图片</a>`
        : `<span style="color:var(--muted)">${esc(s.answer_text || '')}</span>`}</td>
    </tr>`).join('');
}

/* ================= 排行榜（ICPC 风格） ================= */
async function loadScoreboard() {
  try {
    state.scoreboard = await API.get('/api/scoreboard');
    renderBoard();
  } catch (err) {
    if (err.status === 401) { sessionFail(err); return; }
    document.getElementById('board').innerHTML = `<div class="empty-tip">排行榜加载失败：${esc(err.message)}</div>`;
  }
}

function renderBoard() {
  const sb = state.scoreboard;
  const el = document.getElementById('board');
  if (!sb || !sb.rows.length) {
    el.innerHTML = '<div class="empty-tip">暂无选手数据（选手设置用户名后出现在榜单）。</div>';
    return;
  }
  // CCPCOJ 风格：排名 | 用户名 | 解题数 | 罚时 | A B C D ...
  const head = `
    <tr>
      <th class="rank-h">排名</th>
      <th class="name">用户名</th>
      <th>解题数</th>
      <th>罚时</th>
      ${sb.problems.map(p => `<th>${esc(p.letter)}</th>`).join('')}
    </tr>`;
  const rows = sb.rows.map(r => {
    const cells = sb.problems.map(p => {
      const d = r.per[p.id];
      let html, cls;
      if (d.solved) {
        // AC：绿色，显示首次通过用时；一血用亮绿描边（不用蓝色）
        cls = sb.firstBlood[p.id] === r.userId ? 'cell ac fb' : 'cell ac';
        // 有错误尝试：用时缩小，上方显示 +N（N = AC 前的错误次数）
        html = d.wrongs > 0
          ? `<span class="stack"><span class="plus">+${d.wrongs}</span><span class="base">${esc(d.rawTime)}</span></span>`
          : esc(d.time);
      } else if (d.wrongs > 0) {
        // 错误尝试：红色，显示 -次数
        cls = 'cell wa';
        html = `-${d.wrongs}`;
      } else if (d.pending > 0) {
        cls = 'cell pend';
        html = '…';
      } else {
        cls = 'cell none';
        html = '·';
      }
      return `<td class="${cls}">${html}</td>`;
    }).join('');
    const isMe = r.userId === state.me.id;
    const rankCls = r.rank === 1 ? 'rank top1' : 'rank';
    return `
      <tr class="${isMe ? 'my-row' : ''}">
        <td class="${rankCls}">${r.rank}</td>
        <td class="name">${esc(r.username)}${isMe ? '（我）' : ''}</td>
        <td class="solved">${r.solved}</td>
        <td class="penalty">${Math.floor(r.penalty)}</td>
        ${cells}
      </tr>`;
  }).join('');
  el.innerHTML = `<table class="board">${head}${rows}</table>`;
}

/* ================= 实时通信 ================= */
function connectSocket() {
  const socket = io({ auth: { token: API.token() } });
  state.socket = socket;
  socket.on('connect', () => { /* 已连接 */ });
  socket.on('scoreboard', sb => {
    state.scoreboard = sb;
    renderBoard();
  });
  socket.on('judged', async () => {
    try {
      await refreshMine();
      renderProblems();
      renderRecords();
      if (!state.scoreboard) await loadScoreboard();
    } catch { /* 会话已失效时 refreshMine 会跳转 */ }
  });
  socket.on('submitted', async () => {
    try {
      await refreshMine();
      renderProblems();
      renderRecords();
    } catch { /* 会话已失效时 refreshMine 会跳转 */ }
  });
  socket.on('disconnect', () => { /* 网络断开 */ });
}

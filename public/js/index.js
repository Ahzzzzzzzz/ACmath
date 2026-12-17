'use strict';

(async function init() {
  // 被踢下线的提示（该账号已在其他设备登录）
  const kick = localStorage.getItem('acmath_kick_msg');
  if (kick) {
    localStorage.removeItem('acmath_kick_msg');
    setTimeout(() => toast(kick, false), 400);
  }
  // 只有选手令牌才默认跳转到比赛页；管理员令牌或显式浏览列表（?browse=1）停留在本页
  const browse = new URLSearchParams(location.search).has('browse');
  if (tokenRole() === 'user' && !browse) { location.href = 'contest.html'; return; }
  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION} · ICPC 制考研数学训练`;
  const listEl = document.getElementById('contest-list');
  try {
    const contests = await API.get('/api/contests');
    if (!contests.length) {
      listEl.innerHTML = '<div class="empty-tip">暂无比赛，请等待管理员创建。</div>';
      return;
    }
    listEl.innerHTML = contests.map(c => `
      <div class="contest-card" data-id="${c.id}">
        ${statusChip(c.status)}
        <div class="name">${esc(c.name)}</div>
        <div class="time">${fmtDate(c.start_time)} ～ ${fmtDate(c.end_time)}</div>
        ${c.status === 'ended' ? '<div class="card-hint">点击直接进入查看题目、终榜与他人提交，选手可凭密码导出 PDF →</div>' : ''}
      </div>
    `).join('');
    listEl.querySelectorAll('.contest-card').forEach(card => {
      card.addEventListener('click', () => {
        const cid = parseInt(card.dataset.id, 10);
        const contest = contests.find(c => c.id === cid);
        if (!contest) return;
        if (contest.status === 'ended') {
          location.href = `contest.html?contest_id=${cid}`;
          return;
        }
        showLogin(cid, contest);
      });
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-tip">加载失败：${esc(err.message)}</div>`;
  }
})();

function showLogin(contestId, contest) {
  const mask = openModal(`
    <h2>${esc(contest.name)}</h2>
    <p style="color:var(--muted);font-size:13px;margin-bottom:12px">${fmtDate(contest.start_time)} ～ ${fmtDate(contest.end_time)}</p>
    <label>选手密码</label>
    <input type="password" id="pwd" placeholder="请输入你的选手密码" autocomplete="off">
    <div class="actions">
      <button class="btn ghost" id="cancel">取消</button>
      <button class="btn" id="go">进入比赛</button>
    </div>
  `);
  const pwd = mask.querySelector('#pwd');
  mask.querySelector('#cancel').addEventListener('click', closeModal);
  const submit = async () => {
    const btn = mask.querySelector('#go');
    btn.disabled = true;
    try {
      const data = await API.post('/api/login', { contest_id: contestId, password: pwd.value });
      API.setToken(data.token);
      if (data.needs_username) {
        await askUsername();
      } else {
        location.href = 'contest.html';
      }
    } catch (err) {
      toast(err.message, false);
      btn.disabled = false;
    }
  };
  mask.querySelector('#go').addEventListener('click', submit);
  pwd.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
  setTimeout(() => pwd.focus(), 50);
}

function askUsername() {
  return new Promise(resolve => {
    const mask = openModal(`
      <h2>设置用户名</h2>
      <p style="color:var(--muted);font-size:13px">首次登录请设置用户名（不超过 20 个字符，不与其他选手重复，设置后不可修改）。</p>
      <label>用户名</label>
      <input type="text" id="uname" placeholder="例如：ZhangSan" maxlength="20" autocomplete="off">
      <div class="actions">
        <button class="btn ghost" id="u-logout">退出登录</button>
        <button class="btn" id="ok">确定</button>
      </div>
    `, { closable: false });
    const input = mask.querySelector('#uname');
    const ok = mask.querySelector('#ok');
    mask.querySelector('#u-logout').addEventListener('click', () => {
      API.clearToken();
      closeModal();
      resolve();
    });
    const submit = async () => {
      ok.disabled = true;
      try {
        await API.post('/api/username', { username: input.value });
        toast('用户名设置成功');
        closeModal();
        location.href = 'contest.html';
        resolve();
      } catch (err) {
        if (err && err.status === 401) {
          API.clearToken();
          closeModal();
          toast(err.message || '登录已失效，请重新登录', false);
          resolve();
          return;
        }
        toast((err && err.message) || '设置失败', false);
        ok.disabled = false;
        input.focus();
      }
    };
    ok.addEventListener('click', submit);
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && !ok.disabled) submit(); });
    setTimeout(() => input.focus(), 50);
  });
}

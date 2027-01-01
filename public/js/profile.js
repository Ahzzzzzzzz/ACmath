'use strict';

const profState = {
  viewer: null,
  profile: null,
  targetKey: null
};

(async function init() {
  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION}`;

  if (API.token() && tokenRole() !== 'account') {
    API.clearToken();
  }

  const params = new URLSearchParams(location.search);
  profState.targetKey = (params.get('id') || params.get('username') || '').trim() || null;

  await refreshAll();
})();

async function refreshAll() {
  await loadViewer();
  await loadProfile();
}

async function loadViewer() {
  if (tokenRole() !== 'account') {
    profState.viewer = null;
    renderTopbarAuth();
    return;
  }
  try {
    profState.viewer = await API.get('/api/auth/me');
  } catch (err) {
    profState.viewer = null;
    if (err && err.status === 401) API.clearToken();
  }
  renderTopbarAuth();
}

function renderTopbarAuth() {
  const el = document.getElementById('nav-auth');
  if (!el) return;
  if (profState.viewer) {
    const a = profState.viewer;
    el.innerHTML = `
      ${profState.targetKey && String(profState.targetKey) !== String(a.id) && profState.targetKey.toLowerCase() !== a.username.toLowerCase()
        ? '<a class="btn-link" href="profile.html">我的主页</a>'
        : `<span class="who">账号：${esc(a.username)}</span>`}
      <a class="btn-link" href="#" id="nav-logout">退出</a>
    `;
    el.querySelector('#nav-logout').addEventListener('click', e => {
      e.preventDefault();
      API.clearToken();
      profState.viewer = null;
      toast('已退出登录');
      refreshAll();
    });
  } else {
    el.innerHTML = `
      <button type="button" class="btn-link btn-link-btn" id="nav-login">登录</button>
      <button type="button" class="btn-link btn-link-btn btn-link-accent" id="nav-register">注册</button>
    `;
    el.querySelector('#nav-login').addEventListener('click', () => {
      openAuthModal({ initialTab: 'login', onSuccess: () => refreshAll() });
    });
    el.querySelector('#nav-register').addEventListener('click', () => {
      openAuthModal({ initialTab: 'register', onSuccess: () => refreshAll() });
    });
  }
}

async function loadProfile() {
  const root = document.getElementById('profile-root');
  if (!profState.targetKey && !profState.viewer) {
    document.title = '个人主页 · ACmath';
    root.innerHTML = `
      <div class="card records-notice">
        <p>登录后可查看你的个人主页、Rating 变化曲线与历史参赛记录。</p>
        <div style="margin-top:14px;display:inline-flex;gap:10px;flex-wrap:wrap;justify-content:center">
          <button type="button" class="btn" id="p-login-btn">登录 / 注册</button>
          <a class="btn ghost" href="index.html">返回首页</a>
        </div>
      </div>`;
    root.querySelector('#p-login-btn').addEventListener('click', () => {
      openAuthModal({ initialTab: 'login', onSuccess: () => refreshAll() });
    });
    return;
  }

  try {
    const url = profState.targetKey
      ? `/api/profile/${encodeURIComponent(profState.targetKey)}`
      : '/api/profile/me';
    profState.profile = await API.get(url);
    renderProfile();
  } catch (err) {
    root.innerHTML = `
      <div class="card records-notice">
        <p>${esc((err && err.message) || '加载个人主页失败')}</p>
        <a class="btn ghost" href="index.html" style="margin-top:12px">返回首页</a>
      </div>`;
  }
}

function renderProfile() {
  const root = document.getElementById('profile-root');
  const data = profState.profile;
  if (!data || !data.account) return;

  const acct = data.account;
  const stats = data.stats || {};
  const history = data.rating_history || [];
  const contests = data.contests || [];

  const tier = ratingTierInfo(acct.rating, acct.rated_contests);
  const maxTier = ratingTierInfo(acct.max_rating, acct.rated_contests);
  const rVal = Math.round(Number.isFinite(Number(acct.rating)) ? Number(acct.rating) : 0);
  const maxVal = Math.round(Number.isFinite(Number(acct.max_rating)) ? Number(acct.max_rating) : 0);
  const avatarTxt = (acct.username || '?').trim().slice(0, 2).toUpperCase();
  const acRate = stats.total_submissions > 0
    ? Math.round((stats.accepted_submissions / stats.total_submissions) * 100)
    : 0;

  document.title = `${acct.username} · 个人主页 · ACmath`;

  const rankText = stats.rating_rank != null
    ? `全站 Rating 第 ${stats.rating_rank} / ${stats.total_rated_users} 名`
    : '尚未参加已结算的 Rated 比赛';

  root.innerHTML = `
    <div class="card">
      <div class="profile-hero">
        <div class="profile-avatar av-${esc(tier.key)}">${esc(avatarTxt)}</div>
        <div class="profile-identity">
          <div class="profile-name-row">
            <span class="profile-name rt-${esc(tier.key)}">${esc(acct.username)}</span>
            ${acct.is_self ? '<span class="chip registered">本人主页</span>' : ''}
            ${acct.disabled ? '<span class="chip disabled-acct">已禁用</span>' : ''}
          </div>
          <div class="profile-meta">
            <span>${esc(rankText)}</span>
            <span>注册于 ${acct.created_at ? fmtDate(acct.created_at).slice(0, 10) : '—'}</span>
            ${acct.is_self && acct.email ? `<span>邮箱：${esc(acct.email)}</span>` : ''}
          </div>
        </div>
      </div>

      <div class="profile-stats-grid">
        <div class="p-stat-card">
          <div class="p-stat-label">当前 Rating</div>
          <div class="p-stat-val rt-${esc(tier.key)}">${rVal}</div>
          ${stats.rating_rank != null ? `<div class="p-stat-sub">全站第 ${stats.rating_rank} / ${stats.total_rated_users} 名</div>` : ''}
        </div>
        <div class="p-stat-card">
          <div class="p-stat-label">历史最高 Rating</div>
          <div class="p-stat-val rt-${esc(maxTier.key)}">${maxVal}</div>
          <div class="p-stat-sub">${stats.best_rank != null ? `历史最佳排名 #${stats.best_rank}` : '暂无完赛排名'}</div>
        </div>
        <div class="p-stat-card">
          <div class="p-stat-label">参赛场次</div>
          <div class="p-stat-val">${stats.total_contests || 0}</div>
          <div class="p-stat-sub">其中 Rated 已结算 ${stats.rated_contests || 0} 场</div>
        </div>
        <div class="p-stat-card">
          <div class="p-stat-label">累计解题</div>
          <div class="p-stat-val">${stats.solved_problems || 0}</div>
          <div class="p-stat-sub">${stats.total_submissions > 0 ? `共 ${stats.total_submissions} 次提交 · 通过率 ${acRate}%` : '暂无提交记录'}</div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Rating 变化曲线</h2>
      <div id="rating-chart-box"></div>
    </div>

    <div class="card">
      <h2>参赛与 Rating 历史</h2>
      ${renderContestHistoryTable(contests)}
    </div>
  `;

  renderRatingChart(document.getElementById('rating-chart-box'), history);
}

function renderContestHistoryTable(contests) {
  if (!contests.length) {
    return '<div class="empty-tip">尚未报名参加任何比赛。</div>';
  }
  const rowsHtml = contests.map(c => {
    const rankStr = c.status === 'upcoming'
      ? (c.expected_rank != null ? `预期 #${c.expected_rank}` : '—')
      : (c.rank != null
        ? `#${c.rank} / ${c.participant_count}${c.expected_rank != null ? ` <span style="color:var(--muted);font-size:12px">(预期 #${c.expected_rank})</span>` : ''}`
        : '—');
    const solvedStr = c.status === 'upcoming' ? '—' : `${c.solved} 题 / ${c.penalty} 分`;
    let perfStr = '<span style="color:var(--muted)">—</span>';
    let changeStr = '<span style="color:var(--muted)">—</span>';
    if (c.rating_change) {
      const rc = c.rating_change;
      perfStr = `<span style="font-family:Consolas,monospace;font-weight:700">${rc.performance}</span>`;
      changeStr = `${fmtRatingDelta(rc.delta)} <span style="font-size:12px;color:var(--muted)">(${rc.old_rating}→${rc.new_rating})</span>`;
    } else if (c.is_rated && c.user_is_rated === false) {
      changeStr = '<span style="color:var(--muted);font-size:12px">个人 Unrated</span>';
    } else if (c.is_rated && c.status === 'ended') {
      changeStr = '<span style="color:var(--warn);font-size:12px">待管理员结算</span>';
    }
    const modeChip = (c.is_rated && c.user_is_rated === false)
      ? '<span class="chip unrated">个人 Unrated</span>'
      : ratedBadge(c.is_rated, c.rating_applied);
    return `
      <tr>
        <td><a href="contest.html?contest_id=${encodeURIComponent(c.contest_id)}" style="font-weight:600">${esc(c.contest_name)}</a></td>
        <td>${modeChip}</td>
        <td>${statusChip(c.status)}</td>
        <td style="font-family:Consolas,monospace">${rankStr}</td>
        <td style="font-family:Consolas,monospace">${solvedStr}</td>
        <td>${perfStr}</td>
        <td>${changeStr}</td>
      </tr>`;
  }).join('');

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>比赛</th>
            <th>性质</th>
            <th>状态</th>
            <th>排名（预期）</th>
            <th>解题 / 罚时</th>
            <th>表现分</th>
            <th>Rating 变化</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>`;
}

/* ---------- 原生 SVG Rating 曲线图（含段位色带背景与交互式节点详情） ---------- */
function renderRatingChart(container, history) {
  if (!container) return;
  if (!history.length) {
    container.innerHTML = '<div class="empty-tip" style="padding:28px 12px">尚未参加已结算的 Rated 比赛，完成首场 Rated 比赛并由管理员结算后将自动生成 Rating 曲线。</div>';
    return;
  }

  const W = 760;
  const H = 270;
  const padL = 52;
  const padR = 24;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = history.map(h => h.new_rating);
  let minY = Math.min(...vals) - 100;
  let maxY = Math.max(...vals, 800) + 150;
  minY = Math.max(0, Math.floor(minY / 100) * 100);
  maxY = Math.ceil(maxY / 100) * 100;
  if (maxY - minY < 400) { maxY = minY + 400; }

  const yOf = r => padT + ((maxY - r) / (maxY - minY)) * plotH;

  // 颜色区间背景色带
  const bands = [
    { lo: 0, hi: 1200, fill: '#f3f4f6' },
    { lo: 1200, hi: 1400, fill: '#ecfdf5' },
    { lo: 1400, hi: 1600, fill: '#ecfeff' },
    { lo: 1600, hi: 1900, fill: '#eff6ff' },
    { lo: 1900, hi: 2100, fill: '#f5f3ff' },
    { lo: 2100, hi: 2400, fill: '#fffbeb' },
    { lo: 2400, hi: 9999, fill: '#fef2f2' }
  ];
  const bandsSvg = bands.map(b => {
    const top = Math.min(maxY, b.hi);
    const bot = Math.max(minY, b.lo);
    if (top <= bot) return '';
    const y = yOf(top);
    const h = yOf(bot) - y;
    return `<rect x="${padL}" y="${y.toFixed(1)}" width="${plotW}" height="${h.toFixed(1)}" fill="${b.fill}" />`;
  }).join('');

  // Y 轴刻度线（覆盖 0 起步到高分段）
  const ticks = [0, 300, 600, 900, 1200, 1400, 1600, 1900, 2100, 2400, 2700, 3000].filter(v => v >= minY && v <= maxY);
  const gridSvg = ticks.map(v => {
    const y = yOf(v);
    const isBase = v === 0 || v === 1200;
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}"
            stroke="${isBase ? '#94a3b8' : '#cbd5e1'}" stroke-width="${isBase ? 1.1 : 0.8}"
            ${v === 0 ? '' : 'stroke-dasharray="3 3"'} />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#64748b" font-family="Consolas,monospace">${v}</text>
    `;
  }).join('');

  // 构建坐标点（仅展示已结算场次的节点，不额外显示初始分节点）
  const pts = history.map((h, idx) => {
    const x = history.length === 1
      ? padL + plotW * 0.5
      : padL + (idx / (history.length - 1)) * plotW;
    return { x, y: yOf(h.new_rating), h, idx };
  });

  const lineSvg = history.length > 1
    ? `<polyline points="${pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="#1e4f8f" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`
    : '';

  // X 轴标签（稀疏显示防止重叠）
  const labelStep = Math.max(1, Math.ceil(pts.length / 6));
  const xLabelsSvg = pts.map((p, idx) => {
    if (idx !== 0 && idx !== pts.length - 1 && idx % labelStep !== 0) return '';
    const d = new Date(p.h.end_time || p.h.settled_at);
    const label = `${d.getMonth() + 1}/${d.getDate()}`;
    return `<text x="${p.x.toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="11" fill="#64748b" font-family="Consolas,monospace">${label}</text>`;
  }).join('');

  const dotsSvg = pts.map(p => {
    const tier = ratingTierInfo(p.h.new_rating, 1);
    return `
      <circle class="rc-dot" data-rc-idx="${p.idx}" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5"
              fill="#ffffff" stroke="${tier.color}" stroke-width="2.6" />
    `;
  }).join('');

  container.innerHTML = `
    <div class="rating-chart-wrap">
      <svg class="rating-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Rating 变化曲线图">
        <rect x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="#ffffff" stroke="#e2e8f0" />
        ${bandsSvg}
        ${gridSvg}
        ${lineSvg}
        ${xLabelsSvg}
        ${dotsSvg}
      </svg>
    </div>
    <div class="chart-tooltip" id="rc-tooltip"></div>
  `;

  const tipEl = container.querySelector('#rc-tooltip');
  const showIdx = idx => {
    const h = history[idx];
    if (!h || !tipEl) return;
    tipEl.innerHTML = `
      <div>
        <a href="contest.html?contest_id=${encodeURIComponent(h.contest_id)}"><b>${esc(h.contest_name)}</b></a>
        <span style="color:var(--muted);margin-left:8px">${fmtDate(h.end_time || h.settled_at).slice(0, 10)}</span>
      </div>
      <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
        <span>排名 <b>#${h.rank}</b> / ${h.total_participants}（预期 #${h.expected_rank}）</span>
        <span>表现分 <b>${h.performance}</b></span>
        <span>${h.old_rating} → <b>${h.new_rating}</b> (${fmtRatingDelta(h.delta)})</span>
      </div>
    `;
  };

  container.querySelectorAll('.rc-dot').forEach(dot => {
    const idx = parseInt(dot.dataset.rcIdx, 10);
    dot.addEventListener('mouseenter', () => showIdx(idx));
    dot.addEventListener('click', () => showIdx(idx));
  });
  showIdx(history.length - 1);
}

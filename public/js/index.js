'use strict';

const homeState = {
  account: null,
  contests: [],
  tab: 'contests',
  leaderboardLoaded: false
};

(async function init() {
  const kick = storageGet('acmath_kick_msg');
  if (kick) {
    storageRemove('acmath_kick_msg');
    setTimeout(() => toast(kick, false), 350);
  }
  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION}`;

  // 旧版按比赛密码颁发的 token 自动清理
  if (API.token() && tokenRole() !== 'account') {
    API.clearToken();
  }

  bindHomeTabs();
  const lbRefresh = document.getElementById('rating-lb-refresh');
  if (lbRefresh) lbRefresh.addEventListener('click', loadRatingLeaderboard);

  await refreshAll();
})();

function bindHomeTabs() {
  document.querySelectorAll('#home-tabs button').forEach(btn => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.homeTab;
      homeState.tab = tab;
      document.querySelectorAll('#home-tabs button').forEach(b => b.classList.toggle('active', b.dataset.homeTab === tab));
      document.getElementById('home-tab-contests').classList.toggle('hidden', tab !== 'contests');
      document.getElementById('home-tab-ratings').classList.toggle('hidden', tab !== 'ratings');
      if (tab === 'ratings') loadRatingLeaderboard();
    });
  });
}

async function loadRatingLeaderboard() {
  const body = document.getElementById('rating-lb-body');
  if (!body) return;
  try {
    const rows = await API.get('/api/rating/leaderboard');
    homeState.leaderboardLoaded = true;
    if (!rows.length) {
      body.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted)">暂无注册选手</td></tr>';
      return;
    }
    body.innerHTML = rows.map(u => {
      const tier = ratingTierInfo(u.rating, u.rated_contests);
      const isMe = homeState.account && homeState.account.id === u.id;
      const rankCell = u.rank != null
        ? (u.rank <= 3 ? `<span class="rank-badge r${u.rank}">${u.rank}</span>` : String(u.rank))
        : '<span style="color:var(--muted)">—</span>';
      const maxTier = ratingTierInfo(u.max_rating, u.rated_contests);
      const rVal = Math.round(Number.isFinite(Number(u.rating)) ? Number(u.rating) : 0);
      const maxVal = Math.round(Number.isFinite(Number(u.max_rating)) ? Number(u.max_rating) : 0);
      return `
        <tr class="${isMe ? 'my-row' : ''}">
          <td style="font-family:Consolas,monospace;font-weight:700">${rankCell}</td>
          <td>
            <a class="lb-user-link rt-${esc(tier.key)}" href="profile.html?id=${encodeURIComponent(u.id)}">${esc(u.username)}</a>
          </td>
          <td style="font-family:Consolas,monospace;font-weight:800" class="rt-${esc(tier.key)}">${rVal}</td>
          <td style="font-family:Consolas,monospace;font-weight:700" class="rt-${esc(maxTier.key)}">${maxVal}</td>
          <td>${u.rated_contests || 0}</td>
        </tr>`;
    }).join('');
  } catch (err) {
    body.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--muted)">加载失败：${esc((err && err.message) || '请稍后重试')}</td></tr>`;
  }
}

async function refreshAccount() {
  if (tokenRole() !== 'account') {
    homeState.account = null;
    renderTopbarAuth();
    return;
  }
  try {
    homeState.account = await API.get('/api/auth/me');
  } catch (err) {
    homeState.account = null;
    if (err && err.status === 401) {
      API.clearToken();
      if (err.message && (err.message.includes('其他设备') || err.message.includes('禁用'))) {
        toast(err.message, false);
      }
    }
  }
  renderTopbarAuth();
}

function renderTopbarAuth() {
  const el = document.getElementById('nav-auth');
  if (!el) return;
  if (homeState.account) {
    const a = homeState.account;
    const tier = ratingTierInfo(a.rating, a.rated_contests);
    const rVal = Math.round(Number.isFinite(Number(a.rating)) ? Number(a.rating) : 0);
    el.innerHTML = `
      <a class="who-link" href="profile.html" title="查看个人主页与 Rating 曲线">
        <span>${esc(a.username)} (${rVal})</span>
        <span class="who-tier-dot rt-dot-${esc(tier.key)}"></span>
      </a>
      <a class="btn-link" href="profile.html">个人主页</a>
      <a class="btn-link" href="#" id="nav-logout">退出</a>
    `;
    el.querySelector('#nav-logout').addEventListener('click', e => {
      e.preventDefault();
      API.clearToken();
      homeState.account = null;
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

async function refreshAll() {
  await refreshAccount();
  await loadContests();
}

async function loadContests() {
  const listEl = document.getElementById('contest-list');
  try {
    homeState.contests = await API.get('/api/contests');
    renderContests();
  } catch (err) {
    listEl.innerHTML = `<div class="empty-tip">加载失败：${esc((err && err.message) || '请稍后重试')}</div>`;
  }
}

function renderContests() {
  const listEl = document.getElementById('contest-list');
  const contests = homeState.contests;
  if (!contests.length) {
    listEl.innerHTML = '<div class="empty-tip">暂无比赛，请等待管理员创建。</div>';
    return;
  }

  listEl.innerHTML = contests.map(c => {
    const count = Number(c.participant_count) || 0;
    const maxP = c.max_participants;
    const isFull = Boolean(c.is_full || (maxP != null && maxP > 0 && count >= maxP));
    const countText = maxP ? `${count} / ${maxP}` : `${count} / 不限`;
    let actionsHtml = '';
    if (c.status === 'upcoming') {
      if (homeState.account && c.registered) {
        actionsHtml = `
          <button type="button" class="btn sm" data-enter="${c.id}">进入候场</button>
          ${c.is_rated ? `<button type="button" class="btn ghost sm" data-switch-mode="${c.id}">切换 ${c.registered_rated ? 'Unrated' : 'Rated'}</button>` : ''}
          <button type="button" class="btn ghost sm" data-unreg="${c.id}">取消报名</button>
        `;
      } else if (isFull) {
        actionsHtml = `<button type="button" class="btn sm" disabled>名额已满</button>`;
      } else if (homeState.account) {
        actionsHtml = `<button type="button" class="btn-cf-reg" data-reg="${c.id}">报名 »</button>`;
      } else {
        actionsHtml = `<button type="button" class="btn-cf-reg" data-login-reg="${c.id}">报名 »</button>`;
      }
    } else if (c.status === 'running') {
      if (c.registered) {
        actionsHtml = `<button type="button" class="btn sm" data-enter="${c.id}">进入比赛</button>`;
      } else {
        actionsHtml = `<span class="card-closed-tip" style="margin-left:0">报名已截止</span>`;
      }
    }

    const regBadgeHtml = c.registered
      ? `<span class="chip registered">${c.is_rated ? (c.registered_rated ? '已报名 · Rated' : '已报名 · Unrated') : '已报名'}</span>`
      : '';
    const authorText = (c.author && c.author.trim()) ? c.author.trim() : '—';

    return `
      <div class="contest-card" data-id="${c.id}">
        <div class="contest-card-top">
          <div class="contest-card-badges">
            ${statusChip(c.status)}
            ${ratedBadge(c.is_rated, c.rating_applied)}
            ${regBadgeHtml}
            ${c.status === 'upcoming' && !c.registered && isFull ? '<span class="chip full">名额已满</span>' : ''}
          </div>
          <span class="contest-card-count">${countText}</span>
        </div>
        <div class="name">${esc(c.name)}</div>
        <div class="time">${fmtDate(c.start_time)} ～ ${fmtDate(c.end_time)}</div>
        <div class="contest-card-footer">
          <div class="contest-card-ops">${actionsHtml}</div>
          <span class="contest-card-author" title="出题人：${esc(authorText)}">出题人：${esc(authorText)}</span>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.contest-card').forEach(card => {
    const cid = parseInt(card.dataset.id, 10);
    card.addEventListener('click', e => {
      if (e.target.closest('button')) return;
      location.href = `contest.html?contest_id=${cid}`;
    });
  });

  listEl.querySelectorAll('[data-enter]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      location.href = `contest.html?contest_id=${encodeURIComponent(btn.dataset.enter)}`;
    });
  });

  listEl.querySelectorAll('[data-reg]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      const cid = parseInt(btn.dataset.reg, 10);
      const contest = contests.find(x => x.id === cid);
      await startRegisterContest(contest, btn);
    });
  });

  listEl.querySelectorAll('[data-switch-mode]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const cid = parseInt(btn.dataset.switchMode, 10);
      const contest = contests.find(x => x.id === cid);
      if (!contest) return;
      openRegisterModeModal(contest, {
        initialRated: Boolean(contest.registered_rated),
        isEdit: true,
        onConfirm: async isRated => {
          await API.put(`/api/contests/${cid}/register`, { is_rated: isRated });
          toast(`已切换为 ${isRated ? 'Rated' : 'Unrated'} 模式`);
          await loadContests();
        }
      });
    });
  });

  listEl.querySelectorAll('[data-unreg]').forEach(btn => {
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      await doUnregisterContest(parseInt(btn.dataset.unreg, 10), btn);
    });
  });

  listEl.querySelectorAll('[data-login-reg]').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const cid = parseInt(btn.dataset.loginReg, 10);
      const contest = contests.find(x => x.id === cid);
      openAuthModal({
        initialTab: 'login',
        hint: contest ? `请先登录或注册个人账户，再报名参加「${contest.name}」` : '请先登录或注册个人账户后报名',
        onSuccess: async () => {
          await refreshAll();
          const fresh = homeState.contests.find(x => x.id === cid) || contest;
          if (!fresh || fresh.registered || fresh.status !== 'upcoming' || fresh.is_full) return;
          await startRegisterContest(fresh, null);
        }
      });
    });
  });
}

async function startRegisterContest(contest, btn) {
  if (!contest) return;
  if (contest.is_rated) {
    openRegisterModeModal(contest, {
      initialRated: true,
      onConfirm: async isRated => {
        await doRegisterContest(contest.id, null, isRated);
      }
    });
    return;
  }
  await doRegisterContest(contest.id, btn, false);
}

async function doRegisterContest(cid, btn, isRated) {
  if (btn) btn.disabled = true;
  try {
    const res = await API.post(`/api/contests/${cid}/register`, { is_rated: Boolean(isRated) });
    if (res && res.already) {
      toast('您已报名该场比赛');
    } else {
      toast(`报名成功（${res && res.is_rated ? 'Rated' : 'Unrated'}），比赛开始后即可进入答题`);
    }
    await loadContests();
  } catch (err) {
    if (err && err.status === 401) {
      API.clearToken();
      homeState.account = null;
      renderTopbarAuth();
      toast(err.message || '登录已失效，请重新登录', false);
      openAuthModal({ initialTab: 'login', onSuccess: () => refreshAll() });
      return;
    }
    toast((err && err.message) || '报名失败', false);
    if (btn) btn.disabled = false;
    await loadContests();
  }
}

async function doUnregisterContest(cid, btn) {
  if (!confirm('确定取消本场比赛报名？赛前可随时重新报名。')) return;
  if (btn) btn.disabled = true;
  try {
    await API.del(`/api/contests/${cid}/register`);
    toast('已取消报名');
    await loadContests();
  } catch (err) {
    if (err && err.status === 401) {
      API.clearToken();
      homeState.account = null;
      renderTopbarAuth();
      toast(err.message || '登录已失效，请重新登录', false);
      return;
    }
    toast((err && err.message) || '取消报名失败', false);
    if (btn) btn.disabled = false;
    await loadContests();
  }
}

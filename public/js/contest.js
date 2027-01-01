'use strict';

const state = {
  contestId: null,
  contest: null,
  account: null,       // 当前登录的个人账户 { id, email, username } | null
  registered: false,   // 当前账户是否已报名本场比赛
  registeredRated: null, // 当前账户在本场的报名性质（true=Rated, false=Unrated, null=未报名）
  canSubmit: false,    // registered && status === 'running'
  me: null,            // 已报名选手记录 { id, account_id, username, cooldown_remaining_ms } | null
  maxImages: 6,        // 单次提交允许上传的最大图片张数（由服务端配置下发）
  submitCooldownSec: 10, // 提交冷却间隔（秒，由服务端配置下发）
  cooldownUntil: 0,    // 客户端本地冷却截止时间戳（ms）
  boardDrafts: {},     // 各题手写画板暂存草稿（按 problem_id 隔离）
  problems: [],
  problemsLoaded: false,
  mine: [],            // 我的提交（含 verdict）
  scoreboard: null,
  tab: 'problems',
  socket: null
};

let offsetMs = 0; // clientNow - serverNow
let lastBannerStatus = null;
let reloadingStart = false;
let visibilityBound = false;
let clockStarted = false;

/* ================= 会话失效处理 ================= */
function sessionFail(err) {
  API.clearToken();
  const msg = (err && err.message) || '登录已失效，请重新登录';
  toast(msg, false);
  onAuthChanged(false);
}

/* ================= 初始化 ================= */
(async function init() {
  const urlContestId = parseInt(new URLSearchParams(location.search).get('contest_id'), 10) || null;
  if (!urlContestId) {
    location.href = 'index.html';
    return;
  }
  state.contestId = urlContestId;

  const fn = document.querySelector('.footer-note');
  if (fn) fn.textContent = `ACmath v${AC_VERSION}`;

  // 清理旧版比赛密码 token
  if (API.token() && tokenRole() !== 'account') {
    API.clearToken();
  }

  const loginBtn = document.getElementById('login-btn');
  if (loginBtn) {
    loginBtn.addEventListener('click', () => {
      openAuthModal({ initialTab: 'login', onSuccess: () => onAuthChanged(false) });
    });
  }

  const logoutEl = document.getElementById('logout');
  if (logoutEl) {
    logoutEl.addEventListener('click', e => {
      e.preventDefault();
      API.clearToken();
      toast('已退出登录');
      onAuthChanged(false);
    });
  }

  try {
    await loadContest();
  } catch (err) {
    if (err && err.status === 404) {
      storageSet('acmath_kick_msg', err.message || '比赛不存在');
      location.href = 'index.html';
      return;
    }
    document.getElementById('problems').innerHTML = `<div class="empty-tip">加载失败：${esc((err && err.message) || '请稍后重试')}</div>`;
    toast((err && err.message) || '加载失败', false);
    return;
  }

  // 若本地带了账户 token 但服务端未识别，说明已被踢下线/禁用/过期，拉一次 /api/auth/me 提示原因并清理
  if (API.token() && !state.account) {
    try {
      await API.get('/api/auth/me');
    } catch (err) {
      API.clearToken();
      if (err && err.message && (err.message.includes('其他设备') || err.message.includes('禁用'))) {
        toast(err.message, false);
      }
    }
  }

  connectSocket();
  bindTabs();
  syncEditorialTabVisibility();
  activateTab(storedTab('problems'));
  startClock();
  if (state.registered) await refreshMine().catch(() => {});
  renderProblems();
  renderRecords();
  renderEditorial();
  loadScoreboard();
})();

async function onAuthChanged(closeOpenModal = true) {
  if (closeOpenModal) closeModal();
  state.mine = [];
  state.cooldownUntil = 0;
  try {
    await loadContest();
  } catch (err) {
    toast((err && err.message) || '刷新比赛状态失败', false);
    return;
  }
  reconnectSocket();
  if (state.registered) await refreshMine().catch(() => {});
  renderProblems();
  renderRecords();
  renderEditorial();
  loadScoreboard();
}

async function loadContest() {
  const data = await API.get(`/api/contests/${encodeURIComponent(state.contestId)}`);
  state.contest = data.contest;
  state.account = data.account || null;
  state.registered = Boolean(data.registered);
  state.registeredRated = data.registered_rated != null ? Boolean(data.registered_rated) : null;
  state.canSubmit = Boolean(data.can_submit);
  state.me = data.me || null;
  state.maxImages = (data.contest && data.contest.max_images) || 6;
  if (data.contest && data.contest.submit_cooldown_sec != null) {
    state.submitCooldownSec = Number(data.contest.submit_cooldown_sec) || 0;
  }
  const remMs = (data.me && Number(data.me.cooldown_remaining_ms)) || 0;
  if (remMs > 0) state.cooldownUntil = Math.max(state.cooldownUntil, Date.now() + remMs);
  state.problems = data.problems || [];
  state.problemsLoaded = data.contest.status !== 'upcoming';
  if (data.contest.server_time != null) offsetMs = Date.now() - data.contest.server_time;
  if (state.registered && state.me && state.me.username) {
    BoardFollow.ensureDefaultSelf(state.contest.id, state.me.username, state.me.id);
  }
  renderTopbar();
  renderBanner();
  syncEditorialTabVisibility();
}

function renderTopbar() {
  document.getElementById('contest-name').textContent = state.contest ? state.contest.name : '…';
  const whoEl = document.getElementById('who');
  const profLink = document.getElementById('profile-link');
  const loginBtn = document.getElementById('login-btn');
  const logoutEl = document.getElementById('logout');
  if (state.account) {
    whoEl.textContent = state.registered
      ? `选手：${state.account.username}`
      : `账号：${state.account.username}（未报名）`;
    if (profLink) profLink.classList.remove('hidden');
    if (loginBtn) loginBtn.classList.add('hidden');
    if (logoutEl) logoutEl.classList.remove('hidden');
  } else {
    whoEl.textContent = '游客观战';
    if (profLink) profLink.classList.add('hidden');
    if (loginBtn) loginBtn.classList.remove('hidden');
    if (logoutEl) logoutEl.classList.add('hidden');
  }
}

/* ================= 自主报名 / 切换模式 / 赛前取消报名 ================= */
async function submitContestRegistration(isRated, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await API.post(`/api/contests/${state.contest.id}/register`, { is_rated: Boolean(isRated) });
    toast(res && res.already
      ? '您已报名本场比赛'
      : `报名成功（${res && res.is_rated ? 'Rated' : 'Unrated'}）！开赛后即可提交作答`);
    await onAuthChanged(false);
  } catch (err) {
    if (err && err.status === 401) { sessionFail(err); return; }
    toast((err && err.message) || '报名失败', false);
    if (btn) btn.disabled = false;
    await loadContest().catch(() => {});
  }
}

async function registerCurrentContest(btn) {
  if (!state.contest) return;
  const proceed = async () => {
    if (state.contest.is_rated) {
      openRegisterModeModal(state.contest, {
        initialRated: true,
        onConfirm: async isRated => {
          await submitContestRegistration(isRated, null);
        }
      });
    } else {
      await submitContestRegistration(false, btn);
    }
  };
  if (!state.account) {
    openAuthModal({
      initialTab: 'login',
      hint: `请先登录或注册个人账户，再报名参加「${state.contest.name}」`,
      onSuccess: async () => {
        await onAuthChanged(false);
        if (!state.registered && statusOf(state.contest) === 'upcoming' && !state.contest.is_full) {
          await proceed();
        }
      }
    });
    return;
  }
  await proceed();
}

function switchCurrentRegistrationMode() {
  if (!state.contest || !state.contest.is_rated || !state.registered) return;
  openRegisterModeModal(state.contest, {
    initialRated: Boolean(state.registeredRated),
    isEdit: true,
    onConfirm: async isRated => {
      await API.put(`/api/contests/${state.contest.id}/register`, { is_rated: isRated });
      toast(`已切换为 ${isRated ? 'Rated' : 'Unrated'} 参赛模式`);
      await onAuthChanged(false);
    }
  });
}

async function unregisterCurrentContest(btn) {
  if (!state.contest) return;
  if (!confirm('确定取消本场比赛报名？赛前可随时重新报名。')) return;
  if (btn) btn.disabled = true;
  try {
    await API.del(`/api/contests/${state.contest.id}/register`);
    toast('已取消报名');
    await onAuthChanged(false);
  } catch (err) {
    if (err && err.status === 401) { sessionFail(err); return; }
    toast((err && err.message) || '取消报名失败', false);
    if (btn) btn.disabled = false;
    await loadContest().catch(() => {});
  }
}

/* ================= 刷新后恢复上次所在标签页 ================= */
const CONTEST_TABS = ['problems', 'records', 'board', 'editorial'];
function isContestEnded() {
  return Boolean(state.contest && statusOf(state.contest) === 'ended');
}
function syncEditorialTabVisibility() {
  const btn = document.getElementById('tab-btn-editorial');
  const ended = isContestEnded();
  if (btn) btn.classList.toggle('hidden', !ended);
  if (!ended && state.tab === 'editorial') {
    activateTab('problems');
  }
}
function storedTab(def) {
  const t = storageGet('acmath_tab');
  if (t === 'editorial' && !isContestEnded()) return def;
  return CONTEST_TABS.includes(t) ? t : def;
}
function activateTab(tab) {
  if (tab === 'editorial' && !isContestEnded()) tab = 'problems';
  state.tab = tab;
  storageSet('acmath_tab', tab);
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.getElementById('tab-problems').classList.toggle('hidden', tab !== 'problems');
  document.getElementById('tab-records').classList.toggle('hidden', tab !== 'records');
  document.getElementById('tab-board').classList.toggle('hidden', tab !== 'board');
  const edSec = document.getElementById('tab-editorial');
  if (edSec) edSec.classList.toggle('hidden', tab !== 'editorial');
  if (tab === 'editorial') {
    renderEditorial();
    if (isContestEnded()) {
      const prevHas = Boolean(state.contest && state.contest.has_editorial);
      const prevName = (state.contest && state.contest.editorial_name) || '';
      loadContest().then(() => {
        const nowHas = Boolean(state.contest && state.contest.has_editorial);
        const nowName = (state.contest && state.contest.editorial_name) || '';
        if (nowHas !== prevHas || nowName !== prevName) renderEditorial();
      }).catch(() => {});
    }
  }
}

function bindTabs() {
  document.querySelectorAll('.tabs button').forEach(btn => {
    btn.addEventListener('click', () => activateTab(btn.dataset.tab));
  });
}

function statusOf(c) { return statusOfAt(c, Date.now() - offsetMs); }
function statusOfAt(c, now) {
  if (now < c.start_time) return 'upcoming';
  if (now <= c.end_time) return 'running';
  return 'ended';
}

function renderBanner() {
  const el = document.getElementById('banner');
  if (!el || !state.contest) return;
  const st = statusOf(state.contest);
  lastBannerStatus = st;
  state.canSubmit = Boolean(state.registered && st === 'running');

  if (st === 'upcoming') {
    const cnt = Number(state.contest.participant_count) || 0;
    const maxP = state.contest.max_participants;
    const isFull = Boolean(state.contest.is_full || (maxP != null && maxP > 0 && cnt >= maxP));
    const quotaSuffix = maxP ? `（已报名 ${cnt} / ${maxP} 人）` : '';

    if (state.account && state.registered) {
      const modeLabel = state.contest.is_rated
        ? `（${state.registeredRated ? 'Rated' : 'Unrated'}）`
        : '（Unrated）';
      el.innerHTML = `
        <div class="banner upcoming banner-flex">
          <span>比赛尚未开始，您已报名本场比赛${modeLabel}${quotaSuffix}，开赛后即可浏览题目并提交作答。</span>
          <span class="banner-actions">
            ${state.contest.is_rated ? `<button type="button" class="btn ghost sm" id="banner-switch-mode">切换 ${state.registeredRated ? 'Unrated' : 'Rated'}</button>` : ''}
            <button type="button" class="btn ghost sm" id="banner-unreg">取消报名</button>
          </span>
        </div>`;
      const swBtn = el.querySelector('#banner-switch-mode');
      if (swBtn) swBtn.addEventListener('click', switchCurrentRegistrationMode);
      el.querySelector('#banner-unreg').addEventListener('click', e => unregisterCurrentContest(e.currentTarget));
    } else if (isFull) {
      el.innerHTML = `
        <div class="banner spectator banner-flex">
          <span>比赛尚未开始，本场报名名额已满（${cnt} / ${maxP} 人），开赛后可进入观战浏览题目与实时排行榜。</span>
          <span class="banner-actions">
            <button type="button" class="btn sm" disabled>名额已满</button>
          </span>
        </div>`;
    } else if (state.account) {
      el.innerHTML = `
        <div class="banner upcoming banner-flex">
          <span>比赛尚未开始${quotaSuffix}，点击右侧按钮即可自主报名参赛（比赛开始后将停止报名）。</span>
          <span class="banner-actions">
            <button type="button" class="btn-cf-reg" id="banner-reg">报名 »</button>
          </span>
        </div>`;
      el.querySelector('#banner-reg').addEventListener('click', e => registerCurrentContest(e.currentTarget));
    } else {
      el.innerHTML = `
        <div class="banner upcoming banner-flex">
          <span>比赛尚未开始${quotaSuffix}，登录或注册个人账户后即可自主报名参赛（比赛开始后将停止报名）。</span>
          <span class="banner-actions">
            <button type="button" class="btn-cf-reg" id="banner-login-reg">报名 »</button>
          </span>
        </div>`;
      el.querySelector('#banner-login-reg').addEventListener('click', e => registerCurrentContest(e.currentTarget));
    }
    return;
  }

  if (st === 'running') {
    if (state.registered) {
      el.innerHTML = `<div class="banner running">比赛进行中，倒计时结束前可提交作答。</div>`;
    } else {
      el.innerHTML = `
        <div class="banner spectator banner-flex">
          <span>比赛进行中（未报名 · 观战模式）：可自由浏览题目与实时排行榜，无法提交作答。</span>
          ${!state.account ? '<span class="banner-actions"><button type="button" class="btn ghost sm" id="banner-login">登录账号</button></span>' : ''}
        </div>`;
      const bLogin = el.querySelector('#banner-login');
      if (bLogin) {
        bLogin.addEventListener('click', () => openAuthModal({ initialTab: 'login', onSuccess: () => onAuthChanged(false) }));
      }
    }
    return;
  }

  const edHint = state.contest.has_editorial ? '、官方题解' : '';
  if (state.registered) {
    el.innerHTML = `<div class="banner ended">比赛已结束，可查看题目${edHint}、判题评语，并在排行榜点击成绩格查看他人提交（无法继续提交）。</div>`;
  } else {
    el.innerHTML = `<div class="banner ended">比赛已结束，可查看题目${edHint}、终榜，并在排行榜点击成绩格查看他人提交。</div>`;
  }
}

/* ================= 倒计时（客户端按服务器时间校准） ================= */
function startClock() {
  if (clockStarted) return;
  clockStarted = true;
  tick();
  setInterval(tick, 500);
}
async function reloadOnStart() {
  if (reloadingStart) return;
  reloadingStart = true;
  renderProblems();
  try {
    await loadContest();
    renderProblems();
    renderRecords();
    if (state.problemsLoaded) {
      loadScoreboard();
      if (state.contest.status === 'running') toast('比赛已开始，题目已加载');
    }
    reloadingStart = false;
  } catch (err) {
    toast('自动加载题目失败，正在重试…', false);
    setTimeout(() => { reloadingStart = false; }, 2000);
  }
}
function tick() {
  const c = state.contest;
  if (!c) return;
  const serverNow = Date.now() - offsetMs;
  const el = document.getElementById('clock');
  const label = document.getElementById('clock-label');
  const st = statusOfAt(c, serverNow);
  if (st === 'upcoming') {
    el.textContent = fmtClock(c.start_time - serverNow);
    label.textContent = '距开始';
  } else if (st === 'running') {
    el.textContent = fmtClock(c.end_time - serverNow);
    label.textContent = '距结束';
  } else {
    el.textContent = '00:00:00';
    label.textContent = '已结束';
  }
  const prevStatus = lastBannerStatus;
  if (st !== lastBannerStatus) {
    renderBanner();
    syncEditorialTabVisibility();
  }
  if (st === 'ended' && prevStatus && prevStatus !== 'ended') {
    setTimeout(async () => {
      await loadContest().catch(() => {});
      if (state.registered) await refreshMine().catch(() => {});
      renderRecords();
      renderEditorial();
      loadScoreboard();
    }, 300);
  }
  if (st !== 'upcoming' && !state.problemsLoaded) reloadOnStart();
}

/* ================= 题目列表 ================= */
async function refreshMine() {
  if (!state.account || !state.registered) {
    state.mine = [];
    return;
  }
  try {
    state.mine = await API.get(`/api/contests/${encodeURIComponent(state.contestId)}/submissions/mine`);
  } catch (err) {
    if (err && err.status === 401) sessionFail(err);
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
  if (!state.contest) return;
  if (statusOf(state.contest) === 'upcoming') {
    el.innerHTML = '<div class="empty-tip">比赛尚未开始，题目将在开始后展示。</div>';
    return;
  }
  if (!state.problemsLoaded) {
    el.innerHTML = '<div class="empty-tip">正在加载题目…</div>';
    return;
  }
  if (!state.problems.length) {
    el.innerHTML = '<div class="empty-tip">暂无题目。</div>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  el.innerHTML = state.problems.map(p => {
    let statusHtml = '';
    if (state.registered) {
      const st = myProblemStatus(p.id);
      const chip = st ? verdictChip(st) : '<span class="chip upcoming">未提交</span>';
      statusHtml = `<div class="status">${chip}</div>`;
    }
    return `
      <div class="problem-card" data-id="${p.id}">
        ${statusHtml}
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
  const st = statusOf(state.contest);
  const p = state.problems.find(x => x.id === pid);
  if (!p) return;
  const canSubmit = Boolean(state.registered && st === 'running');
  const readOnly = !canSubmit;
  const isImageType = p.type === 'proof' || p.type === 'blank';
  const maxImages = state.maxImages || 6;
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  const typeHint = p.type === 'choice' ? '请输入你的选项（如 A）'
    : p.type === 'blank' ? `请上传你的填空题答案图片（最多 ${maxImages} 张）`
    : `请上传你的解答过程图片（最多 ${maxImages} 张，可按顺序上传多页）`;

  const hasDraft = Boolean(state.boardDrafts[p.id] && state.boardDrafts[p.id].strokes && state.boardDrafts[p.id].strokes.length);
  let bodyHtml;
  if (readOnly) {
    const noStmtHtml = p.statement_image ? '' : '<p style="color:var(--muted);font-size:13px;margin:10px 0">本题未上传题面图片。</p>';
    if (st === 'ended') {
      bodyHtml = `${noStmtHtml}<p style="color:var(--muted);font-size:13px;margin-top:8px">比赛已结束，当前仅供浏览题目。</p>`;
    } else if (st === 'running' && !state.registered) {
      bodyHtml = `${noStmtHtml}<div class="spectator-box">您未报名本场比赛，当前处于观战模式，可自由查看题目与实时排行榜，无法提交作答。${!state.account ? '若您已使用个人账号报名，请先登录账号。' : ''}</div>`;
    } else {
      bodyHtml = `${noStmtHtml}<p style="color:var(--muted);font-size:13px;margin-top:8px">比赛尚未开始，暂不可提交。</p>`;
    }
  } else if (isImageType) {
    bodyHtml = `
      <div id="submit-area">
        <label>${typeHint}</label>
        <div class="upload-actions">
          <label class="btn upload-btn">
            <span>选择图片 / 文件</span>
            <input type="file" id="img-input" accept="image/*" multiple aria-label="选择图片或文件">
          </label>
          <label class="btn upload-btn upload-camera-btn">
            <span>拍照上传</span>
            <input type="file" id="camera-input" accept="image/*" capture="environment" aria-label="拍照上传">
          </label>
          <button type="button" class="btn upload-btn upload-draw-btn" id="draw-btn">${hasDraft ? '手写画板（有草稿）' : '手写画板'}</button>
          <button type="button" class="btn upload-btn upload-paste-btn" id="paste-btn">粘贴图片</button>
        </div>
        <div class="upload-paste-box" id="paste-box" contenteditable="true" role="textbox" aria-label="粘贴或拖拽图片区域" data-placeholder="点击或长按此处粘贴图片（电脑可直接 Ctrl+V / Cmd+V，也支持拖拽多张图片）"></div>
        <div class="upload-file-row">
          <span class="upload-file-info" id="img-file-info">未选择图片（支持手写画板、相册/文件、粘贴或拖拽，最多 ${maxImages} 张，单张 ≤ 20MB）</span>
          <button type="button" class="upload-clear hidden" id="img-clear">清空全部</button>
        </div>
        <div class="preview-grid hidden" id="preview-list"></div>
      </div>`;
  } else {
    bodyHtml = `
      <div id="submit-area">
        <label>${typeHint}</label>
        <input type="text" id="ans-input" placeholder="${typeHint}" maxlength="500">
      </div>`;
  }

  let pendingItems = [];
  let itemSeq = 0;
  let pasteSeq = 0;
  let drawSeq = 0;
  let onDocPaste = null;
  let submitting = false;
  let cooldownTimer = null;

  const cleanupResources = () => {
    closeImageCropper();
    closeDrawingBoard();
    closeImageLightbox();
    if (cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    if (onDocPaste) {
      document.removeEventListener('paste', onDocPaste);
      onDocPaste = null;
    }
    for (const item of pendingItems) {
      if (item.url) URL.revokeObjectURL(item.url);
    }
    pendingItems = [];
  };

  const mask = openModal(`
    <h2>${esc(p.letter)}. ${esc(p.title) || '题目'}</h2>
    <div style="font-size:13px;color:var(--muted);margin-bottom:8px">${typeName[p.type] || esc(p.type)}</div>
    <img class="statement-img hidden" id="stmt-img" alt="题面图片">
    ${bodyHtml}
    <div class="actions">
      <button class="btn ghost" id="close">关闭</button>
      ${readOnly ? '' : '<button class="btn" id="submit">提交</button>'}
    </div>
  `, { onClose: cleanupResources });

  // 题面图片（开赛后与赛后公开可访问，无需 token）
  const stmtImg = mask.querySelector('#stmt-img');
  let statementResolvedUrl = '';
  if (p.statement_image) {
    statementResolvedUrl = `/api/files/statements/${encodeURIComponent(p.statement_image)}`;
    stmtImg.src = statementResolvedUrl;
    stmtImg.title = '点击放大查看题面';
    stmtImg.classList.remove('hidden');
    stmtImg.addEventListener('click', () => {
      openImageLightbox(statementResolvedUrl, `${p.letter}. ${p.title || '题面图片'}`);
    });
  }

  mask.querySelector('#close').addEventListener('click', closeModal);
  if (readOnly) return;

  const submitBtn = mask.querySelector('#submit');
  const syncSubmitCooldownBtn = () => {
    if (!submitBtn || !canSubmit || submitting) return;
    const remMs = state.cooldownUntil - Date.now();
    if (remMs > 0) {
      const sec = Math.max(1, Math.ceil(remMs / 1000));
      submitBtn.disabled = true;
      submitBtn.textContent = `提交冷却中（${sec}s）`;
    } else {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交';
    }
  };
  if (canSubmit && submitBtn) {
    syncSubmitCooldownBtn();
    cooldownTimer = setInterval(syncSubmitCooldownBtn, 250);
  }

  const doSubmit = async () => {
    const btn = submitBtn;
    if (submitting) return false;
    const remMs = state.cooldownUntil - Date.now();
    if (remMs > 0) {
      const sec = Math.max(1, Math.ceil(remMs / 1000));
      toast(`提交过于频繁，请 ${sec} 秒后再试`, false);
      syncSubmitCooldownBtn();
      return false;
    }
    if (btn.disabled) return false;
    submitting = true;
    btn.disabled = true;
    try {
      let submittedCount = 0;
      let resData = null;
      if (isImageType) {
        if (!pendingItems.length) {
          toast(p.type === 'blank' ? '请先选择、粘贴或手写答案图片' : '请先选择、粘贴或手写解答图片', false);
          submitting = false;
          syncSubmitCooldownBtn();
          return false;
        }
        const total = pendingItems.length;
        submittedCount = total;
        const form = new FormData();
        form.append('problem_id', String(p.id));
        for (let i = 0; i < total; i++) {
          if (total === 1) toast('正在压缩并上传…');
          else toast(`正在压缩第 ${i + 1}/${total} 张图片…`);
          const dataUrl = await fileToJpeg(pendingItems[i].file);
          form.append('image', dataUrlToBlob(dataUrl), `answer-${i + 1}.jpg`);
        }
        if (total > 1) toast(`正在上传 ${total} 张图片…`);
        resData = await API.post('/api/submissions', form, true);
      } else {
        const val = mask.querySelector('#ans-input').value;
        if (!val.trim()) { toast('请填写答案', false); submitting = false; syncSubmitCooldownBtn(); return false; }
        resData = await API.post('/api/submissions', { problem_id: p.id, answer_text: val });
      }
      const cdMs = resData && resData.cooldown_ms != null
        ? Number(resData.cooldown_ms)
        : (state.submitCooldownSec * 1000);
      if (cdMs > 0) state.cooldownUntil = Date.now() + cdMs;
      delete state.boardDrafts[p.id];
      toast(submittedCount > 1 ? `已提交 ${submittedCount} 张图片，等待 AI 判题…` : '已提交，等待 AI 判题…');
      submitting = false;
      closeModal();
      await refreshMine();
      renderProblems();
      renderRecords();
      return true;
    } catch (err) {
      submitting = false;
      if (err && err.status === 401) { closeModal(); sessionFail(err); return false; }
      if (err && err.status === 429 && err.data && err.data.retry_after_ms > 0) {
        state.cooldownUntil = Date.now() + Number(err.data.retry_after_ms);
      }
      toast((err && err.message) || '提交失败', false);
      if (err && err.status === 403) {
        closeModal();
        await onAuthChanged(false);
        return false;
      }
      syncSubmitCooldownBtn();
      return false;
    }
  };

  if (isImageType) {
    const fileInput = mask.querySelector('#img-input');
    const cameraInput = mask.querySelector('#camera-input');
    const drawBtn = mask.querySelector('#draw-btn');
    const pasteBtn = mask.querySelector('#paste-btn');
    const pasteBox = mask.querySelector('#paste-box');
    const fileInfo = mask.querySelector('#img-file-info');
    const clearBtn = mask.querySelector('#img-clear');
    const previewList = mask.querySelector('#preview-list');
    const defaultInfo = `未选择图片（支持手写画板、相册/文件、粘贴或拖拽，最多 ${maxImages} 张，单张 ≤ 20MB）`;
    const refreshDrawBtnLabel = () => {
      if (!drawBtn) return;
      const d = state.boardDrafts[p.id];
      drawBtn.textContent = (d && d.strokes && d.strokes.length) ? '手写画板（有草稿）' : '手写画板';
    };

    const formatSize = bytes => {
      if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
      if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
      return bytes + ' B';
    };

    const renderPreviews = () => {
      if (!pendingItems.length) {
        if (previewList) {
          previewList.innerHTML = '';
          previewList.classList.add('hidden');
        }
        if (fileInfo) fileInfo.textContent = defaultInfo;
        if (clearBtn) clearBtn.classList.add('hidden');
        return;
      }
      const totalSize = pendingItems.reduce((sum, it) => sum + (it.size || 0), 0);
      if (fileInfo) {
        fileInfo.textContent = `已选 ${pendingItems.length} / ${maxImages} 张图片（共 ${formatSize(totalSize)}）· 点击「裁剪」可框选本题区域`;
      }
      if (clearBtn) clearBtn.classList.remove('hidden');
      if (!previewList) return;
      const multi = pendingItems.length > 1;
      previewList.innerHTML = pendingItems.map((it, idx) => `
        <div class="preview-item" data-id="${it.id}">
          <span class="preview-idx">${idx + 1}</span>
          ${it.cropped ? '<span class="preview-cropped">已裁剪</span>' : ''}
          <img class="preview-thumb" src="${it.url}" alt="预览 ${idx + 1}" data-crop="1" title="点击截取本题区域">
          <div class="preview-item-bar">
            <span class="preview-item-name" title="${esc(it.name)}（${formatSize(it.size)}）">${esc(it.name)}</span>
            <span class="preview-item-ops">
              <button type="button" class="preview-op crop" data-crop="1" title="截取本题区域">裁剪</button>
              ${multi ? `<button type="button" class="preview-op" data-move="-1" title="前移" ${idx === 0 ? 'disabled' : ''}>←</button>` : ''}
              ${multi ? `<button type="button" class="preview-op" data-move="1" title="后移" ${idx === pendingItems.length - 1 ? 'disabled' : ''}>→</button>` : ''}
              <button type="button" class="preview-op del" data-remove="1" title="移除此图">×</button>
            </span>
          </div>
        </div>
      `).join('');
      previewList.classList.remove('hidden');
    };

    const removeItem = id => {
      const idx = pendingItems.findIndex(it => it.id === id);
      if (idx === -1) return;
      const [removed] = pendingItems.splice(idx, 1);
      if (removed && removed.url) URL.revokeObjectURL(removed.url);
      renderPreviews();
    };

    const moveItem = (id, delta) => {
      const idx = pendingItems.findIndex(it => it.id === id);
      const next = idx + delta;
      if (idx === -1 || next < 0 || next >= pendingItems.length) return;
      const tmp = pendingItems[idx];
      pendingItems[idx] = pendingItems[next];
      pendingItems[next] = tmp;
      renderPreviews();
    };

    const cropItem = async id => {
      const item = pendingItems.find(it => it.id === id);
      if (!item) return;
      const res = await openImageCropper(item.file, { origFile: item.origFile, canRestore: item.cropped });
      if (!res || !res.file) return;
      const current = pendingItems.find(it => it.id === id);
      if (!current) return;
      if (current.url) URL.revokeObjectURL(current.url);
      current.file = res.file;
      current.size = res.file.size || 0;
      current.url = URL.createObjectURL(res.file);
      current.cropped = !res.restored;
      renderPreviews();
      toast(res.restored ? '已还原原图' : '已截取选中区域');
    };

    const clearAll = () => {
      for (const it of pendingItems) {
        if (it.url) URL.revokeObjectURL(it.url);
      }
      pendingItems = [];
      renderPreviews();
    };

    const addFiles = (rawList, sourceLabel) => {
      const incoming = Array.from(rawList || []).filter(Boolean);
      if (!incoming.length) return 0;
      let added = 0;
      let skippedType = 0;
      let skippedSize = 0;
      let skippedLimit = 0;

      for (const file of incoming) {
        if (file.type && !file.type.startsWith('image/')) {
          skippedType++;
          continue;
        }
        if (file.size > 20 * 1024 * 1024) {
          skippedSize++;
          continue;
        }
        if (pendingItems.length >= maxImages) {
          skippedLimit++;
          continue;
        }
        const id = ++itemSeq;
        const url = URL.createObjectURL(file);
        const name = (file.name && file.name.trim()) ? file.name.trim() : `图片-${id}.png`;
        const item = { id, file, origFile: file, cropped: false, url, name, size: file.size || 0 };
        pendingItems.push(item);
        added++;

        const probe = new Image();
        probe.onerror = () => {
          if (!pendingItems.some(x => x.id === id)) return;
          removeItem(id);
          toast(`无法解析图片「${name}」，请选择 JPG / PNG / WEBP 格式`, false);
        };
        probe.src = url;
      }

      if (added > 0) {
        renderPreviews();
        if (sourceLabel) toast(`已${sourceLabel} ${added} 张图片`);
      }
      if (skippedType > 0) toast('仅支持图片文件（如 JPG、PNG、WEBP）', false);
      if (skippedSize > 0) toast('单张图片不能超过 20MB', false);
      if (skippedLimit > 0) toast(`单次最多上传 ${maxImages} 张图片，超出部分已忽略`, false);
      return added;
    };

    const extractClipboardImages = cd => {
      if (!cd) return [];
      const fromItems = [];
      if (cd.items && cd.items.length) {
        for (const item of Array.from(cd.items)) {
          if (item.kind === 'file' && (!item.type || item.type.startsWith('image/'))) {
            const f = item.getAsFile();
            if (f) fromItems.push(f);
          }
        }
      }
      const fromFiles = cd.files && cd.files.length
        ? Array.from(cd.files).filter(f => !f.type || f.type.startsWith('image/'))
        : [];
      const raw = fromFiles.length > fromItems.length ? fromFiles : fromItems;
      if (raw.length) {
        return raw.map(f => {
          if (!f.name || f.name === 'blob' || /^image\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(f.name)) {
            const ext = ((f.type || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
            pasteSeq++;
            return makeImageFile(f, `粘贴图片-${pasteSeq}.${ext}`, f.type || 'image/png');
          }
          return f;
        });
      }
      const html = typeof cd.getData === 'function' ? cd.getData('text/html') : '';
      if (html) {
        const fromHtml = [];
        const re = /src=["'](data:image\/[a-z0-9.+-]+;base64,[^"']+)["']/gi;
        let m;
        while ((m = re.exec(html)) !== null && fromHtml.length < maxImages) {
          try {
            const blob = dataUrlToBlob(m[1]);
            const ext = ((blob.type || '').split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
            pasteSeq++;
            fromHtml.push(makeImageFile(blob, `粘贴图片-${pasteSeq}.${ext}`, blob.type || 'image/png'));
          } catch { /* 忽略无效 data URL */ }
        }
        if (fromHtml.length) return fromHtml;
      }
      return [];
    };

    if (previewList) {
      previewList.addEventListener('click', e => {
        const card = e.target.closest('.preview-item');
        if (!card) return;
        const id = parseInt(card.dataset.id, 10);
        if (e.target.closest('[data-crop]')) { cropItem(id); return; }
        const moveBtn = e.target.closest('[data-move]');
        if (moveBtn) { moveItem(id, parseInt(moveBtn.dataset.move, 10)); return; }
        if (e.target.closest('[data-remove]')) { removeItem(id); }
      });
    }

    const onFilePicked = input => {
      const list = input.files ? Array.from(input.files) : [];
      input.value = '';
      addFiles(list, '');
    };

    if (fileInput) fileInput.addEventListener('change', () => onFilePicked(fileInput));
    if (cameraInput) cameraInput.addEventListener('change', () => onFilePicked(cameraInput));
    if (clearBtn) clearBtn.addEventListener('click', clearAll);

    if (pasteBtn) {
      pasteBtn.addEventListener('click', async () => {
        if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
          try {
            const clipItems = await navigator.clipboard.read();
            const files = [];
            for (const clipItem of clipItems) {
              const types = (clipItem.types || []).filter(t => t.startsWith('image/'));
              if (!types.length) continue;
              const preferred = types.find(t => t === 'image/png' || t === 'image/jpeg' || t === 'image/webp') || types[0];
              const blob = await clipItem.getType(preferred);
              const ext = (preferred.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '') || 'png';
              pasteSeq++;
              files.push(makeImageFile(blob, `粘贴图片-${pasteSeq}.${ext}`, preferred));
            }
            if (files.length) addFiles(files, '粘贴');
            else toast('剪贴板中没有图片', false);
            return;
          } catch (err) {
            if (err && err.name === 'NotAllowedError') {
              if (pasteBox) pasteBox.focus();
              toast('请直接按 Ctrl+V / Cmd+V，或长按下方粘贴区选择「粘贴」', false);
              return;
            }
          }
        }
        if (pasteBox) pasteBox.focus();
        toast('请按 Ctrl+V / Cmd+V，或长按下方粘贴区选择「粘贴」', false);
      });
    }

    if (pasteBox) {
      pasteBox.addEventListener('input', () => {
        if (pasteBox.textContent || pasteBox.childNodes.length) pasteBox.innerHTML = '';
      });
      pasteBox.addEventListener('dragover', e => {
        e.preventDefault();
        pasteBox.classList.add('dragover');
      });
      pasteBox.addEventListener('dragleave', () => pasteBox.classList.remove('dragover'));
      pasteBox.addEventListener('drop', e => {
        e.preventDefault();
        pasteBox.classList.remove('dragover');
        const files = e.dataTransfer && e.dataTransfer.files;
        if (files && files.length) addFiles(files, '添加');
      });
    }

    if (drawBtn) {
      drawBtn.addEventListener('click', async () => {
        if (pendingItems.length >= maxImages) {
          toast(`单次最多上传 ${maxImages} 张图片，请先移除部分图片后再手写`, false);
          return;
        }
        const res = await openDrawingBoard({
          title: `手写画板 · ${p.letter}. ${p.title || '题目'}`,
          problem: {
            letter: p.letter,
            title: p.title || '题目',
            typeName: typeName[p.type] || p.type
          },
          statementUrl: statementResolvedUrl,
          existingCount: pendingItems.length,
          draft: state.boardDrafts[p.id] || null,
          onDraftChange: nextDraft => {
            if (nextDraft) state.boardDrafts[p.id] = nextDraft;
            else delete state.boardDrafts[p.id];
            refreshDrawBtnLabel();
          }
        });
        if (!res || !res.file || !document.body.contains(mask)) return;
        drawSeq++;
        const namedFile = makeImageFile(res.file, `画板手写-${drawSeq}.jpg`, 'image/jpeg');
        delete state.boardDrafts[p.id];
        refreshDrawBtnLabel();
        const added = addFiles([namedFile], res.action === 'submit' ? '' : '添加画板');
        if (res.action === 'submit' && added > 0) {
          await doSubmit();
        }
      });
    }

    onDocPaste = e => {
      if (!document.body.contains(mask)) { cleanupResources(); return; }
      if (document.querySelector('.crop-mask') || document.querySelector('.draw-mask')) return;
      const inPasteBox = !!(pasteBox && (e.target === pasteBox || pasteBox.contains(e.target)));
      if (!inPasteBox && e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
      const images = extractClipboardImages(e.clipboardData);
      if (images.length) {
        e.preventDefault();
        addFiles(images, '粘贴');
        if (pasteBox) pasteBox.innerHTML = '';
      } else if (inPasteBox) {
        e.preventDefault();
        toast('剪贴板中没有图片', false);
        if (pasteBox) pasteBox.innerHTML = '';
      }
    };
    document.addEventListener('paste', onDocPaste);
  } else {
    const ansInput = mask.querySelector('#ans-input');
    if (ansInput) {
      ansInput.addEventListener('keydown', e => { if (e.key === 'Enter') doSubmit(); });
      setTimeout(() => ansInput.focus(), 50);
    }
  }

  mask.querySelector('#submit').addEventListener('click', doSubmit);
}

/* ================= 提交记录（赛时隐藏判题理由；赛后自动解锁评语） ================= */
function renderRecords() {
  const noticeEl = document.getElementById('records-notice');
  const authBox = document.getElementById('records-auth-box');
  const ended = !!(state.contest && statusOf(state.contest) === 'ended');

  if (!state.account) {
    if (noticeEl) {
      noticeEl.innerHTML = `
        <p>登录后可查看你已报名比赛的个人提交记录${ended ? '与赛后判题评语' : ''}。</p>
        ${ended ? '<p style="font-size:13px;margin-top:4px">如需查看他人提交，请直接切换至「排行榜」标签点击成绩格。</p>' : ''}
        <button type="button" class="btn" id="records-login-btn">登录 / 注册</button>
      `;
      noticeEl.classList.remove('hidden');
      noticeEl.querySelector('#records-login-btn').addEventListener('click', () => {
        openAuthModal({ initialTab: 'login', onSuccess: () => onAuthChanged(false) });
      });
    }
    if (authBox) authBox.classList.add('hidden');
    return;
  }

  if (!state.registered) {
    if (noticeEl) {
      noticeEl.innerHTML = `
        <p>您未报名本场比赛，暂无个人提交记录。</p>
        ${ended ? '<p style="font-size:13px;margin-top:4px">可切换至「排行榜」标签点击成绩格查看他人提交。</p>' : ''}
      `;
      noticeEl.classList.remove('hidden');
    }
    if (authBox) authBox.classList.add('hidden');
    return;
  }

  if (noticeEl) noticeEl.classList.add('hidden');
  if (authBox) authBox.classList.remove('hidden');

  const body = document.getElementById('records-body');
  const endedBar = document.getElementById('records-ended-bar');
  if (endedBar) endedBar.classList.toggle('hidden', !ended);
  const headRow = document.getElementById('records-head-row');
  if (headRow) {
    headRow.innerHTML = ended
      ? '<th>提交时间</th><th>题目</th><th>结果</th><th>提交内容</th><th>判题评语</th>'
      : '<th>提交时间</th><th>题目</th><th>结果</th><th>提交内容</th>';
  }
  if (!state.mine.length) {
    body.innerHTML = `<tr><td colspan="${ended ? 5 : 4}" style="text-align:center;color:var(--muted)">暂无提交</td></tr>`;
    return;
  }
  body.innerHTML = state.mine.map(s => {
    const imgs = submissionImages(s);
    const contentHtml = imgs.length
      ? `<span class="record-img-links">${imgs.map((f, idx) =>
          `<a href="${tokenUrl(`/api/files/submissions/${encodeURIComponent(f)}`)}" target="_blank">${imgs.length > 1 ? `图${idx + 1}` : '查看图片'}</a>`
        ).join('')}</span>`
      : `<span style="color:var(--muted)">${esc(s.answer_text || '')}</span>`;
    return `
    <tr>
      <td>${fmtDate(s.submit_time)}</td>
      <td>${esc(s.letter)}. ${esc(s.title) || ''}</td>
      <td>${verdictChip(s.verdict)}</td>
      <td>${contentHtml}</td>
      ${ended ? `<td class="reason-cell">${s.judge_reason ? esc(s.judge_reason) : '<span style="color:var(--muted)">—</span>'}</td>` : ''}
    </tr>`;
  }).join('');
}

/* ================= 排行榜（ICPC 风格） ================= */
async function loadScoreboard() {
  try {
    state.scoreboard = await API.get(`/api/contests/${encodeURIComponent(state.contestId)}/scoreboard`);
    renderBoard();
  } catch (err) {
    document.getElementById('board').innerHTML = `<div class="empty-tip">排行榜加载失败：${esc((err && err.message) || '请稍后重试')}</div>`;
  }
}

function renderBoard() {
  const sb = state.scoreboard;
  const el = document.getElementById('board');
  if (!sb || !sb.rows.length) {
    el.innerHTML = '<div class="empty-tip">暂无已报名选手数据。</div>';
    return;
  }
  const typeName = { choice: '选择题', blank: '填空题', proof: '大题' };
  const cStatus = (sb.contest && sb.contest.status) || statusOf(state.contest);
  const contestId = (sb.contest && sb.contest.id) || (state.contest && state.contest.id);
  const isRated = Boolean(sb.contest && sb.contest.is_rated);
  const ratingApplied = Boolean(sb.contest && sb.contest.rating_applied);
  const canInspectSubs = cStatus === 'ended';
  const statusText = cStatus === 'running' ? '进行中 · 实时榜单'
    : cStatus === 'upcoming' ? '未开始 · 预期排名'
    : '已结束 · 终榜';
  const totalAc = sb.problems.reduce((s, p) => s + (p.acCount || 0), 0);
  const totalSub = sb.problems.reduce((s, p) => s + (p.subCount || 0), 0);
  const userCount = sb.rows.length;
  const openableIds = new Set(state.problems.map(p => p.id));

  // 实时榜单重渲染时保留关注输入框的内容与光标焦点
  const prevInput = el.querySelector('#board-follow-input');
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
        ${canInspectSubs ? '<button class="btn ghost sm" id="board-all-subs">查看全部提交</button>' : ''}
        <button class="btn ghost sm" id="board-refresh">刷新</button>
      </div>
    </div>
    <div class="board-follow-bar">
      <div class="follow-input-group">
        <input type="text" id="board-follow-input" placeholder="输入用户名关注选手（点击星标也可快速关注）" autocomplete="off">
        <button type="button" class="btn sm" id="board-follow-add">关注</button>
      </div>
      ${followedCount > 0 ? `
        <div class="follow-tags">
          <span class="follow-tags-label">已置顶关注 ${followedCount} 人：</span>
          ${followed.map(r => `<span class="follow-tag"><i>★</i>${esc(r.username)}<button type="button" class="follow-tag-rm" data-unfollow="${esc(r.username)}" title="取消关注">×</button></span>`).join('')}
          <button type="button" class="follow-clear-btn" id="board-follow-clear">清空</button>
        </div>
      ` : ''}
    </div>`;

  const probHeaders = sb.problems.map(p => {
    const ac = p.acCount || 0;
    const sub = p.subCount || 0;
    const pct = userCount > 0 ? Math.min(100, Math.round((ac / userCount) * 100)) : 0;
    const tip = `${p.letter}. ${p.title || '题目'}（${typeName[p.type] || p.type}）· 通过 ${ac} 人 / 提交 ${sub} 次`;
    const clickable = openableIds.has(p.id);
    return `
      <th class="prob-h${clickable ? ' clickable' : ''}" data-pid="${p.id}" title="${esc(tip)}">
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
      const clickableAttr = canInspectSubs && hasSub
        ? ` data-sub-user="${r.userId}" data-sub-prob="${p.id}" role="button" tabindex="0"`
        : '';
      const clickCls = canInspectSubs && hasSub ? ' clickable' : '';
      const clickTip = canInspectSubs && hasSub ? ' · 点击查看该选手本题提交' : '';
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

    const isMe = state.me && r.userId === state.me.id;
    const isFollowed = followedSet.has(String(r.username || '').trim().toLowerCase());
    const isFollowedLast = isFollowed && rowIdx === followedCount - 1 && followedCount < ordered.length;
    const trCls = [
      isMe ? 'my-row' : '',
      isFollowed ? 'followed-row' : '',
      isFollowedLast ? 'followed-last' : ''
    ].filter(Boolean).join(' ');
    const rankHtml = r.solved > 0 && r.rank <= 3
      ? `<span class="rank-badge r${r.rank}">${r.rank}</span>`
      : String(r.rank);
    const userClickable = canInspectSubs && (r.totalSubs == null || r.totalSubs > 0);
    const tier = ratingTierInfo(r.rating, r.ratedContests);
    const nameHtml = r.accountId
      ? `<a class="name-text rt-${esc(tier.key)} clickable" href="profile.html?id=${encodeURIComponent(r.accountId)}" title="查看 ${esc(r.username)} 的个人主页">${esc(r.username)}</a>`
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
        <td class="name" title="${esc(r.username)}${r.accountId ? ' · 点击进入个人主页' : (userClickable ? ' · 点击查看该选手全部提交' : '')}"><span class="name-wrap"><button type="button" class="follow-star${isFollowed ? ' active' : ''}" data-follow-name="${esc(r.username)}" aria-label="${isFollowed ? '取消关注' : '关注'} ${esc(r.username)}" title="${isFollowed ? '点击取消关注' : '点击关注该选手'}">${isFollowed ? '★' : '☆'}</button>${nameHtml}${isMe ? '<span class="me-tag">我</span>' : ''}</span></td>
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
  const refreshBtn = el.querySelector('#board-refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', loadScoreboard);
  const allSubsBtn = el.querySelector('#board-all-subs');
  if (allSubsBtn) {
    allSubsBtn.addEventListener('click', () => openBoardSubmissionsModal({ contest: state.contest, scoreboard: sb }));
  }

  const followInput = el.querySelector('#board-follow-input');
  const followAddBtn = el.querySelector('#board-follow-add');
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
    renderBoard();
  };
  if (followAddBtn) followAddBtn.addEventListener('click', doFollowByInput);
  if (followInput) {
    followInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doFollowByInput(); } });
    BoardFollow.bindAutocomplete(followInput, sb.rows, contestId, pickedName => {
      followInput.value = pickedName;
      doFollowByInput();
    });
  }
  const followClearBtn = el.querySelector('#board-follow-clear');
  if (followClearBtn) {
    followClearBtn.addEventListener('click', () => {
      BoardFollow.clear(contestId);
      toast('已清空关注列表');
      renderBoard();
    });
  }
  el.querySelectorAll('[data-unfollow]').forEach(btn => {
    btn.addEventListener('click', () => {
      const name = btn.dataset.unfollow;
      BoardFollow.remove(contestId, name);
      toast(`已取消关注「${name}」`);
      renderBoard();
    });
  });
  el.querySelectorAll('.follow-star').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const name = btn.dataset.followName;
      const nowFollowed = BoardFollow.toggle(contestId, name);
      toast(nowFollowed ? `已关注「${name}」并高亮置顶` : `已取消关注「${name}」`);
      renderBoard();
    });
  });

  el.querySelectorAll('th.prob-h.clickable').forEach(th => {
    th.addEventListener('click', () => openProblem(parseInt(th.dataset.pid, 10)));
  });
  if (canInspectSubs) {
    const openTarget = target => openBoardSubmissionsModal({
      contest: state.contest,
      scoreboard: sb,
      userId: target.dataset.subUser ? parseInt(target.dataset.subUser, 10) : null,
      problemId: target.dataset.subProb ? parseInt(target.dataset.subProb, 10) : null
    });
    el.querySelectorAll('[data-sub-user]').forEach(node => {
      node.addEventListener('click', () => openTarget(node));
      node.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTarget(node); }
      });
    });
  }
}

/* ================= 赛后题解 PDF ================= */
function renderEditorial() {
  const el = document.getElementById('editorial-box');
  if (!el) return;
  if (!state.contest || !isContestEnded()) {
    el.dataset.renderedKey = '';
    el.innerHTML = '<div class="empty-tip">比赛结束后开放查看官方题解。</div>';
    return;
  }
  if (state.tab !== 'editorial') return;
  if (!state.contest.has_editorial) {
    el.dataset.renderedKey = 'empty';
    el.innerHTML = '<div class="empty-tip">管理员暂未上传本场比赛的 PDF 题解，请稍后再来查看。</div>';
    return;
  }
  const pdfName = state.contest.editorial_name || '官方题解.pdf';
  const renderKey = `pdf:${state.contest.id}:${pdfName}`;
  if (el.dataset.renderedKey === renderKey && el.querySelector('.editorial-frame')) {
    return;
  }
  el.dataset.renderedKey = renderKey;
  const pdfUrl = `/api/contests/${encodeURIComponent(state.contest.id)}/editorial`;
  const dlUrl = `${pdfUrl}?download=1`;
  el.innerHTML = `
    <div class="editorial-bar">
      <div class="editorial-name">
        <span class="chip editorial">PDF 题解</span>
        <b title="${esc(pdfName)}">${esc(pdfName)}</b>
      </div>
      <div class="editorial-ops">
        <a class="btn ghost sm" href="${pdfUrl}" target="_blank" rel="noopener">新窗口阅读 PDF</a>
        <a class="btn sm" href="${dlUrl}" download="${esc(pdfName)}">下载 PDF</a>
      </div>
    </div>
    <div class="editorial-mobile-tip">提示：如手机或平板端内置预览仅显示首页，请点击上方「新窗口阅读 PDF」或「下载 PDF」完整翻页查看。</div>
    <div class="editorial-frame-wrap">
      <iframe class="editorial-frame" src="${pdfUrl}" title="${esc(pdfName)}"></iframe>
    </div>`;
}

/* ================= 实时通信与移动端切后台恢复同步 ================= */
async function syncAfterWake() {
  try {
    await loadContest();
    if (state.registered) await refreshMine();
    renderProblems();
    renderRecords();
    renderEditorial();
    await loadScoreboard();
  } catch { /* 忽略临时网络错误 */ }
}

function reconnectSocket() {
  if (state.socket) {
    try { state.socket.close(); } catch { /* 忽略 */ }
    state.socket = null;
  }
  connectSocket();
}

function connectSocket() {
  const socket = io({
    auth: {
      token: API.token() || '',
      contest_id: state.contestId
    }
  });
  state.socket = socket;
  let hasConnectedOnce = false;

  socket.on('connect', () => {
    if (hasConnectedOnce) syncAfterWake();
    hasConnectedOnce = true;
  });

  if (!visibilityBound) {
    visibilityBound = true;
    let lastHiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        lastHiddenAt = Date.now();
      } else if (document.visibilityState === 'visible' && lastHiddenAt && Date.now() - lastHiddenAt > 5000) {
        lastHiddenAt = 0;
        syncAfterWake();
      }
    });
  }

  socket.on('account-kicked', data => {
    API.clearToken();
    toast((data && data.reason) || '该账号已在其他设备登录，请重新登录', false);
    onAuthChanged(false);
  });

  socket.on('scoreboard', sb => {
    if (!sb || !sb.contest || sb.contest.id !== state.contestId) return;
    state.scoreboard = sb;
    if (state.contest) {
      state.contest.name = sb.contest.name;
      state.contest.start_time = sb.contest.start_time;
      state.contest.end_time = sb.contest.end_time;
      if (sb.contest.max_participants !== undefined) {
        state.contest.max_participants = sb.contest.max_participants;
      }
      if (sb.contest.is_rated !== undefined) {
        state.contest.is_rated = Boolean(sb.contest.is_rated);
      }
      if (sb.contest.rating_applied !== undefined) {
        state.contest.rating_applied = Boolean(sb.contest.rating_applied);
      }
      if (Array.isArray(sb.rows)) {
        state.contest.participant_count = sb.rows.length;
      }
      const maxP = state.contest.max_participants;
      state.contest.is_full = Boolean(maxP != null && maxP > 0 && state.contest.participant_count >= maxP);
      if (sb.contest.server_time != null) offsetMs = Date.now() - sb.contest.server_time;
      document.getElementById('contest-name').textContent = state.contest.name;
      if (sb.contest.status === 'upcoming' && state.problemsLoaded) {
        state.problems = [];
        state.problemsLoaded = false;
        renderProblems();
      }
      tick();
      if (statusOf(state.contest) === 'upcoming') renderBanner();
    }
    renderBoard();
  });

  socket.on('judged', async ev => {
    if (!state.registered) return;
    if (ev && ev.contest_id && ev.contest_id !== state.contestId) return;
    try {
      await refreshMine();
      renderProblems();
      renderRecords();
      if (!state.scoreboard) await loadScoreboard();
    } catch { /* 会话已失效时 refreshMine 会处理 */ }
  });

  socket.on('submitted', async ev => {
    if (!state.registered) return;
    if (ev && ev.contest_id && ev.contest_id !== state.contestId) return;
    try {
      await refreshMine();
      renderProblems();
      renderRecords();
    } catch { /* 会话已失效时 refreshMine 会处理 */ }
  });

  socket.on('disconnect', () => { /* 网络断开 */ });
}

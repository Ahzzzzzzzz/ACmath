'use strict';
const db = require('./db');
const { INITIAL_DISPLAY_RATING, INITIAL_INTERNAL_RATING, computeExpectedRanks } = require('./rating');

// 比赛状态由时间动态计算
function contestStatus(contest, now = Date.now()) {
  if (now < contest.start_time) return 'upcoming';
  if (now <= contest.end_time) return 'running';
  return 'ended';
}

// 分钟数 -> "h:mm"
function fmtTime(min) {
  const total = Math.max(0, Math.floor(min));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${h}:${String(m).padStart(2, '0')}`;
}

/**
 * ICPC 计分与 Rating / 预期排名融合：
 * - 只有 AC 才计题数；题目用时 = 从比赛开始到首次 AC 的分钟数 + 此前每次错误提交 × 20 分钟
 * - 未 AC 不计罚时；AC 之后的提交（包括 WA）一律不再计
 * - 赛前（upcoming）按 Rating 降序展示预期排名；赛中/赛后按解题数降序 → 罚时升序 → 最后 AC 时间升序 → Rating 降序 → 用户名升序
 * - 赛前及赛时在榜单上提供每位选手的 expectedRank（按 Rating 排序的预期排名）
 * - 赛后若本场为 Rated 且已结算，附带 ratingChange（oldRating / newRating / delta / performance）
 */
function computeScoreboard(contestId, now = Date.now()) {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
  if (!contest) return null;
  const status = contestStatus(contest, now);
  const problems = db.prepare('SELECT id, letter, title, type FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contestId);
  const users = db.prepare(`
    SELECT u.id, u.account_id, u.username, u.is_rated AS user_is_rated,
           a.rating AS account_rating,
           a.internal_rating AS account_internal_rating,
           a.rated_contests AS account_rated_contests
    FROM users u
    LEFT JOIN accounts a ON a.id = u.account_id
    WHERE u.contest_id = ? AND u.username IS NOT NULL
  `).all(contestId);
  const subs = db.prepare('SELECT id, problem_id, user_id, verdict, submit_time FROM submissions WHERE contest_id = ? ORDER BY submit_time ASC, id ASC').all(contestId);

  // 若本场已结算 Rating，读取历史结算快照（保证赛后展示结算时的预期排名与涨跌）
  const rcMap = new Map();
  if (contest.rating_applied) {
    const rcs = db.prepare('SELECT * FROM rating_changes WHERE contest_id = ?').all(contestId);
    for (const rc of rcs) rcMap.set(rc.account_id, rc);
  }

  // 计算预期排名：
  // - Rated 比赛：仅对选择 Rated 参赛的选手互算预期排名（与赛后结算池一致；选择 Unrated 者不占 Rated 预期名次）
  // - Unrated 比赛：对全部选手按当前 Rating 降序给出参考预期排名
  const contestRated = Boolean(contest.is_rated);
  const expPool = contestRated
    ? users.filter(u => Boolean(u.user_is_rated))
    : users;
  const effectiveRatings = expPool.map(u => {
    const rc = u.account_id ? rcMap.get(u.account_id) : null;
    const baseRating = rc ? rc.old_rating
      : (u.account_rating != null ? u.account_rating : INITIAL_DISPLAY_RATING);
    const baseInternal = rc && rc.old_internal_rating != null
      ? rc.old_internal_rating
      : (u.account_internal_rating != null ? u.account_internal_rating : INITIAL_INTERNAL_RATING);
    return { id: u.id, rating: baseRating, internalRating: baseInternal };
  });
  const expMap = computeExpectedRanks(effectiveRatings);

  const probStats = {};
  for (const p of problems) probStats[p.id] = { acCount: 0, tryUsers: 0, subCount: 0 };

  const rows = users.map(u => {
    const mine = subs.filter(s => s.user_id === u.id);
    const per = {};
    let solved = 0, penalty = 0, lastAc = 0;
    for (const p of problems) {
      const ps = mine.filter(s => s.problem_id === p.id);
      if (ps.length > 0) probStats[p.id].tryUsers++;
      let wrongs = 0, pending = 0;
      let ac = null;
      let effectiveSubs = 0;
      for (const s of ps) {
        effectiveSubs++;
        if (s.verdict === 'AC') { ac = s; break; }
        if (s.verdict === 'WA') wrongs++;
        else pending++;
      }
      probStats[p.id].subCount += effectiveSubs;
      if (ac) {
        solved++;
        probStats[p.id].acCount++;
        const base = Math.max(0, (ac.submit_time - contest.start_time) / 60000);
        const min = base + wrongs * 20;
        penalty += min;
        lastAc = Math.max(lastAc, ac.submit_time);
        per[p.id] = {
          solved: true, wrongs, pending: 0, attempts: ps.length,
          time: fmtTime(min), rawTime: fmtTime(base), rawMin: Math.floor(base),
          acTime: ac.submit_time
        };
      } else {
        per[p.id] = { solved: false, wrongs, pending, attempts: ps.length };
      }
    }

    const rc = u.account_id ? rcMap.get(u.account_id) : null;
    const isRatedEntry = Boolean(contestRated && u.user_is_rated);
    const exp = expMap.get(u.id) || null;
    const currentRating = u.account_rating != null ? u.account_rating : INITIAL_DISPLAY_RATING;
    const ratedContests = u.account_rated_contests || 0;

    return {
      userId: u.id,
      accountId: u.account_id || null,
      username: u.username,
      isRatedEntry,
      rating: rc ? rc.new_rating : currentRating,
      preRating: rc ? rc.old_rating : currentRating,
      ratedContests,
      expectedRank: rc ? rc.expected_rank : (exp ? exp.expectedRank : null),
      expectedSeed: exp ? exp.expectedSeed : null,
      ratingChange: rc ? {
        oldRating: rc.old_rating,
        newRating: rc.new_rating,
        delta: rc.delta,
        performance: rc.performance
      } : null,
      solved,
      penalty,
      lastAc,
      totalSubs: mine.length,
      per
    };
  });

  if (status === 'upcoming') {
    // 赛前按 Rating 降序展示预期排名顺序（Rated 场次中 Rated 报名排在最前）
    rows.sort((a, b) =>
      (contestRated ? ((b.isRatedEntry ? 1 : 0) - (a.isRatedEntry ? 1 : 0)) : 0) ||
      b.preRating - a.preRating ||
      b.ratedContests - a.ratedContests ||
      a.username.localeCompare(b.username)
    );
  } else {
    rows.sort((a, b) =>
      b.solved - a.solved ||
      a.penalty - b.penalty ||
      a.lastAc - b.lastAc ||
      b.preRating - a.preRating ||
      a.username.localeCompare(b.username)
    );
  }

  // 每题第一个 AC 的选手（一血）
  const firstBlood = {};
  for (const p of problems) {
    let best = null;
    for (const r of rows) {
      if (r.per[p.id].solved && (!best || r.per[p.id].acTime < best.acTime)) best = { userId: r.userId, acTime: r.per[p.id].acTime };
    }
    if (best) firstBlood[p.id] = best.userId;
  }

  return {
    contest: {
      id: contest.id,
      name: contest.name,
      start_time: contest.start_time,
      end_time: contest.end_time,
      max_participants: contest.max_participants ?? null,
      is_rated: Boolean(contest.is_rated),
      rating_applied: Boolean(contest.rating_applied),
      rating_applied_at: contest.rating_applied_at || null,
      status,
      server_time: now
    },
    problems: problems.map(p => ({
      id: p.id, letter: p.letter, title: p.title, type: p.type,
      acCount: probStats[p.id].acCount,
      tryUsers: probStats[p.id].tryUsers,
      subCount: probStats[p.id].subCount
    })),
    firstBlood,
    rows: rows.map((r, i) => ({ rank: status === 'upcoming' ? (r.expectedRank != null ? r.expectedRank : (i + 1)) : (i + 1), ...r }))
  };
}

// 统一广播排行榜到比赛房间与管理后台
function broadcastScoreboard(contestId, io) {
  if (!io || !contestId) return;
  const sb = computeScoreboard(contestId);
  if (!sb) return;
  io.to(`contest:${contestId}`).emit('scoreboard', sb);
  io.to('admin').emit('scoreboard', sb);
}

module.exports = { computeScoreboard, broadcastScoreboard, contestStatus, fmtTime };

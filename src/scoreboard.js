'use strict';
const db = require('./db');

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
 * ICPC 计分：
 * - 只有 AC 才计题数；题目用时 = 从比赛开始到首次 AC 的分钟数 + 此前每次错误提交 × 20 分钟
 * - 未 AC 不计罚时；AC 之后的提交（包括 WA）一律不再计
 * - 排名：解题数降序（第一优先级）→ 总罚时升序（第二优先级）
 */
function computeScoreboard(contestId, now = Date.now()) {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
  if (!contest) return null;
  const problems = db.prepare('SELECT id, letter, title, type FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contestId);
  const users = db.prepare('SELECT id, username FROM users WHERE contest_id = ? AND username IS NOT NULL').all(contestId);
  const subs = db.prepare('SELECT id, problem_id, user_id, verdict, submit_time FROM submissions WHERE contest_id = ? ORDER BY submit_time ASC, id ASC').all(contestId);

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
    return { userId: u.id, username: u.username, solved, penalty, lastAc, totalSubs: mine.length, per };
  });

  rows.sort((a, b) =>
    b.solved - a.solved ||
    a.penalty - b.penalty ||
    a.lastAc - b.lastAc ||
    a.username.localeCompare(b.username)
  );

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
      id: contest.id, name: contest.name,
      start_time: contest.start_time, end_time: contest.end_time,
      status: contestStatus(contest, now), server_time: now
    },
    problems: problems.map(p => ({
      id: p.id, letter: p.letter, title: p.title, type: p.type,
      acCount: probStats[p.id].acCount,
      tryUsers: probStats[p.id].tryUsers,
      subCount: probStats[p.id].subCount
    })),
    firstBlood,
    rows: rows.map((r, i) => ({ rank: i + 1, ...r }))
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

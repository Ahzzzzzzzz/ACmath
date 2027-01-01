'use strict';
const express = require('express');
const db = require('../db');
const { requireAccount, optionalAccount } = require('../auth');
const { computeScoreboard, contestStatus } = require('../scoreboard');
const { INITIAL_DISPLAY_RATING, getRatingColorKey } = require('../rating');

const router = express.Router();

function buildProfileResponse(acct, viewerAccount) {
  const isSelf = Boolean(viewerAccount && viewerAccount.id === acct.id);
  const rating = acct.rating != null ? acct.rating : INITIAL_DISPLAY_RATING;
  const maxRating = acct.max_rating != null ? acct.max_rating : INITIAL_DISPLAY_RATING;
  const ratedContests = acct.rated_contests || 0;

  // 全站 Rating 排名（仅在参加过至少一场已结算 Rated 比赛时统计）
  let ratingRank = null;
  let totalRatedUsers = 0;
  if (ratedContests > 0) {
    totalRatedUsers = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE disabled = 0 AND rated_contests > 0').get().n;
    const higher = db.prepare(`
      SELECT COUNT(*) AS n FROM accounts
      WHERE disabled = 0 AND rated_contests > 0 AND rating > ?
    `).get(rating).n;
    ratingRank = higher + 1;
  }

  // 提交与解题汇总
  const subStats = db.prepare(`
    SELECT COUNT(*) AS total_subs,
           SUM(CASE WHEN s.verdict = 'AC' THEN 1 ELSE 0 END) AS ac_subs,
           COUNT(DISTINCT CASE WHEN s.verdict = 'AC' THEN s.problem_id END) AS solved_problems
    FROM submissions s
    JOIN users u ON u.id = s.user_id
    WHERE u.account_id = ?
  `).get(acct.id);

  // Rating 变化历史（按时间正序，用于绘制折线图）
  const historyRows = db.prepare(`
    SELECT rc.*, c.name AS contest_name, c.start_time, c.end_time
    FROM rating_changes rc
    JOIN contests c ON c.id = rc.contest_id
    WHERE rc.account_id = ?
    ORDER BY rc.created_at ASC, rc.id ASC
  `).all(acct.id);

  const rcByContest = new Map();
  let bestRank = null;
  for (const h of historyRows) {
    rcByContest.set(h.contest_id, h);
    if (bestRank == null || h.rank < bestRank) bestRank = h.rank;
  }

  // 全部参赛记录（按比赛时间倒序）
  const regs = db.prepare(`
    SELECT u.id AS user_id, u.contest_id, u.is_rated AS user_is_rated, u.created_at AS registered_at,
           c.name AS contest_name, c.start_time, c.end_time, c.is_rated, c.rating_applied,
           (SELECT COUNT(*) FROM users u2 WHERE u2.contest_id = c.id AND u2.username IS NOT NULL) AS participant_count
    FROM users u
    JOIN contests c ON c.id = u.contest_id
    WHERE u.account_id = ?
    ORDER BY c.start_time DESC, c.id DESC
  `).all(acct.id);

  const now = Date.now();
  const contests = regs.map(reg => {
    const st = contestStatus(reg, now);
    const rc = rcByContest.get(reg.contest_id);
    if (rc) {
      return {
        contest_id: reg.contest_id,
        contest_name: reg.contest_name,
        start_time: reg.start_time,
        end_time: reg.end_time,
        status: st,
        is_rated: Boolean(reg.is_rated),
        user_is_rated: true,
        rating_applied: Boolean(reg.rating_applied),
        participant_count: rc.total_participants || reg.participant_count,
        rank: rc.rank,
        expected_rank: rc.expected_rank,
        solved: rc.solved,
        penalty: Math.floor(rc.penalty || 0),
        rating_change: {
          old_rating: rc.old_rating,
          new_rating: rc.new_rating,
          delta: rc.delta,
          performance: rc.performance
        }
      };
    }

    // 未结算 / Unrated 比赛：实时计算该场当前排名与预期排名
    const sb = computeScoreboard(reg.contest_id, now);
    const myRow = sb ? sb.rows.find(r => r.userId === reg.user_id) : null;
    if (myRow && st !== 'upcoming' && (bestRank == null || myRow.rank < bestRank)) {
      bestRank = myRow.rank;
    }
    return {
      contest_id: reg.contest_id,
      contest_name: reg.contest_name,
      start_time: reg.start_time,
      end_time: reg.end_time,
      status: st,
      is_rated: Boolean(reg.is_rated),
      user_is_rated: Boolean(reg.is_rated && reg.user_is_rated),
      rating_applied: Boolean(reg.rating_applied),
      participant_count: sb ? sb.rows.length : reg.participant_count,
      rank: myRow ? myRow.rank : null,
      expected_rank: myRow ? myRow.expectedRank : null,
      solved: myRow ? myRow.solved : 0,
      penalty: myRow ? Math.floor(myRow.penalty || 0) : 0,
      rating_change: null
    };
  });

  return {
    account: {
      id: acct.id,
      username: acct.username,
      rating,
      max_rating: maxRating,
      rated_contests: ratedContests,
      color_key: getRatingColorKey(rating, ratedContests),
      max_color_key: getRatingColorKey(maxRating, ratedContests),
      disabled: Boolean(acct.disabled),
      created_at: acct.created_at,
      is_self: isSelf,
      ...(isSelf ? { email: acct.email } : {})
    },
    stats: {
      total_contests: regs.length,
      rated_contests: ratedContests,
      total_submissions: (subStats && subStats.total_subs) || 0,
      accepted_submissions: (subStats && subStats.ac_subs) || 0,
      solved_problems: (subStats && subStats.solved_problems) || 0,
      best_rank: bestRank,
      rating_rank: ratingRank,
      total_rated_users: totalRatedUsers
    },
    rating_history: historyRows.map(h => ({
      contest_id: h.contest_id,
      contest_name: h.contest_name,
      start_time: h.start_time,
      end_time: h.end_time,
      settled_at: h.created_at,
      rank: h.rank,
      expected_rank: h.expected_rank,
      total_participants: h.total_participants,
      solved: h.solved,
      penalty: Math.floor(h.penalty || 0),
      performance: h.performance,
      old_rating: h.old_rating,
      new_rating: h.new_rating,
      delta: h.delta
    })),
    contests
  };
}

// 全站 Rating 排行榜（公开可查）
router.get('/rating/leaderboard', optionalAccount, (req, res) => {
  const rows = db.prepare(`
    SELECT a.id, a.username, a.rating, a.max_rating, a.rated_contests, a.created_at,
           (SELECT COUNT(*) FROM users u WHERE u.account_id = a.id) AS contest_count,
           (SELECT COUNT(DISTINCT CASE WHEN s.verdict = 'AC' THEN s.problem_id END)
            FROM submissions s JOIN users u ON u.id = s.user_id WHERE u.account_id = a.id) AS solved_problems
    FROM accounts a
    WHERE a.disabled = 0
    ORDER BY (CASE WHEN a.rated_contests > 0 THEN 0 ELSE 1 END) ASC,
             a.rating DESC,
             a.max_rating DESC,
             a.rated_contests DESC,
             a.id ASC
    LIMIT 500
  `).all();

  let lastRating = null;
  let lastRank = 0;
  let ratedIdx = 0;
  const list = rows.map(r => {
    const isRated = (r.rated_contests || 0) > 0;
    let rank = null;
    if (isRated) {
      ratedIdx++;
      if (lastRating !== null && r.rating === lastRating) {
        rank = lastRank;
      } else {
        rank = ratedIdx;
        lastRank = rank;
        lastRating = r.rating;
      }
    }
    return {
      rank,
      id: r.id,
      username: r.username,
      rating: r.rating != null ? r.rating : INITIAL_DISPLAY_RATING,
      max_rating: r.max_rating != null ? r.max_rating : INITIAL_DISPLAY_RATING,
      rated_contests: r.rated_contests || 0,
      color_key: getRatingColorKey(r.rating, r.rated_contests),
      contest_count: r.contest_count || 0,
      solved_problems: r.solved_problems || 0
    };
  });
  res.json(list);
});

// 本人个人主页快捷接口
router.get('/profile/me', requireAccount, (req, res) => {
  const acct = db.prepare('SELECT id, email, username, rating, max_rating, rated_contests, disabled, created_at FROM accounts WHERE id = ?').get(req.account.id);
  if (!acct) return res.status(404).json({ error: '账户不存在' });
  res.json(buildProfileResponse(acct, req.account));
});

// 公开个人主页（支持按账户 ID 或用户名查询，不向他人暴露邮箱）
router.get('/profile/:key', optionalAccount, (req, res) => {
  const raw = String(req.params.key || '').trim();
  if (!raw) return res.status(400).json({ error: '请指定用户' });
  let acct = null;
  if (/^\d+$/.test(raw)) {
    acct = db.prepare('SELECT id, email, username, rating, max_rating, rated_contests, disabled, created_at FROM accounts WHERE id = ?').get(parseInt(raw, 10));
  }
  if (!acct) {
    acct = db.prepare('SELECT id, email, username, rating, max_rating, rated_contests, disabled, created_at FROM accounts WHERE lower(username) = lower(?)').get(raw);
  }
  if (!acct) return res.status(404).json({ error: '用户不存在' });
  res.json(buildProfileResponse(acct, req.account));
});

module.exports = router;

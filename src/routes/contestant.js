'use strict';
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const {
  readToken,
  resolveAdminAuth,
  requireAccount,
  optionalAccount,
  requireAccountOrAdmin
} = require('../auth');
const { computeScoreboard, broadcastScoreboard, contestStatus } = require('../scoreboard');
const { judgeSubmission } = require('../judge');
const { normalizeSubmission, findSubmissionByImage } = require('../images');

const router = express.Router();

// 选手提交冷却记录（结合内存 Map 防并发连点 + 数据库 MAX(submit_time) 抗重启）
const lastSubmitAt = new Map();
function getUserLastSubmitTime(userId) {
  const mem = lastSubmitAt.get(userId) || 0;
  const row = db.prepare('SELECT MAX(submit_time) AS last_time FROM submissions WHERE user_id = ?').get(userId);
  const dbTime = (row && row.last_time) ? Number(row.last_time) : 0;
  return Math.max(mem, dbTime);
}
function recordUserSubmitTime(userId, now) {
  lastSubmitAt.set(userId, now);
  if (lastSubmitAt.size > 2000) {
    const cutoff = now - Math.max(config.submitCooldownMs, 60000);
    for (const [uid, ts] of lastSubmitAt) {
      if (ts < cutoff) lastSubmitAt.delete(uid);
    }
  }
}

// 选手提交图片存储（支持单次多图上传）
const submissionUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.submissionDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.jpg`)
  }),
  limits: { fileSize: 20 * 1024 * 1024, files: config.maxSubmissionImages }
});
const submissionFilesMiddleware = submissionUpload.fields([
  { name: 'image', maxCount: config.maxSubmissionImages },
  { name: 'images', maxCount: config.maxSubmissionImages }
]);

// 自主报名比赛（严格仅允许报名未开始的比赛；管理员设为 Rated 时选手可自选 Rated / Unrated，管理员设为 Unrated 时选手只能 Unrated）
router.post('/contests/:contestId/register', requireAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const status = contestStatus(contest);
  if (status !== 'upcoming') {
    return res.status(403).json({
      error: status === 'running'
        ? '比赛已开始，报名已截止（未报名用户可观看题目与排行榜，但无法提交）'
        : '比赛已结束，无法报名'
    });
  }

  const contestRated = Boolean(contest.is_rated);
  const rawReqRated = req.body && Object.prototype.hasOwnProperty.call(req.body, 'is_rated') ? req.body.is_rated : undefined;
  const wantsRated = rawReqRated === true || rawReqRated === 1 || rawReqRated === '1';
  const wantsUnrated = rawReqRated === false || rawReqRated === 0 || rawReqRated === '0';
  if (!contestRated && wantsRated) {
    return res.status(400).json({ error: '本场比赛为 Unrated，仅支持以 Unrated 身份报名' });
  }
  const userIsRated = contestRated ? (wantsUnrated ? 0 : 1) : 0;

  const existing = db.prepare('SELECT id, is_rated FROM users WHERE contest_id = ? AND account_id = ?').get(cid, req.account.id);
  if (existing) {
    return res.json({
      ok: true,
      registered: true,
      already: true,
      is_rated: Boolean(contestRated && existing.is_rated),
      user_id: existing.id
    });
  }
  const dupName = db.prepare('SELECT id FROM users WHERE contest_id = ? AND lower(username) = lower(?)').get(cid, req.account.username);
  if (dupName) {
    return res.status(409).json({ error: '该场比赛已存在同名历史选手记录，请联系管理员处理' });
  }
  if (contest.max_participants != null && contest.max_participants > 0) {
    const curCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE contest_id = ? AND username IS NOT NULL').get(cid).n;
    if (curCount >= contest.max_participants) {
      return res.status(409).json({ error: `本场比赛报名人数已满（上限 ${contest.max_participants} 人）`, full: true });
    }
  }
  const info = db.prepare(`
    INSERT INTO users (contest_id, account_id, password, username, is_rated, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(cid, req.account.id, `acct:${req.account.id}`, req.account.username, userIsRated, Date.now());
  broadcastScoreboard(cid, req.app.get('io'));
  res.json({ ok: true, registered: true, is_rated: Boolean(userIsRated), user_id: Number(info.lastInsertRowid) });
});

// 赛前切换个人报名模式（Rated / Unrated，仅未开始且比赛本身为 Rated 时可切换）
router.put('/contests/:contestId/register', requireAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'upcoming') {
    return res.status(403).json({ error: '比赛已开始或已结束，无法修改报名模式' });
  }
  const reg = db.prepare('SELECT id FROM users WHERE contest_id = ? AND account_id = ?').get(cid, req.account.id);
  if (!reg) return res.status(404).json({ error: '您尚未报名本场比赛' });
  const contestRated = Boolean(contest.is_rated);
  const raw = req.body && req.body.is_rated;
  const nextRated = raw === true || raw === 1 || raw === '1';
  if (!contestRated && nextRated) {
    return res.status(400).json({ error: '本场比赛为 Unrated，仅支持 Unrated 模式参赛' });
  }
  const val = contestRated && nextRated ? 1 : 0;
  db.prepare('UPDATE users SET is_rated = ? WHERE id = ?').run(val, reg.id);
  broadcastScoreboard(cid, req.app.get('io'));
  res.json({ ok: true, is_rated: Boolean(val) });
});

// 赛前取消报名（仅未开始阶段允许）
router.delete('/contests/:contestId/register', requireAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'upcoming') {
    return res.status(403).json({ error: '比赛已开始或已结束，无法取消报名' });
  }
  const reg = db.prepare('SELECT id FROM users WHERE contest_id = ? AND account_id = ?').get(cid, req.account.id);
  if (reg) {
    db.prepare('DELETE FROM users WHERE id = ?').run(reg.id);
    broadcastScoreboard(cid, req.app.get('io'));
  }
  res.json({ ok: true, registered: false });
});

// 统一比赛详情接口（已报名选手 / 未报名观战者 / 游客均可访问；未开始隐藏题目，开赛后所有人可看题与榜单，仅已报名可提交）
router.get('/contests/:contestId', optionalAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const now = Date.now();
  const status = contestStatus(contest, now);
  const problems = status === 'upcoming'
    ? []
    : db.prepare('SELECT id, letter, title, type, statement_image, sort_order FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contest.id);
  const participantCount = db.prepare('SELECT COUNT(*) AS n FROM users WHERE contest_id = ? AND username IS NOT NULL').get(contest.id).n;

  let regUser = null;
  if (req.account) {
    regUser = db.prepare('SELECT id, username, is_rated FROM users WHERE contest_id = ? AND account_id = ?').get(contest.id, req.account.id) || null;
  }
  const registered = Boolean(regUser);
  const registeredRated = regUser ? Boolean(contest.is_rated && regUser.is_rated) : null;
  const cooldownMs = config.submitCooldownMs;
  const lastSub = (regUser && cooldownMs > 0) ? getUserLastSubmitTime(regUser.id) : 0;
  const cooldownRemainingMs = (regUser && cooldownMs > 0 && lastSub > 0)
    ? Math.max(0, lastSub + cooldownMs - now)
    : 0;

  const maxP = contest.max_participants ?? null;
  let acctExtra = null;
  if (req.account) {
    acctExtra = db.prepare('SELECT rating, max_rating, rated_contests FROM accounts WHERE id = ?').get(req.account.id);
  }
  res.json({
    contest: {
      id: contest.id,
      name: contest.name,
      author: contest.author || '',
      start_time: contest.start_time,
      end_time: contest.end_time,
      status,
      server_time: now,
      max_images: config.maxSubmissionImages,
      submit_cooldown_sec: config.submitCooldownSec,
      participant_count: participantCount,
      max_participants: maxP,
      is_rated: Boolean(contest.is_rated),
      rating_applied: Boolean(contest.rating_applied),
      rating_applied_at: contest.rating_applied_at || null,
      has_editorial: Boolean(status === 'ended' && contest.editorial_pdf),
      editorial_name: status === 'ended' ? (contest.editorial_name || null) : null,
      is_full: Boolean(maxP != null && maxP > 0 && participantCount >= maxP)
    },
    account: req.account ? {
      id: req.account.id,
      email: req.account.email,
      username: req.account.username,
      rating: (acctExtra && acctExtra.rating != null) ? acctExtra.rating : 0,
      max_rating: (acctExtra && acctExtra.max_rating != null) ? acctExtra.max_rating : 0,
      rated_contests: (acctExtra && acctExtra.rated_contests) || 0
    } : null,
    registered,
    registered_rated: registeredRated,
    can_submit: Boolean(registered && status === 'running'),
    me: regUser ? {
      id: regUser.id,
      account_id: req.account.id,
      username: regUser.username,
      is_rated: registeredRated,
      cooldown_remaining_ms: cooldownRemainingMs
    } : null,
    problems
  });
});

// 排行榜（所有人可查看：赛前看报名名单，赛中实时看榜，赛后看终榜）
router.get('/contests/:contestId/scoreboard', optionalAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const sb = computeScoreboard(cid);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });
  res.json(sb);
});

// 兼容赛后公开榜单旧路径
router.get('/public/contests/:contestId/scoreboard', (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const sb = computeScoreboard(cid);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });
  res.json(sb);
});

// 赛后公开：查看所有人的提交记录（仅已结束比赛开放，无需登录）
router.get('/public/contests/:contestId/submissions', (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'ended') {
    return res.status(403).json({ error: '比赛结束后才可公开查看他人提交' });
  }
  const userId = parseInt(req.query.user_id, 10) || null;
  const problemId = parseInt(req.query.problem_id, 10) || null;
  const verdict = String(req.query.verdict || '').trim();

  let sql = `
    SELECT s.id, s.contest_id, s.problem_id, s.user_id,
           s.answer_text, s.answer_image, s.answer_images,
           s.verdict, s.judge_reason, s.judged_by, s.submit_time, s.judged_time,
           u.username, p.letter, p.title, p.type
    FROM submissions s
    JOIN users u ON u.id = s.user_id
    JOIN problems p ON p.id = s.problem_id
    WHERE s.contest_id = ?
  `;
  const args = [contest.id];
  if (userId) { sql += ' AND s.user_id = ?'; args.push(userId); }
  if (problemId) { sql += ' AND s.problem_id = ?'; args.push(problemId); }
  if (verdict && ['AC', 'WA', 'pending', 'error'].includes(verdict)) {
    sql += ' AND s.verdict = ?';
    args.push(verdict);
  }
  sql += (userId && problemId)
    ? ' ORDER BY s.submit_time ASC, s.id ASC LIMIT 500'
    : ' ORDER BY s.submit_time DESC, s.id DESC LIMIT 500';

  const rows = db.prepare(sql).all(...args).map(normalizeSubmission);
  res.json(rows);
});

// 我在指定比赛中的提交记录（赛时隐藏判题理由；比赛结束后自动解锁 judge_reason）
router.get('/contests/:contestId/submissions/mine', requireAccount, (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const regUser = db.prepare('SELECT id FROM users WHERE contest_id = ? AND account_id = ?').get(cid, req.account.id);
  if (!regUser) return res.json([]);
  const ended = contestStatus(contest) === 'ended';
  const cols = ended
    ? 's.id, s.problem_id, s.answer_text, s.answer_image, s.answer_images, s.verdict, s.judge_reason, s.judged_by, s.submit_time, s.judged_time, p.letter, p.title, p.type'
    : 's.id, s.problem_id, s.answer_text, s.answer_image, s.answer_images, s.verdict, s.submit_time, s.judged_time, p.letter, p.title, p.type';
  const rows = db.prepare(`
    SELECT ${cols}
    FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? ORDER BY s.submit_time DESC, s.id DESC
  `).all(regUser.id).map(normalizeSubmission);
  res.json(rows);
});

// 提交：必须登录个人账户且已在赛前报名本场比赛，且比赛处于进行中
router.post('/submissions', requireAccount, submissionFilesMiddleware, (req, res) => {
  const uploadedFiles = [
    ...((req.files && req.files.image) || []),
    ...((req.files && req.files.images) || [])
  ];
  const dropFiles = () => {
    for (const f of uploadedFiles) {
      if (f && f.path) fs.rm(f.path, { force: true }, () => {});
    }
  };

  const pid = parseInt(req.body && req.body.problem_id, 10);
  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(pid);
  if (!problem) { dropFiles(); return res.status(404).json({ error: '题目不存在' }); }
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(problem.contest_id);
  if (!contest) { dropFiles(); return res.status(404).json({ error: '比赛不存在' }); }

  const status = contestStatus(contest);
  if (status !== 'running') {
    dropFiles();
    return res.status(403).json({ error: status === 'upcoming' ? '比赛尚未开始' : '比赛已结束，无法提交' });
  }

  const regUser = db.prepare('SELECT id, username FROM users WHERE contest_id = ? AND account_id = ?').get(contest.id, req.account.id);
  if (!regUser) {
    dropFiles();
    return res.status(403).json({ error: '您未报名本场比赛，仅支持观看题目与排行榜，无法提交' });
  }

  let answerText = null, answerImage = null, answerImagesJson = null;
  if (problem.type === 'proof' || problem.type === 'blank') {
    if (!uploadedFiles.length) {
      return res.status(400).json({ error: problem.type === 'blank' ? '填空题必须上传答案图片' : '大题必须上传解答图片' });
    }
    if (uploadedFiles.length > config.maxSubmissionImages) {
      dropFiles();
      return res.status(400).json({ error: `单次最多上传 ${config.maxSubmissionImages} 张图片` });
    }
    const savedNames = uploadedFiles.map(f => path.basename(f.path));
    answerImage = savedNames[0];
    answerImagesJson = JSON.stringify(savedNames);
  } else {
    dropFiles();
    const text = String((req.body && req.body.answer_text) || '').trim();
    if (!text) return res.status(400).json({ error: '请填写答案' });
    if (text.length > 500) return res.status(400).json({ error: '答案过长（最多 500 字符）' });
    answerText = text;
  }

  const now = Date.now();
  const cooldownMs = config.submitCooldownMs;
  if (cooldownMs > 0) {
    const lastTime = getUserLastSubmitTime(regUser.id);
    const remainingMs = lastTime > 0 ? (lastTime + cooldownMs - now) : 0;
    if (remainingMs > 0) {
      dropFiles();
      const retrySec = Math.max(1, Math.ceil(remainingMs / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: `提交过于频繁，请 ${retrySec} 秒后再试`,
        retry_after_ms: remainingMs,
        retry_after_sec: retrySec
      });
    }
  }

  recordUserSubmitTime(regUser.id, now);
  const info = db.prepare(`
    INSERT INTO submissions (contest_id, problem_id, user_id, answer_text, answer_image, answer_images, verdict, submit_time)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(contest.id, problem.id, regUser.id, answerText, answerImage, answerImagesJson, now);
  const sub = normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(info.lastInsertRowid));

  const io = req.app.get('io');
  io.to(`account:${req.account.id}`).emit('submitted', { id: sub.id, contest_id: contest.id, user_id: sub.user_id, problem_id: sub.problem_id });
  io.to('admin').emit('submission-new', { ...sub, username: regUser.username || req.account.username || '' });
  broadcastScoreboard(contest.id, io);

  // 异步 AI 判题
  const accountId = req.account.id;
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      const norm = normalizeSubmission(updated);
      io.to(`account:${accountId}`).emit('judged', {
        id: norm.id, contest_id: contest.id, user_id: norm.user_id, problem_id: norm.problem_id, verdict: norm.verdict
      });
      io.to('admin').emit('submission-updated', { ...norm, username: regUser.username || req.account.username || '' });
      broadcastScoreboard(contest.id, io);
    })
    .catch(err => console.error('[judge] 判题失败：', err && err.message));

  res.json({
    id: sub.id,
    status: 'pending',
    image_count: sub.answer_images.length,
    cooldown_sec: config.submitCooldownSec,
    cooldown_ms: cooldownMs
  });
});

// 比赛题解 PDF（仅已结束比赛开放给所有人在线阅读/下载；未结束前仅有效管理员可预览）
router.get('/contests/:contestId/editorial', (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).send('bad request');
  const contest = db.prepare('SELECT id, name, start_time, end_time, editorial_pdf, editorial_name FROM contests WHERE id = ?').get(cid);
  if (!contest || !contest.editorial_pdf) return res.status(404).send('not found');

  if (contestStatus(contest) !== 'ended') {
    const payload = readToken(req);
    if (!payload || payload.role !== 'admin' || !resolveAdminAuth(payload)) {
      return res.status(payload ? 403 : 401).send(payload ? '比赛结束后才可查看题解' : '未登录');
    }
  }

  const filePath = path.join(config.editorialDir, contest.editorial_pdf);
  if (!fs.existsSync(filePath)) return res.status(404).send('not found');
  const downloadName = contest.editorial_name || `${contest.name || 'editorial'}.pdf`;
  const disp = req.query && req.query.download === '1' ? 'attachment' : 'inline';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Disposition', `${disp}; filename="editorial.pdf"; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
  res.sendFile(filePath);
});

// 题面图片（赛前仅管理员可见；开赛后与赛后所有人可公开查看，支持未报名用户观战看题）
router.get('/files/statements/:file', (req, res) => {
  const p = db.prepare('SELECT * FROM problems WHERE statement_image = ?').get(req.params.file);
  if (!p) return res.status(404).send('not found');
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(p.contest_id);
  if (!contest) return res.status(404).send('not found');
  if (contestStatus(contest) !== 'upcoming') {
    return res.sendFile(path.join(config.statementDir, req.params.file));
  }
  const payload = readToken(req);
  if (payload && payload.role === 'admin' && resolveAdminAuth(payload)) {
    return res.sendFile(path.join(config.statementDir, req.params.file));
  }
  return res.status(payload ? 403 : 401).send(payload ? '比赛尚未开始' : '未登录');
});

// 提交图片（赛前/赛中仅本人或管理员可见；比赛结束后公开可看；同时支持单图与多图提交中的任意一张）
router.get('/files/submissions/:file', (req, res) => {
  const filename = req.params.file;
  const sub = findSubmissionByImage(db, filename);
  if (sub) {
    const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(sub.contest_id);
    if (contest && contestStatus(contest) === 'ended') {
      return res.sendFile(path.join(config.submissionDir, filename));
    }
  }
  requireAccountOrAdmin(req, res, () => {
    if (!sub) return res.status(404).send('not found');
    if (req.auth.role === 'account') {
      const owner = db.prepare('SELECT account_id FROM users WHERE id = ?').get(sub.user_id);
      if (!owner || owner.account_id !== req.account.id) return res.status(403).send('forbidden');
    }
    res.sendFile(path.join(config.submissionDir, filename));
  });
});

module.exports = router;

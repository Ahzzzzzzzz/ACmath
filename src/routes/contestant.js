'use strict';
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { requireUser, requireAnyUser, loginRateLimit, loginFailed, loginSucceeded } = require('../auth');
const { computeScoreboard, broadcastScoreboard, contestStatus } = require('../scoreboard');
const { judgeSubmission } = require('../judge');
const { buildUserReportBuffer } = require('../pdf');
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

// 当前比赛信息 + 我的信息 + 题目列表
router.get('/contest', requireUser, (req, res) => {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const status = contestStatus(contest);
  const problems = status === 'upcoming'
    ? []
    : db.prepare('SELECT id, letter, title, type, statement_image, sort_order FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contest.id);
  const now = Date.now();
  const cooldownMs = config.submitCooldownMs;
  const lastSub = cooldownMs > 0 ? getUserLastSubmitTime(req.user.id) : 0;
  const cooldownRemainingMs = cooldownMs > 0 && lastSub > 0
    ? Math.max(0, lastSub + cooldownMs - now)
    : 0;
  res.json({
    contest: {
      id: contest.id, name: contest.name,
      start_time: contest.start_time, end_time: contest.end_time,
      status, server_time: now,
      max_images: config.maxSubmissionImages,
      submit_cooldown_sec: config.submitCooldownSec
    },
    me: { id: req.user.id, username: req.user.username, cooldown_remaining_ms: cooldownRemainingMs },
    problems
  });
});

// 赛后公开：比赛信息与题目列表（仅已结束比赛开放，无需登录）
router.get('/public/contests/:contestId', (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const status = contestStatus(contest);
  if (status !== 'ended') {
    return res.status(403).json({ error: '比赛尚未结束，请使用选手密码登录进入' });
  }
  const problems = db.prepare('SELECT id, letter, title, type, statement_image, sort_order FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contest.id);
  res.json({
    contest: {
      id: contest.id, name: contest.name,
      start_time: contest.start_time, end_time: contest.end_time,
      status, server_time: Date.now(),
      max_images: config.maxSubmissionImages
    },
    me: null,
    public_view: true,
    problems
  });
});

// 赛后公开：终榜（仅已结束比赛开放，无需登录）
router.get('/public/contests/:contestId/scoreboard', (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  if (!cid) return res.status(400).json({ error: '比赛参数错误' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'ended') {
    return res.status(403).json({ error: '比赛尚未结束，暂不可公开查看榜单' });
  }
  const sb = computeScoreboard(contest.id);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });
  res.json(sb);
});

// 赛后公开：查看所有人的提交记录（支持按选手 / 题目 / 结果筛选，仅已结束比赛开放，无需登录）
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
  // 单个选手的单题提交按时间正序（#1 → #2 → …）；全局/跨题列表按时间倒序
  sql += (userId && problemId)
    ? ' ORDER BY s.submit_time ASC, s.id ASC LIMIT 500'
    : ' ORDER BY s.submit_time DESC, s.id DESC LIMIT 500';

  const rows = db.prepare(sql).all(...args).map(normalizeSubmission);
  res.json(rows);
});

// 排行榜（实时数据由 Socket.IO 推送，此接口用于首次加载）
router.get('/scoreboard', requireUser, (req, res) => {
  const sb = computeScoreboard(req.user.contest_id);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });
  res.json(sb);
});

// 我的提交记录（赛时不返回判题理由；比赛结束后自动解锁 judge_reason 供选手自助查看）
router.get('/submissions/mine', requireUser, (req, res) => {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  const ended = !!(contest && contestStatus(contest) === 'ended');
  const cols = ended
    ? 's.id, s.problem_id, s.answer_text, s.answer_image, s.answer_images, s.verdict, s.judge_reason, s.judged_by, s.submit_time, s.judged_time, p.letter, p.title, p.type'
    : 's.id, s.problem_id, s.answer_text, s.answer_image, s.answer_images, s.verdict, s.submit_time, s.judged_time, p.letter, p.title, p.type';
  const rows = db.prepare(`
    SELECT ${cols}
    FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? ORDER BY s.submit_time DESC, s.id DESC
  `).all(req.user.id).map(normalizeSubmission);
  res.json(rows);
});

// 赛后选手自助导出本人提交报告 PDF（赛前/赛中禁止访问，防止提前泄露判题理由）
router.get('/report/mine.pdf', requireUser, async (req, res) => {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'ended') {
    return res.status(403).json({ error: '比赛结束后才可下载判题报告' });
  }
  try {
    const buf = await buildUserReportBuffer(req.user.id);
    const safeName = String(req.user.username || req.user.id).replace(/[\\/:*?"<>|\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`提交报告-${safeName}.pdf`)}`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

// 赛后选手凭本场密码直接导出个人提交报告 PDF（无需登录；防暴力破解限速）
router.post('/contests/:contestId/export-pdf', loginRateLimit, async (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  const pwd = String((req.body && req.body.password) || '').trim();
  if (!cid || !pwd) return res.status(400).json({ error: '请输入你的选手密码' });
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  if (contestStatus(contest) !== 'ended') {
    return res.status(403).json({ error: '比赛结束后才可导出提交报告' });
  }
  const user = db.prepare('SELECT * FROM users WHERE contest_id = ? AND password = ?').get(cid, pwd);
  if (!user) {
    loginFailed(req);
    return res.status(403).json({ error: '密码错误' });
  }
  loginSucceeded(req);
  try {
    const buf = await buildUserReportBuffer(user.id);
    const safeName = String(user.username || user.id).replace(/[\\/:*?"<>|\r\n]/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`提交报告-${safeName}.pdf`)}`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

// 提交：选择题提交文本；填空题与大题提交图片（multipart，支持单次多图）
router.post('/submissions', requireUser, submissionFilesMiddleware, (req, res) => {
  const uploadedFiles = [
    ...((req.files && req.files.image) || []),
    ...((req.files && req.files.images) || [])
  ];
  const dropFiles = () => {
    for (const f of uploadedFiles) {
      if (f && f.path) fs.rm(f.path, { force: true }, () => {});
    }
  };
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  if (!contest) { dropFiles(); return res.status(404).json({ error: '比赛不存在' }); }
  const status = contestStatus(contest);
  if (status !== 'running') {
    dropFiles();
    return res.status(403).json({ error: status === 'upcoming' ? '比赛尚未开始' : '比赛已结束，无法提交' });
  }
  if (!req.user.username) {
    dropFiles();
    return res.status(403).json({ error: '请先设置用户名后再提交' });
  }
  const pid = parseInt(req.body && req.body.problem_id, 10);
  const problem = db.prepare('SELECT * FROM problems WHERE id = ? AND contest_id = ?').get(pid, contest.id);
  if (!problem) { dropFiles(); return res.status(404).json({ error: '题目不存在' }); }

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
    const lastTime = getUserLastSubmitTime(req.user.id);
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

  recordUserSubmitTime(req.user.id, now);
  const info = db.prepare(`
    INSERT INTO submissions (contest_id, problem_id, user_id, answer_text, answer_image, answer_images, verdict, submit_time)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(contest.id, problem.id, req.user.id, answerText, answerImage, answerImagesJson, now);
  const sub = normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(info.lastInsertRowid));

  const io = req.app.get('io');
  io.to(`contest:${contest.id}`).emit('submitted', { id: sub.id, user_id: sub.user_id, problem_id: sub.problem_id });
  io.to('admin').emit('submission-new', { ...sub, username: req.user.username || '' });
  broadcastScoreboard(contest.id, io);

  // 异步 AI 判题
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      const norm = normalizeSubmission(updated);
      io.to(`contest:${contest.id}`).emit('judged', {
        id: norm.id, user_id: norm.user_id, problem_id: norm.problem_id, verdict: norm.verdict
      });
      io.to('admin').emit('submission-updated', { ...norm, username: req.user.username || '' });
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

// 题面图片（赛前不可见；赛中需登录且属本场比赛；赛后公开可看；管理员随时可看）
router.get('/files/statements/:file', (req, res) => {
  const p = db.prepare('SELECT * FROM problems WHERE statement_image = ?').get(req.params.file);
  if (p) {
    const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(p.contest_id);
    if (contest && contestStatus(contest) === 'ended') {
      return res.sendFile(path.join(config.statementDir, req.params.file));
    }
  }
  requireAnyUser(req, res, () => {
    if (!p) return res.status(404).send('not found');
    if (req.auth.role === 'user') {
      const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
      if (!contest || contest.id !== p.contest_id) return res.status(403).send('forbidden');
      if (contestStatus(contest) === 'upcoming') return res.status(403).send('比赛尚未开始');
    }
    res.sendFile(path.join(config.statementDir, req.params.file));
  });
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
  requireAnyUser(req, res, () => {
    if (!sub) return res.status(404).send('not found');
    if (req.auth.role === 'user' && sub.user_id !== req.user.id) return res.status(403).send('forbidden');
    res.sendFile(path.join(config.submissionDir, filename));
  });
});

module.exports = router;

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

const router = express.Router();

// 选手提交图片存储
const submissionUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.submissionDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`)
  }),
  limits: { fileSize: 20 * 1024 * 1024 }
});

// 当前比赛信息 + 我的信息 + 题目列表
router.get('/contest', requireUser, (req, res) => {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const status = contestStatus(contest);
  const problems = status === 'upcoming'
    ? []
    : db.prepare('SELECT id, letter, title, type, statement_image, sort_order FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(contest.id);
  res.json({
    contest: {
      id: contest.id, name: contest.name,
      start_time: contest.start_time, end_time: contest.end_time,
      status, server_time: Date.now()
    },
    me: { id: req.user.id, username: req.user.username },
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
      status, server_time: Date.now()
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
    ? 's.id, s.problem_id, s.answer_text, s.answer_image, s.verdict, s.judge_reason, s.judged_by, s.submit_time, s.judged_time, p.letter, p.title, p.type'
    : 's.id, s.problem_id, s.answer_text, s.answer_image, s.verdict, s.submit_time, s.judged_time, p.letter, p.title, p.type';
  const rows = db.prepare(`
    SELECT ${cols}
    FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? ORDER BY s.submit_time DESC, s.id DESC
  `).all(req.user.id);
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

// 提交：选择题提交文本；填空题与大题提交图片（multipart）
router.post('/submissions', requireUser, submissionUpload.single('image'), (req, res) => {
  const dropFile = () => { if (req.file) fs.rm(req.file.path, { force: true }, () => {}); };
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(req.user.contest_id);
  if (!contest) { dropFile(); return res.status(404).json({ error: '比赛不存在' }); }
  const status = contestStatus(contest);
  if (status !== 'running') {
    dropFile();
    return res.status(403).json({ error: status === 'upcoming' ? '比赛尚未开始' : '比赛已结束，无法提交' });
  }
  if (!req.user.username) {
    dropFile();
    return res.status(403).json({ error: '请先设置用户名后再提交' });
  }
  const pid = parseInt(req.body && req.body.problem_id, 10);
  const problem = db.prepare('SELECT * FROM problems WHERE id = ? AND contest_id = ?').get(pid, contest.id);
  if (!problem) { dropFile(); return res.status(404).json({ error: '题目不存在' }); }

  let answerText = null, answerImage = null;
  if (problem.type === 'proof' || problem.type === 'blank') {
    if (!req.file) {
      return res.status(400).json({ error: problem.type === 'blank' ? '填空题必须上传答案图片' : '大题必须上传解答图片' });
    }
    answerImage = path.basename(req.file.path);
  } else {
    dropFile();
    const text = String((req.body && req.body.answer_text) || '').trim();
    if (!text) return res.status(400).json({ error: '请填写答案' });
    if (text.length > 500) return res.status(400).json({ error: '答案过长（最多 500 字符）' });
    answerText = text;
  }

  const now = Date.now();
  const info = db.prepare(`
    INSERT INTO submissions (contest_id, problem_id, user_id, answer_text, answer_image, verdict, submit_time)
    VALUES (?, ?, ?, ?, ?, 'pending', ?)
  `).run(contest.id, problem.id, req.user.id, answerText, answerImage, now);
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(info.lastInsertRowid);

  const io = req.app.get('io');
  io.to(`contest:${contest.id}`).emit('submitted', { id: sub.id, user_id: sub.user_id, problem_id: sub.problem_id });
  io.to('admin').emit('submission-new', { ...sub, username: req.user.username || '' });
  broadcastScoreboard(contest.id, io);

  // 异步 AI 判题
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      io.to(`contest:${contest.id}`).emit('judged', {
        id: updated.id, user_id: updated.user_id, problem_id: updated.problem_id, verdict: updated.verdict
      });
      io.to('admin').emit('submission-updated', { ...updated, username: req.user.username || '' });
      broadcastScoreboard(contest.id, io);
    })
    .catch(err => console.error('[judge] 判题失败：', err && err.message));

  res.json({ id: sub.id, status: 'pending' });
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

// 提交图片（仅本人或管理员可见）
router.get('/files/submissions/:file', requireAnyUser, (req, res) => {
  const sub = db.prepare('SELECT * FROM submissions WHERE answer_image = ?').get(req.params.file);
  if (!sub) return res.status(404).send('not found');
  if (req.auth.role === 'user' && sub.user_id !== req.user.id) return res.status(403).send('forbidden');
  res.sendFile(path.join(config.submissionDir, req.params.file));
});

module.exports = router;

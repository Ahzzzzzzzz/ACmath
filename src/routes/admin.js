'use strict';
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { requireAdmin } = require('../auth');
const { computeScoreboard, contestStatus } = require('../scoreboard');
const { judgeSubmission } = require('../judge');
const { buildUserReport } = require('../pdf');

const router = express.Router();
router.use(requireAdmin);

// 题面图片存储
const statementUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.statementDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`)
  }),
  limits: { fileSize: 20 * 1024 * 1024 }
});

// 随机密码字符集：数字 + 大小写字母（去掉易混淆的 0O1lI）
const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function randomPassword(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALNUM[bytes[i] % ALNUM.length];
  return out;
}

function broadcastScoreboard(contestId, io) {
  io.to(`contest:${contestId}`).emit('scoreboard', computeScoreboard(contestId));
}

/* ============ 比赛管理 ============ */

router.get('/contests', (req, res) => {
  const now = Date.now();
  res.json(db.prepare('SELECT * FROM contests ORDER BY id DESC').all().map(c => ({ ...c, status: contestStatus(c, now) })));
});

router.post('/contests', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const s = parseInt(req.body && req.body.start_time, 10);
  const e = parseInt(req.body && req.body.end_time, 10);
  if (!name || !s || !e) return res.status(400).json({ error: '请填写比赛名称与起止时间' });
  if (e <= s) return res.status(400).json({ error: '结束时间必须晚于开始时间' });
  const info = db.prepare('INSERT INTO contests (name, start_time, end_time) VALUES (?, ?, ?)').run(name, s, e);
  res.json({ id: Number(info.lastInsertRowid) });
});

router.put('/contests/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  const name = String((req.body && req.body.name) || c.name).trim();
  const s = req.body && req.body.start_time != null ? parseInt(req.body.start_time, 10) : c.start_time;
  const e = req.body && req.body.end_time != null ? parseInt(req.body.end_time, 10) : c.end_time;
  if (!name) return res.status(400).json({ error: '名称不能为空' });
  if (e <= s) return res.status(400).json({ error: '结束时间必须晚于开始时间' });
  db.prepare('UPDATE contests SET name = ?, start_time = ?, end_time = ? WHERE id = ?').run(name, s, e, c.id);
  broadcastScoreboard(c.id, req.app.get('io'));
  res.json({ ok: true });
});

router.delete('/contests/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  const imgs = db.prepare('SELECT statement_image FROM problems WHERE contest_id = ?').all(c.id)
    .map(p => p.statement_image).filter(Boolean);
  const subImgs = db.prepare('SELECT answer_image FROM submissions WHERE contest_id = ?').all(c.id)
    .map(s => s.answer_image).filter(Boolean);
  db.prepare('DELETE FROM contests WHERE id = ?').run(c.id);
  for (const f of imgs) fs.rm(path.join(config.statementDir, f), { force: true }, () => {});
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  res.json({ ok: true });
});

/* ============ 题目管理 ============ */

router.get('/problems', (req, res) => {
  const cid = parseInt(req.query.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  res.json(db.prepare('SELECT * FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(cid));
});

router.post('/problems', statementUpload.single('statement_image'), (req, res) => {
  const cid = parseInt(req.body && req.body.contest_id, 10);
  const type = req.body && req.body.type;
  if (!cid || !['choice', 'blank', 'proof'].includes(type)) return res.status(400).json({ error: '参数错误' });
  const contest = db.prepare('SELECT id FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const used = new Set(db.prepare('SELECT letter FROM problems WHERE contest_id = ?').all(cid).map(r => r.letter));
  let letter = 'A';
  while (used.has(letter)) letter = String.fromCharCode(letter.charCodeAt(0) + 1);
  if (letter.charCodeAt(0) > 90) return res.status(400).json({ error: '题目数量超过 26 道' });
  const info = db.prepare(`
    INSERT INTO problems (contest_id, letter, title, type, statement_image, answer_text, rubric, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cid, letter,
    String((req.body && req.body.title) || '').trim(),
    type,
    req.file ? path.basename(req.file.path) : null,
    String((req.body && req.body.answer_text) || '').trim() || null,
    String((req.body && req.body.rubric) || '').trim() || null,
    parseInt(req.body && req.body.sort_order, 10) || 0
  );
  res.json({ id: Number(info.lastInsertRowid), letter });
});

router.put('/problems/:id', statementUpload.single('statement_image'), (req, res) => {
  const p = db.prepare('SELECT * FROM problems WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!p) return res.status(404).json({ error: '题目不存在' });
  const type = req.body && req.body.type ? req.body.type : p.type;
  if (!['choice', 'blank', 'proof'].includes(type)) return res.status(400).json({ error: '题目类型错误' });
  const fields = {
    title: req.body && req.body.title != null ? String(req.body.title).trim() : p.title,
    type,
    answer_text: req.body && req.body.answer_text != null ? String(req.body.answer_text).trim() || null : p.answer_text,
    rubric: req.body && req.body.rubric != null ? String(req.body.rubric).trim() || null : p.rubric
  };
  db.prepare('UPDATE problems SET title = ?, type = ?, answer_text = ?, rubric = ? WHERE id = ?')
    .run(fields.title, fields.type, fields.answer_text, fields.rubric, p.id);
  if (req.file) {
    db.prepare('UPDATE problems SET statement_image = ? WHERE id = ?').run(path.basename(req.file.path), p.id);
    if (p.statement_image) fs.rm(path.join(config.statementDir, p.statement_image), { force: true }, () => {});
  }
  res.json({ ok: true });
});

router.delete('/problems/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM problems WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!p) return res.status(404).json({ error: '题目不存在' });
  db.prepare('DELETE FROM problems WHERE id = ?').run(p.id);
  if (p.statement_image) fs.rm(path.join(config.statementDir, p.statement_image), { force: true }, () => {});
  res.json({ ok: true });
});

/* ============ 选手管理 ============ */

router.get('/users', (req, res) => {
  const cid = parseInt(req.query.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  const rows = db.prepare(`
    SELECT u.*, (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id) AS sub_count
    FROM users u WHERE u.contest_id = ? ORDER BY u.id
  `).all(cid);
  res.json(rows);
});

// 随机生成选手密码（6~15 位字母数字）
router.post('/users/generate', (req, res) => {
  const cid = parseInt(req.body && req.body.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  if (!db.prepare('SELECT id FROM contests WHERE id = ?').get(cid)) return res.status(404).json({ error: '比赛不存在' });
  const count = Math.min(Math.max(parseInt(req.body && req.body.count, 10) || 10, 1), 100);
  const len = Math.min(Math.max(parseInt(req.body && req.body.length, 10) || 8, 6), 15);
  const created = [];
  for (let i = 0; i < count; i++) {
    let ok = false;
    for (let t = 0; t < 10 && !ok; t++) {
      const pwd = randomPassword(len);
      try {
        db.prepare('INSERT INTO users (contest_id, password) VALUES (?, ?)').run(cid, pwd);
        created.push(pwd);
        ok = true;
      } catch { /* 密码在该比赛中重复，重新生成 */ }
    }
  }
  res.json({ created });
});

router.delete('/users/:id', (req, res) => {
  db.prepare('DELETE FROM users WHERE id = ?').run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// 异常处理：清除用户名（选手重新登录后可再次设置）
router.post('/users/:id/clear-username', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!u) return res.status(404).json({ error: '选手不存在' });
  db.prepare('UPDATE users SET username = NULL WHERE id = ?').run(u.id);
  broadcastScoreboard(u.contest_id, req.app.get('io'));
  res.json({ ok: true });
});

/* ============ 判题中心 ============ */

router.get('/submissions', (req, res) => {
  const { contest_id, verdict, problem_id, user_id } = req.query;
  let sql = `
    SELECT s.*, u.username, p.letter, p.title, p.type
    FROM submissions s JOIN users u ON u.id = s.user_id JOIN problems p ON p.id = s.problem_id
    WHERE 1 = 1
  `;
  const args = [];
  if (contest_id) { sql += ' AND s.contest_id = ?'; args.push(parseInt(contest_id, 10)); }
  if (verdict) { sql += ' AND s.verdict = ?'; args.push(String(verdict)); }
  if (problem_id) { sql += ' AND s.problem_id = ?'; args.push(parseInt(problem_id, 10)); }
  if (user_id) { sql += ' AND s.user_id = ?'; args.push(parseInt(user_id, 10)); }
  sql += ' ORDER BY s.submit_time DESC, s.id DESC LIMIT 500';
  res.json(db.prepare(sql).all(...args));
});

// 手动判定（覆盖 AI 结果）
router.post('/submissions/:id/judge', (req, res) => {
  const verdict = req.body && req.body.verdict;
  if (verdict !== 'AC' && verdict !== 'WA') return res.status(400).json({ error: 'verdict 必须为 AC 或 WA' });
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!sub) return res.status(404).json({ error: '提交不存在' });
  const reason = String((req.body && req.body.reason) || '管理员手动判定').slice(0, 2000);
  db.prepare(`UPDATE submissions SET verdict = ?, judge_reason = ?, judged_by = 'admin', judged_time = ? WHERE id = ?`)
    .run(verdict, reason, Date.now(), sub.id);
  const io = req.app.get('io');
  io.to(`contest:${sub.contest_id}`).emit('judged', { id: sub.id, user_id: sub.user_id, problem_id: sub.problem_id, verdict });
  io.to('admin').emit('submission-updated', db.prepare('SELECT * FROM submissions WHERE id = ?').get(sub.id));
  broadcastScoreboard(sub.contest_id, io);
  res.json({ ok: true });
});

// 重新 AI 判题
router.post('/submissions/:id/rejudge', (req, res) => {
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!sub) return res.status(404).json({ error: '提交不存在' });
  db.prepare(`UPDATE submissions SET verdict = 'pending', judge_reason = NULL, judged_time = NULL, judged_by = 'ai' WHERE id = ?`).run(sub.id);
  const io = req.app.get('io');
  io.to('admin').emit('submission-updated', db.prepare('SELECT * FROM submissions WHERE id = ?').get(sub.id));
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      io.to(`contest:${sub.contest_id}`).emit('judged', { id: updated.id, user_id: updated.user_id, problem_id: updated.problem_id, verdict: updated.verdict });
      io.to('admin').emit('submission-updated', updated);
      broadcastScoreboard(sub.contest_id, io);
    })
    .catch(err => console.error('[judge] 重判失败：', err && err.message));
  res.json({ ok: true });
});

// 异常处理：重判所有 error 或超过 10 分钟仍未出结果的提交
router.post('/submissions/rejudge-error', (req, res) => {
  const cid = parseInt(req.body && req.body.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  const rows = db.prepare(`
    SELECT id FROM submissions
    WHERE contest_id = ? AND (verdict = 'error' OR (verdict = 'pending' AND submit_time < ?))
  `).all(cid, Date.now() - 10 * 60 * 1000);
  const io = req.app.get('io');
  for (const r of rows) {
    db.prepare(`UPDATE submissions SET verdict = 'pending', judge_reason = NULL, judged_time = NULL, judged_by = 'ai' WHERE id = ?`).run(r.id);
    io.to('admin').emit('submission-updated', db.prepare('SELECT * FROM submissions WHERE id = ?').get(r.id));
    judgeSubmission(r.id)
      .then(updated => {
        if (!updated) return;
        io.to(`contest:${updated.contest_id}`).emit('judged', { id: updated.id, user_id: updated.user_id, problem_id: updated.problem_id, verdict: updated.verdict });
        io.to('admin').emit('submission-updated', updated);
        broadcastScoreboard(updated.contest_id, io);
      })
      .catch(() => {});
  }
  res.json({ count: rows.length });
});

// 删除提交（异常处理）
router.delete('/submissions/:id', (req, res) => {
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!sub) return res.status(404).json({ error: '提交不存在' });
  db.prepare('DELETE FROM submissions WHERE id = ?').run(sub.id);
  if (sub.answer_image) fs.rm(path.join(config.submissionDir, sub.answer_image), { force: true }, () => {});
  const io = req.app.get('io');
  io.to('admin').emit('submission-deleted', sub.id);
  broadcastScoreboard(sub.contest_id, io);
  res.json({ ok: true });
});

/* ============ 赛后报告导出 ============ */

router.get('/export/:userId/report.pdf', async (req, res) => {
  const uid = parseInt(req.params.userId, 10);
  try {
    const file = path.join(config.dataDir, `report-${uid}-${Date.now()}.pdf`);
    await buildUserReport(uid, file);
    const user = db.prepare('SELECT username FROM users WHERE id = ?').get(uid);
    res.download(file, `提交报告-${user && user.username ? user.username : uid}.pdf`, () => {
      fs.rm(file, { force: true }, () => {});
    });
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

module.exports = router;

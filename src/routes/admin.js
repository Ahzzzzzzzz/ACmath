'use strict';
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const { requireAdmin, requirePrimaryAdmin, checkAdminPassword } = require('../auth');
const { computeScoreboard, broadcastScoreboard, contestStatus } = require('../scoreboard');
const { judgeSubmission } = require('../judge');
const { buildUserReport, buildUserReportBuffer } = require('../pdf');
const { createZip } = require('../zip');
const { SAFE_FILENAME_RE, parseAnswerImages, normalizeSubmission, collectSubmissionImages } = require('../images');

const router = express.Router();
router.use(requireAdmin);

// 题面图片与标准答案图片存储
const problemUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, file.fieldname === 'answer_image' ? config.answerDir : config.statementDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.jpg`)
  }),
  limits: { fileSize: 20 * 1024 * 1024 }
});
const problemFilesMiddleware = problemUpload.fields([
  { name: 'statement_image', maxCount: 1 },
  { name: 'answer_image', maxCount: 1 }
]);

// 随机密码字符集：数字 + 大小写字母（去掉易混淆的 0O1lI）
const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function randomPassword(len) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALNUM[bytes[i] % ALNUM.length];
  return out;
}

// 自动读取本机 cpolar 隧道状态与公网访问地址（默认检测 http://127.0.0.1:4040）
async function detectCpolarTunnels() {
  const base = (process.env.CPOLAR_INSPECT_URL || 'http://127.0.0.1:4040').replace(/\/$/, '');
  const tunnels = [];
  const addTunnel = (publicUrl, localAddr) => {
    if (!publicUrl || typeof publicUrl !== 'string') return;
    if (!/^https?:\/\//i.test(publicUrl)) return;
    if (tunnels.some(t => t.publicUrl === publicUrl)) return;
    tunnels.push({ publicUrl, localAddr: String(localAddr || '') });
  };

  let reachable = false;
  // 1. 优先尝试 JSON 接口 /api/tunnels（兼容返回 JSON 的 cpolar/ngrok 版本）
  try {
    const r = await fetch(`${base}/api/tunnels`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      reachable = true;
      const text = await r.text();
      if (text.trim()) {
        const json = JSON.parse(text);
        for (const t of (json.tunnels || [])) {
          addTunnel(t.public_url || t.PublicUrl, (t.config && t.config.addr) || t.LocalAddr);
        }
      }
    }
  } catch { /* 忽略，继续尝试页面解析 */ }

  // 2. 解析 cpolar Web 状态页（http://127.0.0.1:4040/）中的 window.data.UiState.Tunnels
  if (!tunnels.length) {
    try {
      const r = await fetch(`${base}/`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) {
        reachable = true;
        const html = await r.text();
        const m = html.match(/window\.data\s*=\s*JSON\.parse\(/);
        if (m) {
          const start = m.index + m[0].length;
          if (html[start] === '"') {
            let end = start + 1;
            while (end < html.length) {
              if (html[end] === '\\') { end += 2; continue; }
              if (html[end] === '"') break;
              end++;
            }
            if (end < html.length) {
              const data = JSON.parse(JSON.parse(html.slice(start, end + 1)));
              const list = (data && data.UiState && data.UiState.Tunnels) || [];
              for (const t of list) addTunnel(t.PublicUrl || t.public_url, t.LocalAddr || t.local_addr);
            }
          }
        }
        // 兜底：若页面格式变化，直接提取 cpolar 公网地址
        if (!tunnels.length) {
          const matches = html.match(/https?:\/\/[a-zA-Z0-9.-]+\.cpolar\.[a-z]+/gi) || [];
          for (const u of matches) addTunnel(u, '');
        }
      }
    } catch { /* cpolar 未启动或不可达 */ }
  }

  const portRe = new RegExp(`:${config.port}(?:\\b|/)`);
  const matched = tunnels.filter(t => portRe.test(t.localAddr));
  const active = matched.length ? matched : tunnels;
  const httpsUrl = (active.find(t => t.publicUrl.startsWith('https://')) || {}).publicUrl || null;
  const httpUrl = (active.find(t => t.publicUrl.startsWith('http://')) || {}).publicUrl || null;

  const lanUrls = [];
  const seen = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && !seen.has(ni.address)) {
        seen.add(ni.address);
        lanUrls.push(`http://${ni.address}:${config.port}`);
      }
    }
  }

  return {
    running: reachable && active.length > 0,
    reachable,
    inspectUrl: base,
    publicUrl: httpsUrl || httpUrl,
    httpsUrl,
    httpUrl,
    urls: active.map(t => t.publicUrl),
    localUrl: `http://localhost:${config.port}`,
    lanUrls
  };
}

/* ============ 当前管理员身份 ============ */

router.get('/me', (req, res) => {
  res.json({
    admin_type: req.auth.admin_type,
    is_primary: req.auth.admin_type === 'primary',
    sub_admin_id: req.auth.sub_admin_id || null,
    label: req.auth.label || ''
  });
});

/* ============ 次管理员管理（仅主管理员可用） ============ */

router.get('/sub-admins', requirePrimaryAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, password, label, created_at, last_login_at FROM sub_admins ORDER BY id DESC').all();
  res.json(rows);
});

router.post('/sub-admins/generate', requirePrimaryAdmin, (req, res) => {
  const count = Math.min(Math.max(parseInt(req.body && req.body.count, 10) || 1, 1), 20);
  const len = Math.min(Math.max(parseInt(req.body && req.body.length, 10) || 10, 6), 20);
  const rawLabel = String((req.body && req.body.label) || '').trim().slice(0, 30);
  const created = [];
  for (let i = 0; i < count; i++) {
    const label = rawLabel ? (count > 1 ? `${rawLabel} #${i + 1}` : rawLabel) : '';
    let ok = false;
    for (let t = 0; t < 15 && !ok; t++) {
      const pwd = randomPassword(len);
      if (checkAdminPassword(pwd)) continue; // 绝不与主管理员密码相同
      try {
        const now = Date.now();
        const info = db.prepare('INSERT INTO sub_admins (password, label, created_at) VALUES (?, ?, ?)').run(pwd, label, now);
        created.push({ id: Number(info.lastInsertRowid), password: pwd, label, created_at: now, last_login_at: null });
        ok = true;
      } catch { /* 碰撞重试 */ }
    }
  }
  res.json({ created });
});

router.delete('/sub-admins/:id', requirePrimaryAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: '参数错误' });
  const row = db.prepare('SELECT id FROM sub_admins WHERE id = ?').get(id);
  if (!row) return res.status(404).json({ error: '次管理员密码不存在' });
  db.prepare('DELETE FROM sub_admins WHERE id = ?').run(row.id);
  // 立即通知并断开该次管理员的所有实时连接
  const io = req.app.get('io');
  if (io) {
    try {
      const sockets = await io.fetchSockets();
      for (const s of sockets) {
        const a = s.data && s.data.auth;
        if (a && a.role === 'admin' && a.admin_type === 'sub' && a.sub_admin_id === row.id) {
          s.leave('admin');
          s.emit('admin-revoked', { reason: '次管理员密码已被主管理员删除，已退出登录' });
          setTimeout(() => { try { s.disconnect(true); } catch { /* 忽略 */ } }, 150);
        }
      }
    } catch { /* 忽略连接层错误 */ }
  }
  res.json({ ok: true });
});

/* ============ 公网地址与实时榜单 ============ */

router.get('/tunnel', async (req, res) => {
  try {
    res.json(await detectCpolarTunnels());
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

router.get('/scoreboard', (req, res) => {
  const cid = parseInt(req.query.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  const sb = computeScoreboard(cid);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });
  res.json(sb);
});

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
  if (!req.auth || req.auth.admin_type !== 'primary') {
    return res.status(403).json({ error: '仅主管理员可删除比赛' });
  }
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  const probRows = db.prepare('SELECT statement_image, answer_image FROM problems WHERE contest_id = ?').all(c.id);
  const imgs = probRows.map(p => p.statement_image).filter(Boolean);
  const ansImgs = probRows.map(p => p.answer_image).filter(Boolean);
  const subImgs = collectSubmissionImages(
    db.prepare('SELECT answer_image, answer_images FROM submissions WHERE contest_id = ?').all(c.id)
  );
  db.prepare('DELETE FROM contests WHERE id = ?').run(c.id);
  for (const f of imgs) fs.rm(path.join(config.statementDir, f), { force: true }, () => {});
  for (const f of ansImgs) fs.rm(path.join(config.answerDir, f), { force: true }, () => {});
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  res.json({ ok: true });
});

/* ============ 题目管理 ============ */

router.get('/problems', (req, res) => {
  const cid = parseInt(req.query.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  res.json(db.prepare('SELECT * FROM problems WHERE contest_id = ? ORDER BY sort_order, id').all(cid));
});

// 标准答案图片（仅有效管理员可见，防止向选手泄露标准答案）
router.get('/files/answers/:file', (req, res) => {
  const filename = req.params.file;
  if (!SAFE_FILENAME_RE.test(filename)) return res.status(404).send('not found');
  const p = db.prepare('SELECT id FROM problems WHERE answer_image = ?').get(filename);
  if (!p) return res.status(404).send('not found');
  res.sendFile(path.join(config.answerDir, filename));
});

router.post('/problems', problemFilesMiddleware, (req, res) => {
  const stmtFile = req.files && req.files.statement_image && req.files.statement_image[0];
  const ansFile = req.files && req.files.answer_image && req.files.answer_image[0];
  const dropFiles = () => {
    if (stmtFile && stmtFile.path) fs.rm(stmtFile.path, { force: true }, () => {});
    if (ansFile && ansFile.path) fs.rm(ansFile.path, { force: true }, () => {});
  };
  const cid = parseInt(req.body && req.body.contest_id, 10);
  const type = req.body && req.body.type;
  if (!cid || !['choice', 'blank', 'proof'].includes(type)) { dropFiles(); return res.status(400).json({ error: '参数错误' }); }
  const contest = db.prepare('SELECT id FROM contests WHERE id = ?').get(cid);
  if (!contest) { dropFiles(); return res.status(404).json({ error: '比赛不存在' }); }
  const used = new Set(db.prepare('SELECT letter FROM problems WHERE contest_id = ?').all(cid).map(r => r.letter));
  let letter = 'A';
  while (used.has(letter)) letter = String.fromCharCode(letter.charCodeAt(0) + 1);
  if (letter.charCodeAt(0) > 90) { dropFiles(); return res.status(400).json({ error: '题目数量超过 26 道' }); }

  let answerImage = null;
  if (type === 'blank' || type === 'proof') {
    if (ansFile) answerImage = path.basename(ansFile.path);
  } else if (ansFile && ansFile.path) {
    fs.rm(ansFile.path, { force: true }, () => {});
  }

  const info = db.prepare(`
    INSERT INTO problems (contest_id, letter, title, type, statement_image, answer_text, answer_image, rubric, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cid, letter,
    String((req.body && req.body.title) || '').trim(),
    type,
    stmtFile ? path.basename(stmtFile.path) : null,
    String((req.body && req.body.answer_text) || '').trim() || null,
    answerImage,
    String((req.body && req.body.rubric) || '').trim() || null,
    parseInt(req.body && req.body.sort_order, 10) || 0
  );
  broadcastScoreboard(cid, req.app.get('io'));
  res.json({ id: Number(info.lastInsertRowid), letter, answer_image: answerImage });
});

router.put('/problems/:id', problemFilesMiddleware, (req, res) => {
  const stmtFile = req.files && req.files.statement_image && req.files.statement_image[0];
  const ansFile = req.files && req.files.answer_image && req.files.answer_image[0];
  const dropFiles = () => {
    if (stmtFile && stmtFile.path) fs.rm(stmtFile.path, { force: true }, () => {});
    if (ansFile && ansFile.path) fs.rm(ansFile.path, { force: true }, () => {});
  };
  const p = db.prepare('SELECT * FROM problems WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!p) { dropFiles(); return res.status(404).json({ error: '题目不存在' }); }
  const type = req.body && req.body.type ? req.body.type : p.type;
  if (!['choice', 'blank', 'proof'].includes(type)) { dropFiles(); return res.status(400).json({ error: '题目类型错误' }); }
  const fields = {
    title: req.body && req.body.title != null ? String(req.body.title).trim() : p.title,
    type,
    answer_text: req.body && req.body.answer_text != null ? String(req.body.answer_text).trim() || null : p.answer_text,
    rubric: req.body && req.body.rubric != null ? String(req.body.rubric).trim() || null : p.rubric
  };
  db.prepare('UPDATE problems SET title = ?, type = ?, answer_text = ?, rubric = ? WHERE id = ?')
    .run(fields.title, fields.type, fields.answer_text, fields.rubric, p.id);
  if (stmtFile) {
    db.prepare('UPDATE problems SET statement_image = ? WHERE id = ?').run(path.basename(stmtFile.path), p.id);
    if (p.statement_image) fs.rm(path.join(config.statementDir, p.statement_image), { force: true }, () => {});
  }
  const clearAnsImg = req.body && (req.body.clear_answer_image === '1' || req.body.clear_answer_image === true || req.body.clear_answer_image === 'true');
  if (type === 'choice') {
    if (ansFile && ansFile.path) fs.rm(ansFile.path, { force: true }, () => {});
    if (p.answer_image) {
      db.prepare('UPDATE problems SET answer_image = NULL WHERE id = ?').run(p.id);
      fs.rm(path.join(config.answerDir, p.answer_image), { force: true }, () => {});
    }
  } else if (ansFile) {
    db.prepare('UPDATE problems SET answer_image = ? WHERE id = ?').run(path.basename(ansFile.path), p.id);
    if (p.answer_image) fs.rm(path.join(config.answerDir, p.answer_image), { force: true }, () => {});
  } else if (clearAnsImg && p.answer_image) {
    db.prepare('UPDATE problems SET answer_image = NULL WHERE id = ?').run(p.id);
    fs.rm(path.join(config.answerDir, p.answer_image), { force: true }, () => {});
  }
  broadcastScoreboard(p.contest_id, req.app.get('io'));
  res.json({ ok: true });
});

router.delete('/problems/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM problems WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!p) return res.status(404).json({ error: '题目不存在' });
  const subImgs = collectSubmissionImages(
    db.prepare('SELECT answer_image, answer_images FROM submissions WHERE problem_id = ?').all(p.id)
  );
  db.prepare('DELETE FROM problems WHERE id = ?').run(p.id);
  if (p.statement_image) fs.rm(path.join(config.statementDir, p.statement_image), { force: true }, () => {});
  if (p.answer_image) fs.rm(path.join(config.answerDir, p.answer_image), { force: true }, () => {});
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  broadcastScoreboard(p.contest_id, req.app.get('io'));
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
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!u) return res.status(404).json({ error: '选手不存在' });
  const subImgs = collectSubmissionImages(
    db.prepare('SELECT answer_image, answer_images FROM submissions WHERE user_id = ?').all(u.id)
  );
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  broadcastScoreboard(u.contest_id, req.app.get('io'));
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
  res.json(db.prepare(sql).all(...args).map(normalizeSubmission));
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
  io.to('admin').emit('submission-updated', normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(sub.id)));
  broadcastScoreboard(sub.contest_id, io);
  res.json({ ok: true });
});

// 重新 AI 判题
router.post('/submissions/:id/rejudge', (req, res) => {
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!sub) return res.status(404).json({ error: '提交不存在' });
  db.prepare(`UPDATE submissions SET verdict = 'pending', judge_reason = NULL, judged_time = NULL, judged_by = 'ai' WHERE id = ?`).run(sub.id);
  const io = req.app.get('io');
  io.to('admin').emit('submission-updated', normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(sub.id)));
  broadcastScoreboard(sub.contest_id, io);
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      const norm = normalizeSubmission(updated);
      io.to(`contest:${sub.contest_id}`).emit('judged', { id: norm.id, user_id: norm.user_id, problem_id: norm.problem_id, verdict: norm.verdict });
      io.to('admin').emit('submission-updated', norm);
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
    io.to('admin').emit('submission-updated', normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(r.id)));
    judgeSubmission(r.id)
      .then(updated => {
        if (!updated) return;
        const norm = normalizeSubmission(updated);
        io.to(`contest:${norm.contest_id}`).emit('judged', { id: norm.id, user_id: norm.user_id, problem_id: norm.problem_id, verdict: norm.verdict });
        io.to('admin').emit('submission-updated', norm);
        broadcastScoreboard(norm.contest_id, io);
      })
      .catch(() => {});
  }
  if (rows.length) broadcastScoreboard(cid, io);
  res.json({ count: rows.length });
});

// 删除提交（异常处理）
router.delete('/submissions/:id', (req, res) => {
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!sub) return res.status(404).json({ error: '提交不存在' });
  db.prepare('DELETE FROM submissions WHERE id = ?').run(sub.id);
  for (const f of parseAnswerImages(sub)) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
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

// 一键批量导出整场比赛所有参赛选手 PDF 报告（打包为 ZIP）
router.get('/export/contest/:contestId/reports.zip', async (req, res) => {
  const cid = parseInt(req.params.contestId, 10);
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!contest) return res.status(404).json({ error: '比赛不存在' });
  const users = db.prepare(`
    SELECT id, username FROM users
    WHERE contest_id = ? AND (username IS NOT NULL OR EXISTS (SELECT 1 FROM submissions s WHERE s.user_id = users.id))
    ORDER BY id
  `).all(cid);
  if (!users.length) return res.status(400).json({ error: '该比赛暂无可导出的选手记录' });
  try {
    const usedNames = new Set();
    const entries = [];
    for (const u of users) {
      const pdfBuf = await buildUserReportBuffer(u.id);
      let base = String(u.username || `选手${u.id}`).replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || `选手${u.id}`;
      let name = `提交报告-${base}.pdf`;
      if (usedNames.has(name.toLowerCase())) name = `提交报告-${base}-${u.id}.pdf`;
      usedNames.add(name.toLowerCase());
      entries.push({ name, data: pdfBuf });
    }
    const zipBuf = createZip(entries);
    const safeContest = String(contest.name || `比赛${cid}`).replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || `比赛${cid}`;
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${safeContest}-全部提交报告.zip`)}`);
    res.send(zipBuf);
  } catch (err) {
    res.status(500).json({ error: String((err && err.message) || err) });
  }
});

module.exports = router;

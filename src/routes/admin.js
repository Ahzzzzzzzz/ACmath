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
const { INITIAL_DISPLAY_RATING, INITIAL_INTERNAL_RATING, calculateContestRatings } = require('../rating');
const { judgeSubmission } = require('../judge');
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

// 比赛题解 PDF 上传存储（上限 50MB）
const editorialUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, config.editorialDir),
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.pdf`)
  }),
  limits: { fileSize: 50 * 1024 * 1024 }
});
const editorialFileMiddleware = editorialUpload.fields([
  { name: 'editorial', maxCount: 1 },
  { name: 'pdf', maxCount: 1 },
  { name: 'file', maxCount: 1 }
]);

function isValidPdfFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(5);
    const bytes = fs.readSync(fd, buf, 0, 5, 0);
    fs.closeSync(fd);
    return bytes === 5 && buf.toString('ascii') === '%PDF-';
  } catch {
    return false;
  }
}

function decodeOriginalFilename(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'editorial.pdf';
  // Multer 在部分环境下按 latin1 解码 multipart 中文文件名，若还原为有效 UTF-8 且包含非 ASCII 字符则采用
  try {
    const decoded = Buffer.from(s, 'latin1').toString('utf8');
    if (decoded && !decoded.includes('\ufffd') && /[^\x00-\x7f]/.test(decoded)) {
      return decoded.replace(/[\r\n\\/:*?"<>|]+/g, '_').slice(0, 120);
    }
  } catch { /* 回退原名 */ }
  return s.replace(/[\r\n\\/:*?"<>|]+/g, '_').slice(0, 120);
}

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

function parseMaxParticipants(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { value: null };
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return { error: '人数限制须为 1 ~ 100000 的整数（留空或填 0 表示不限）' };
  const n = parseInt(s, 10);
  if (n === 0) return { value: null };
  if (n < 1 || n > 100000) return { error: '人数限制须在 1 ~ 100000 之间（留空或填 0 表示不限）' };
  return { value: n };
}

router.get('/contests', (req, res) => {
  const now = Date.now();
  const rows = db.prepare(`
    SELECT c.*,
           (SELECT COUNT(*) FROM users u WHERE u.contest_id = c.id AND u.username IS NOT NULL) AS participant_count,
           (SELECT COUNT(*) FROM submissions s WHERE s.contest_id = c.id AND s.verdict IN ('pending', 'error')) AS pending_count
    FROM contests c ORDER BY c.id DESC
  `).all();
  res.json(rows.map(c => ({
    ...c,
    max_participants: c.max_participants ?? null,
    is_rated: Boolean(c.is_rated),
    rating_applied: Boolean(c.rating_applied),
    rating_applied_at: c.rating_applied_at || null,
    author: c.author || '',
    has_editorial: Boolean(c.editorial_pdf),
    editorial_pdf: c.editorial_pdf || null,
    editorial_name: c.editorial_name || null,
    status: contestStatus(c, now)
  })));
});

router.post('/contests', (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const s = parseInt(req.body && req.body.start_time, 10);
  const e = parseInt(req.body && req.body.end_time, 10);
  if (!name || !s || !e) return res.status(400).json({ error: '请填写比赛名称与起止时间' });
  if (e <= s) return res.status(400).json({ error: '结束时间必须晚于开始时间' });
  const parsedMax = parseMaxParticipants(req.body && req.body.max_participants);
  if (parsedMax.error) return res.status(400).json({ error: parsedMax.error });
  const isRated = (req.body && (req.body.is_rated === true || req.body.is_rated === 1 || req.body.is_rated === '1')) ? 1 : 0;
  const author = String((req.body && req.body.author) || '').trim().slice(0, 80);
  const info = db.prepare('INSERT INTO contests (name, start_time, end_time, max_participants, is_rated, author) VALUES (?, ?, ?, ?, ?, ?)')
    .run(name, s, e, parsedMax.value, isRated, author);
  res.json({ id: Number(info.lastInsertRowid), max_participants: parsedMax.value, is_rated: Boolean(isRated), author });
});

router.put('/contests/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  const name = String((req.body && req.body.name) || c.name).trim();
  const s = req.body && req.body.start_time != null ? parseInt(req.body.start_time, 10) : c.start_time;
  const e = req.body && req.body.end_time != null ? parseInt(req.body.end_time, 10) : c.end_time;
  if (!name) return res.status(400).json({ error: '名称不能为空' });
  if (e <= s) return res.status(400).json({ error: '结束时间必须晚于开始时间' });
  let maxParticipants = c.max_participants ?? null;
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'max_participants')) {
    const parsedMax = parseMaxParticipants(req.body.max_participants);
    if (parsedMax.error) return res.status(400).json({ error: parsedMax.error });
    maxParticipants = parsedMax.value;
  }
  let isRated = c.is_rated ? 1 : 0;
  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'is_rated')) {
    const nextRated = (req.body.is_rated === true || req.body.is_rated === 1 || req.body.is_rated === '1') ? 1 : 0;
    if (c.rating_applied && nextRated !== isRated) {
      return res.status(400).json({ error: '本场比赛已完成 Rating 结算，请先撤销结算后再修改计分性质' });
    }
    isRated = nextRated;
  }
  const author = (req.body && Object.prototype.hasOwnProperty.call(req.body, 'author'))
    ? String(req.body.author || '').trim().slice(0, 80)
    : (c.author || '');
  db.prepare('UPDATE contests SET name = ?, start_time = ?, end_time = ?, max_participants = ?, is_rated = ?, author = ? WHERE id = ?')
    .run(name, s, e, maxParticipants, isRated, author, c.id);
  if (!isRated) {
    db.prepare('UPDATE users SET is_rated = 0 WHERE contest_id = ?').run(c.id);
  }
  broadcastScoreboard(c.id, req.app.get('io'));
  res.json({ ok: true, max_participants: maxParticipants, is_rated: Boolean(isRated), author });
});

// 赛后一键结算本场 Rated 比赛的 Rating
router.post('/contests/:id/settle-rating', (req, res) => {
  const cid = parseInt(req.params.id, 10);
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  if (!c.is_rated) return res.status(400).json({ error: '本场比赛为 Unrated，无需结算 Rating' });
  if (contestStatus(c) !== 'ended') return res.status(400).json({ error: '仅已结束的比赛才能结算 Rating' });
  if (c.rating_applied) return res.status(409).json({ error: '本场比赛已完成 Rating 结算，请勿重复操作' });

  const force = Boolean(req.body && req.body.force);
  const pendingCount = db.prepare(`SELECT COUNT(*) AS n FROM submissions WHERE contest_id = ? AND verdict IN ('pending', 'error')`).get(cid).n;
  if (pendingCount > 0 && !force) {
    return res.status(400).json({
      error: `本场尚有 ${pendingCount} 条待判或异常提交，建议先在判题中心处理后再结算`,
      pending_count: pendingCount
    });
  }

  const sb = computeScoreboard(cid);
  if (!sb) return res.status(404).json({ error: '比赛不存在' });

  // 收集本场所有拥有个人账户且选择 Rated 报名的选手（按终榜顺序，动态按本场实际 Rated 人数结算）
  const accountRows = [];
  for (const r of sb.rows) {
    if (!r.accountId || !r.isRatedEntry) continue;
    const acct = db.prepare('SELECT id, rating, max_rating, internal_rating, rated_contests FROM accounts WHERE id = ?').get(r.accountId);
    if (!acct) continue;
    accountRows.push({
      accountId: acct.id,
      userId: r.userId,
      username: r.username,
      rating: acct.rating != null ? acct.rating : INITIAL_DISPLAY_RATING,
      internalRating: acct.internal_rating != null ? acct.internal_rating : INITIAL_INTERNAL_RATING,
      ratedContests: acct.rated_contests || 0,
      solved: r.solved,
      penalty: r.penalty
    });
  }
  if (!accountRows.length) {
    return res.status(400).json({ error: '本场比赛暂无选择 Rated 报名的选手，无法结算 Rating' });
  }

  const changes = calculateContestRatings(accountRows);
  const now = Date.now();
  const totalP = changes.length;

  db.exec('BEGIN IMMEDIATE');
  try {
    const fresh = db.prepare('SELECT rating_applied FROM contests WHERE id = ?').get(cid);
    if (!fresh || fresh.rating_applied) {
      db.exec('ROLLBACK');
      return res.status(409).json({ error: '本场比赛已完成 Rating 结算，请勿重复操作' });
    }
    const insRc = db.prepare(`
      INSERT INTO rating_changes (
        contest_id, account_id, user_id, rank, expected_rank, total_participants,
        solved, penalty, performance, old_rating, new_rating, delta,
        old_internal_rating, new_internal_rating, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const updAcct = db.prepare(`
      UPDATE accounts
      SET rating = ?,
          max_rating = CASE WHEN rated_contests = 0 THEN ? ELSE MAX(max_rating, ?) END,
          internal_rating = ?,
          rated_contests = rated_contests + 1
      WHERE id = ?
    `);
    for (const ch of changes) {
      insRc.run(
        cid, ch.accountId, ch.userId, ch.rank, ch.expectedRank, totalP,
        ch.solved, ch.penalty, ch.performance, ch.oldRating, ch.newRating, ch.delta,
        ch.oldInternalRating, ch.newInternalRating, now
      );
      updAcct.run(ch.newRating, ch.newRating, ch.newRating, ch.newInternalRating, ch.accountId);
    }
    db.prepare('UPDATE contests SET rating_applied = 1, rating_applied_at = ? WHERE id = ?').run(now, cid);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
    throw err;
  }

  broadcastScoreboard(cid, req.app.get('io'));
  const maxGain = changes.reduce((m, x) => Math.max(m, x.delta), -Infinity);
  const maxDrop = changes.reduce((m, x) => Math.min(m, x.delta), Infinity);
  res.json({ ok: true, count: changes.length, max_gain: maxGain, max_drop: maxDrop, changes });
});

// 撤销最近一次 Rating 结算（便于管理员赛后补改判后重新结算）
router.delete('/contests/:id/settle-rating', (req, res) => {
  const cid = parseInt(req.params.id, 10);
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  if (!c.rating_applied) return res.status(400).json({ error: '本场比赛尚未结算 Rating' });

  const later = db.prepare(`
    SELECT id, name FROM contests
    WHERE rating_applied = 1 AND id != ? AND rating_applied_at > ?
    ORDER BY rating_applied_at DESC LIMIT 1
  `).get(cid, c.rating_applied_at || 0);
  if (later) {
    return res.status(409).json({ error: `请先按时间倒序撤销更晚结算的比赛「${later.name}」` });
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const rcs = db.prepare('SELECT account_id, old_rating, old_internal_rating FROM rating_changes WHERE contest_id = ?').all(cid);
    db.prepare('DELETE FROM rating_changes WHERE contest_id = ?').run(cid);
    const updRestore = db.prepare('UPDATE accounts SET rating = ?, max_rating = ?, internal_rating = ?, rated_contests = ? WHERE id = ?');
    const qRem = db.prepare('SELECT COUNT(*) AS cnt, MAX(new_rating) AS mx FROM rating_changes WHERE account_id = ?');
    for (const rc of rcs) {
      const rem = qRem.get(rc.account_id);
      const cnt = (rem && rem.cnt) || 0;
      const mx = cnt > 0 && rem.mx != null ? rem.mx : INITIAL_DISPLAY_RATING;
      const oldInternal = rc.old_internal_rating != null ? rc.old_internal_rating : INITIAL_INTERNAL_RATING;
      updRestore.run(rc.old_rating, mx, oldInternal, cnt, rc.account_id);
    }
    db.prepare('UPDATE contests SET rating_applied = 0, rating_applied_at = NULL WHERE id = ?').run(cid);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略 */ }
    throw err;
  }

  broadcastScoreboard(cid, req.app.get('io'));
  res.json({ ok: true });
});

// 上传 / 替换比赛题解 PDF（管理员随时可上传，选手仅在比赛结束后可查看）
router.post('/contests/:id/editorial', editorialFileMiddleware, (req, res) => {
  const cid = parseInt(req.params.id, 10);
  const uploaded =
    (req.files && req.files.editorial && req.files.editorial[0]) ||
    (req.files && req.files.pdf && req.files.pdf[0]) ||
    (req.files && req.files.file && req.files.file[0]) ||
    null;
  const drop = () => { if (uploaded && uploaded.path) fs.rm(uploaded.path, { force: true }, () => {}); };

  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!c) { drop(); return res.status(404).json({ error: '比赛不存在' }); }
  if (!uploaded) return res.status(400).json({ error: '请选择要上传的 PDF 题解文件' });
  if (!isValidPdfFile(uploaded.path)) {
    drop();
    return res.status(400).json({ error: '仅支持上传有效的 PDF 文件' });
  }

  const savedName = path.basename(uploaded.path);
  let origName = decodeOriginalFilename(uploaded.originalname);
  if (!/\.pdf$/i.test(origName)) origName += '.pdf';

  const oldFile = c.editorial_pdf;
  db.prepare('UPDATE contests SET editorial_pdf = ?, editorial_name = ? WHERE id = ?')
    .run(savedName, origName, c.id);
  if (oldFile && oldFile !== savedName) {
    fs.rm(path.join(config.editorialDir, oldFile), { force: true }, () => {});
  }
  res.json({ ok: true, has_editorial: true, editorial_pdf: savedName, editorial_name: origName });
});

// 删除比赛题解 PDF
router.delete('/contests/:id/editorial', (req, res) => {
  const cid = parseInt(req.params.id, 10);
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(cid);
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  const oldFile = c.editorial_pdf;
  db.prepare('UPDATE contests SET editorial_pdf = NULL, editorial_name = NULL WHERE id = ?').run(c.id);
  if (oldFile) fs.rm(path.join(config.editorialDir, oldFile), { force: true }, () => {});
  res.json({ ok: true, has_editorial: false });
});

router.delete('/contests/:id', (req, res) => {
  if (!req.auth || req.auth.admin_type !== 'primary') {
    return res.status(403).json({ error: '仅主管理员可删除比赛' });
  }
  const c = db.prepare('SELECT * FROM contests WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!c) return res.status(404).json({ error: '比赛不存在' });
  if (c.rating_applied) {
    return res.status(400).json({ error: '本场比赛已结算 Rating，请先撤销 Rating 结算后再删除比赛' });
  }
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
  if (c.editorial_pdf) fs.rm(path.join(config.editorialDir, c.editorial_pdf), { force: true }, () => {});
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

  const stmtName = stmtFile ? path.basename(stmtFile.path) : null;
  const info = db.prepare(`
    INSERT INTO problems (contest_id, letter, title, type, statement_image, answer_text, answer_image, rubric, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cid, letter,
    String((req.body && req.body.title) || '').trim(),
    type,
    stmtName,
    String((req.body && req.body.answer_text) || '').trim() || null,
    answerImage,
    String((req.body && req.body.rubric) || '').trim() || null,
    parseInt(req.body && req.body.sort_order, 10) || 0
  );
  broadcastScoreboard(cid, req.app.get('io'));
  res.json({ id: Number(info.lastInsertRowid), letter, statement_image: stmtName, answer_image: answerImage });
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

/* ============ 本场已报名选手管理 ============ */

router.get('/users', (req, res) => {
  const cid = parseInt(req.query.contest_id, 10);
  if (!cid) return res.status(400).json({ error: '请选择比赛' });
  const rows = db.prepare(`
    SELECT u.id, u.contest_id, u.account_id, u.username, u.is_rated, u.created_at,
           c.is_rated AS contest_is_rated,
           a.email AS email, a.disabled AS account_disabled,
           (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id) AS sub_count
    FROM users u
    JOIN contests c ON c.id = u.contest_id
    LEFT JOIN accounts a ON a.id = u.account_id
    WHERE u.contest_id = ?
    ORDER BY u.id DESC
  `).all(cid).map(r => ({
    ...r,
    is_rated: Boolean(r.contest_is_rated && r.is_rated)
  }));
  res.json(rows);
});

router.delete('/users/:id', (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!u) return res.status(404).json({ error: '报名记录不存在' });
  const subImgs = collectSubmissionImages(
    db.prepare('SELECT answer_image, answer_images FROM submissions WHERE user_id = ?').all(u.id)
  );
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  broadcastScoreboard(u.contest_id, req.app.get('io'));
  res.json({ ok: true });
});

/* ============ 全站注册账户管理 ============ */

async function kickAccountSockets(io, accountId, reason) {
  if (!io) return;
  try {
    const sockets = await io.fetchSockets();
    for (const s of sockets) {
      const a = s.data && s.data.auth;
      if (a && a.role === 'account' && a.aid === accountId) {
        if (reason) s.emit('account-kicked', { reason });
        setTimeout(() => { try { s.disconnect(true); } catch { /* 忽略 */ } }, 120);
      }
    }
  } catch { /* 忽略连接层错误 */ }
}

router.get('/accounts', (req, res) => {
  const q = String((req.query && req.query.q) || '').trim().toLowerCase();
  let sql = `
    SELECT a.id, a.email, a.username, a.disabled, a.rating, a.max_rating, a.rated_contests, a.created_at, a.last_login_at,
           (SELECT COUNT(*) FROM users u WHERE u.account_id = a.id) AS contest_count,
           (SELECT COUNT(*) FROM submissions s JOIN users u ON u.id = s.user_id WHERE u.account_id = a.id) AS sub_count
    FROM accounts a
  `;
  const args = [];
  if (q) {
    sql += ' WHERE lower(a.email) LIKE ? OR lower(a.username) LIKE ?';
    args.push(`%${q}%`, `%${q}%`);
  }
  sql += ' ORDER BY a.id DESC LIMIT 500';
  res.json(db.prepare(sql).all(...args));
});

router.put('/accounts/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  if (!acct) return res.status(404).json({ error: '账户不存在' });

  const hasName = req.body && req.body.username !== undefined;
  const hasDisabled = req.body && req.body.disabled !== undefined;
  let nextName = acct.username;
  if (hasName) {
    nextName = String(req.body.username || '').trim();
    if (!nextName) return res.status(400).json({ error: '用户名不能为空' });
    if (nextName.length > 20) return res.status(400).json({ error: '用户名不能超过 20 个字符' });
    if (/[\s\u0000-\u001f]/.test(nextName)) return res.status(400).json({ error: '用户名不能包含空格或控制字符' });
    const dup = db.prepare('SELECT id FROM accounts WHERE lower(username) = lower(?) AND id != ?').get(nextName, acct.id);
    if (dup) return res.status(409).json({ error: '该用户名已被其他账户占用' });
    const dupReg = db.prepare(`
      SELECT u1.contest_id FROM users u1
      JOIN users u2 ON u2.contest_id = u1.contest_id
      WHERE u1.account_id = ? AND u2.id != u1.id AND lower(u2.username) = lower(?)
    `).get(acct.id, nextName);
    if (dupReg) return res.status(409).json({ error: '该用户名在已报名比赛中与历史选手重名' });
  }

  const nextDisabled = hasDisabled ? (req.body.disabled ? 1 : 0) : acct.disabled;
  const kicking = nextDisabled === 1 && acct.disabled !== 1;
  db.prepare(`
    UPDATE accounts
    SET username = ?, disabled = ?, session_ver = session_ver + ?
    WHERE id = ?
  `).run(nextName, nextDisabled, kicking ? 1 : 0, acct.id);

  const io = req.app.get('io');
  if (nextName !== acct.username) {
    const affected = db.prepare('SELECT DISTINCT contest_id FROM users WHERE account_id = ?').all(acct.id);
    db.prepare('UPDATE users SET username = ? WHERE account_id = ?').run(nextName, acct.id);
    for (const row of affected) broadcastScoreboard(row.contest_id, io);
  }
  if (kicking) {
    await kickAccountSockets(io, acct.id, '您的账号已被管理员禁用');
  }
  res.json({ ok: true, username: nextName, disabled: Boolean(nextDisabled) });
});

router.delete('/accounts/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  if (!acct) return res.status(404).json({ error: '账户不存在' });

  const regRows = db.prepare('SELECT id, contest_id FROM users WHERE account_id = ?').all(acct.id);
  const contestIds = [...new Set(regRows.map(r => r.contest_id))];
  const subImgs = collectSubmissionImages(
    db.prepare(`
      SELECT s.answer_image, s.answer_images
      FROM submissions s JOIN users u ON u.id = s.user_id
      WHERE u.account_id = ?
    `).all(acct.id)
  );
  db.prepare('DELETE FROM accounts WHERE id = ?').run(acct.id);
  for (const f of subImgs) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  const io = req.app.get('io');
  await kickAccountSockets(io, acct.id, '您的账号已被管理员删除');
  for (const cid of contestIds) broadcastScoreboard(cid, io);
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

function emitSubmissionJudged(io, sub, verdictOverride) {
  if (!io || !sub) return;
  const owner = db.prepare('SELECT account_id FROM users WHERE id = ?').get(sub.user_id);
  if (!owner || !owner.account_id) return;
  io.to(`account:${owner.account_id}`).emit('judged', {
    id: sub.id,
    contest_id: sub.contest_id,
    user_id: sub.user_id,
    problem_id: sub.problem_id,
    verdict: verdictOverride || sub.verdict
  });
}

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
  emitSubmissionJudged(io, sub, verdict);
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
  emitSubmissionJudged(io, sub, 'pending');
  io.to('admin').emit('submission-updated', normalizeSubmission(db.prepare('SELECT * FROM submissions WHERE id = ?').get(sub.id)));
  broadcastScoreboard(sub.contest_id, io);
  judgeSubmission(sub.id)
    .then(updated => {
      if (!updated) return;
      const norm = normalizeSubmission(updated);
      emitSubmissionJudged(io, norm);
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
    const curSub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(r.id);
    emitSubmissionJudged(io, curSub, 'pending');
    io.to('admin').emit('submission-updated', normalizeSubmission(curSub));
    judgeSubmission(r.id)
      .then(updated => {
        if (!updated) return;
        const norm = normalizeSubmission(updated);
        emitSubmissionJudged(io, norm);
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
  const io = req.app.get('io');
  const owner = db.prepare('SELECT account_id FROM users WHERE id = ?').get(sub.user_id);
  db.prepare('DELETE FROM submissions WHERE id = ?').run(sub.id);
  for (const f of parseAnswerImages(sub)) fs.rm(path.join(config.submissionDir, f), { force: true }, () => {});
  if (owner && owner.account_id) {
    io.to(`account:${owner.account_id}`).emit('judged', {
      id: sub.id, contest_id: sub.contest_id, user_id: sub.user_id, problem_id: sub.problem_id, deleted: true
    });
  }
  io.to('admin').emit('submission-deleted', sub.id);
  broadcastScoreboard(sub.contest_id, io);
  res.json({ ok: true });
});

module.exports = router;

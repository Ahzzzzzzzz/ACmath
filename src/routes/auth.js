'use strict';
const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const {
  sign,
  hashPassword,
  verifyPassword,
  requireAccount,
  optionalAccount,
  checkAdminPassword,
  findSubAdminByPassword,
  loginRateLimit,
  loginFailed,
  loginSucceeded,
  emailSendRateLimit
} = require('../auth');
const { sendVerificationCode } = require('../mailer');
const { contestStatus } = require('../scoreboard');

const router = express.Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function validateUsername(raw) {
  const name = String(raw || '').trim();
  if (!name) return { error: '用户名不能为空' };
  if (name.length > 20) return { error: '用户名不能超过 20 个字符' };
  if (/[\s\u0000-\u001f]/.test(name)) return { error: '用户名不能包含空格或控制字符' };
  return { name };
}

function verifyAndConsumeEmailCode(email, purpose, rawCode) {
  const input = String(rawCode || '').trim();
  if (!/^\d{6}$/.test(input)) return { ok: false, error: '请输入 6 位数字验证码' };
  const now = Date.now();
  const row = db.prepare(`
    SELECT id, code, expires_at FROM email_codes
    WHERE lower(email) = lower(?) AND purpose = ? AND used = 0
    ORDER BY id DESC LIMIT 1
  `).get(email, purpose);
  if (!row || row.expires_at < now) {
    return { ok: false, error: '验证码不存在或已过期，请重新获取' };
  }
  const a = Buffer.from(input);
  const b = Buffer.from(String(row.code || ''));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: '邮箱验证码错误' };
  }
  db.prepare('UPDATE email_codes SET used = 1 WHERE lower(email) = lower(?) AND purpose = ? AND used = 0').run(email, purpose);
  return { ok: true };
}

async function disconnectAccountSockets(io, accountId, reason) {
  if (!io) return;
  try {
    const sockets = await io.fetchSockets();
    for (const s of sockets) {
      const a = s.data && s.data.auth;
      if (a && a.role === 'account' && a.aid === accountId) {
        if (reason) s.emit('account-kicked', { reason });
        setTimeout(() => { try { s.disconnect(true); } catch { /* 忽略 */ } }, 100);
      }
    }
  } catch { /* 忽略连接层错误 */ }
}

// 公开：比赛列表（带已报名人数；已登录账户附带是否已报名及 Rated/Unrated 选择）
router.get('/contests', optionalAccount, (req, res) => {
  const now = Date.now();
  const regMap = new Map();
  if (req.account) {
    const regs = db.prepare('SELECT contest_id, is_rated FROM users WHERE account_id = ?').all(req.account.id);
    for (const r of regs) regMap.set(r.contest_id, Boolean(r.is_rated));
  }
  const list = db.prepare(`
    SELECT c.id, c.name, c.start_time, c.end_time, c.max_participants, c.is_rated, c.rating_applied, c.author, c.editorial_pdf,
           (SELECT COUNT(*) FROM users u WHERE u.contest_id = c.id AND u.username IS NOT NULL) AS participant_count
    FROM contests c ORDER BY c.id DESC
  `).all().map(c => {
    const maxP = c.max_participants ?? null;
    const isRegistered = regMap.has(c.id);
    const contestRated = Boolean(c.is_rated);
    const status = contestStatus(c, now);
    return {
      id: c.id,
      name: c.name,
      start_time: c.start_time,
      end_time: c.end_time,
      participant_count: c.participant_count,
      author: c.author || '',
      max_participants: maxP,
      is_rated: contestRated,
      rating_applied: Boolean(c.rating_applied),
      has_editorial: Boolean(status === 'ended' && c.editorial_pdf),
      is_full: Boolean(maxP != null && maxP > 0 && c.participant_count >= maxP),
      status,
      registered: isRegistered,
      registered_rated: isRegistered ? Boolean(contestRated && regMap.get(c.id)) : null
    };
  });
  res.json(list);
});

// 发送邮箱验证码（注册 / 找回密码）
router.post('/auth/send-code', emailSendRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const purpose = (req.body && req.body.purpose) === 'reset' ? 'reset' : 'register';
  if (!email || email.length > 120 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: '请输入有效的邮箱地址' });
  }
  const existing = db.prepare('SELECT id, disabled FROM accounts WHERE lower(email) = lower(?)').get(email);
  if (purpose === 'register' && existing) {
    return res.status(409).json({ error: '该邮箱已注册，请直接登录' });
  }
  if (purpose === 'reset' && !existing) {
    return res.status(404).json({ error: '该邮箱尚未注册' });
  }
  if (purpose === 'reset' && existing && existing.disabled) {
    return res.status(403).json({ error: '该账号已被管理员禁用' });
  }

  const now = Date.now();
  const cooldownMs = config.mail.codeCooldownMs;
  if (cooldownMs > 0) {
    const last = db.prepare(`
      SELECT created_at FROM email_codes
      WHERE lower(email) = lower(?) AND purpose = ?
      ORDER BY id DESC LIMIT 1
    `).get(email, purpose);
    if (last && last.created_at + cooldownMs > now) {
      const retrySec = Math.max(1, Math.ceil((last.created_at + cooldownMs - now) / 1000));
      return res.status(429).json({ error: `发送过于频繁，请 ${retrySec} 秒后再试`, retry_after_sec: retrySec });
    }
  }

  const code = String(crypto.randomInt(100000, 1000000));
  let sent;
  try {
    sent = await sendVerificationCode(email, code, purpose);
  } catch (err) {
    console.error('[mailer] 发送验证码失败：', err && err.message);
    return res.status(500).json({ error: `验证码邮件发送失败：${(err && err.message) || '请稍后重试'}` });
  }

  db.prepare('UPDATE email_codes SET used = 1 WHERE lower(email) = lower(?) AND purpose = ? AND used = 0').run(email, purpose);
  db.prepare('INSERT INTO email_codes (email, purpose, code, expires_at, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(email, purpose, code, now + config.mail.codeTtlMs, now);

  res.json({
    ok: true,
    cooldown_sec: config.mail.codeCooldownSec,
    mock: Boolean(sent && sent.mock),
    ...(sent && sent.mock ? { debug_code: code } : {})
  });
});

// 注册个人账户（邮箱 + 邮箱验证码 + 用户名 + 密码）
router.post('/auth/register', loginRateLimit, (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const code = req.body && req.body.code;
  const pwd = String((req.body && req.body.password) || '');
  if (!email || email.length > 120 || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: '请输入有效的邮箱地址' });
  }
  const uCheck = validateUsername(req.body && req.body.username);
  if (uCheck.error) return res.status(400).json({ error: uCheck.error });
  if (pwd.length < 6 || pwd.length > 64) {
    return res.status(400).json({ error: '密码长度需在 6 ~ 64 位之间' });
  }
  if (db.prepare('SELECT id FROM accounts WHERE lower(email) = lower(?)').get(email)) {
    return res.status(409).json({ error: '该邮箱已注册，请直接登录' });
  }
  if (db.prepare('SELECT id FROM accounts WHERE lower(username) = lower(?)').get(uCheck.name)) {
    return res.status(409).json({ error: '该用户名已被占用，请换一个' });
  }

  const verified = verifyAndConsumeEmailCode(email, 'register', code);
  if (!verified.ok) {
    loginFailed(req);
    return res.status(400).json({ error: verified.error });
  }
  loginSucceeded(req);

  const now = Date.now();
  const hash = hashPassword(pwd);
  const info = db.prepare(`
    INSERT INTO accounts (email, username, password_hash, session_ver, disabled, rating, max_rating, internal_rating, rated_contests, created_at, last_login_at)
    VALUES (?, ?, ?, 1, 0, 0, 0, 1500, 0, ?, ?)
  `).run(email, uCheck.name, hash, now, now);
  const aid = Number(info.lastInsertRowid);
  const token = sign({ role: 'account', aid, ver: 1 }, 7 * 24 * 3600);
  res.json({
    token,
    account: { id: aid, email, username: uCheck.name, rating: 0, max_rating: 0, rated_contests: 0 }
  });
});

// 个人账户登录（支持邮箱或用户名 + 密码；单会话互踢）
router.post('/auth/login', loginRateLimit, async (req, res) => {
  const identifier = String((req.body && (req.body.identifier ?? req.body.email ?? req.body.username)) || '').trim();
  const pwd = String((req.body && req.body.password) || '');
  if (!identifier || !pwd) {
    return res.status(400).json({ error: '请输入邮箱（或用户名）和密码' });
  }
  const acct = db.prepare(`
    SELECT * FROM accounts WHERE lower(email) = lower(?) OR lower(username) = lower(?)
  `).get(identifier, identifier);
  if (!acct || !verifyPassword(pwd, acct.password_hash)) {
    loginFailed(req);
    return res.status(403).json({ error: '账号或密码错误' });
  }
  if (acct.disabled) {
    return res.status(403).json({ error: '该账号已被管理员禁用' });
  }
  loginSucceeded(req);

  const now = Date.now();
  db.prepare('UPDATE accounts SET session_ver = session_ver + 1, last_login_at = ? WHERE id = ?').run(now, acct.id);
  const ver = db.prepare('SELECT session_ver FROM accounts WHERE id = ?').get(acct.id).session_ver;
  const token = sign({ role: 'account', aid: acct.id, ver }, 7 * 24 * 3600);
  await disconnectAccountSockets(req.app.get('io'), acct.id, '该账号已在其他设备登录，请重新登录');
  res.json({
    token,
    account: { id: acct.id, email: acct.email, username: acct.username }
  });
});

// 找回 / 重置密码（邮箱 + 验证码 + 新密码）
router.post('/auth/reset-password', loginRateLimit, async (req, res) => {
  const email = normalizeEmail(req.body && req.body.email);
  const code = req.body && req.body.code;
  const newPwd = String((req.body && (req.body.new_password ?? req.body.password)) || '');
  if (!email || !EMAIL_RE.test(email)) return res.status(400).json({ error: '请输入有效的邮箱地址' });
  if (newPwd.length < 6 || newPwd.length > 64) {
    return res.status(400).json({ error: '新密码长度需在 6 ~ 64 位之间' });
  }
  const acct = db.prepare('SELECT id, disabled FROM accounts WHERE lower(email) = lower(?)').get(email);
  if (!acct) return res.status(404).json({ error: '该邮箱尚未注册' });
  if (acct.disabled) return res.status(403).json({ error: '该账号已被管理员禁用' });

  const verified = verifyAndConsumeEmailCode(email, 'reset', code);
  if (!verified.ok) {
    loginFailed(req);
    return res.status(400).json({ error: verified.error });
  }
  loginSucceeded(req);

  db.prepare('UPDATE accounts SET password_hash = ?, session_ver = session_ver + 1 WHERE id = ?')
    .run(hashPassword(newPwd), acct.id);
  await disconnectAccountSockets(req.app.get('io'), acct.id, '账号密码已重置，请使用新密码重新登录');
  res.json({ ok: true });
});

// 当前个人账户信息
router.get('/auth/me', requireAccount, (req, res) => {
  const stats = db.prepare('SELECT rating, max_rating, rated_contests FROM accounts WHERE id = ?').get(req.account.id);
  res.json({
    id: req.account.id,
    email: req.account.email,
    username: req.account.username,
    rating: (stats && stats.rating != null) ? stats.rating : 0,
    max_rating: (stats && stats.max_rating != null) ? stats.max_rating : 0,
    rated_contests: (stats && stats.rated_contests) || 0,
    created_at: req.account.created_at
  });
});

// 管理员登录：主管理员使用本机配置密码（.env 的 ADMIN_PASSWORD 或自动生成）；次管理员使用主管理员生成的密码
router.post('/admin/login', loginRateLimit, (req, res) => {
  const pwd = String((req.body && req.body.password) || '');
  if (checkAdminPassword(pwd)) {
    loginSucceeded(req);
    return res.json({
      token: sign({ role: 'admin', admin_type: 'primary' }, 7 * 24 * 3600),
      admin_type: 'primary',
      is_primary: true,
      label: ''
    });
  }
  const sub = findSubAdminByPassword(pwd);
  if (sub) {
    loginSucceeded(req);
    db.prepare('UPDATE sub_admins SET last_login_at = ? WHERE id = ?').run(Date.now(), sub.id);
    return res.json({
      token: sign({ role: 'admin', admin_type: 'sub', sub_admin_id: sub.id }, 7 * 24 * 3600),
      admin_type: 'sub',
      is_primary: false,
      sub_admin_id: sub.id,
      label: sub.label || ''
    });
  }
  loginFailed(req);
  return res.status(403).json({ error: '管理员密码错误' });
});

module.exports = router;

'use strict';
const express = require('express');
const db = require('../db');
const {
  sign,
  requireUser,
  checkAdminPassword,
  findSubAdminByPassword,
  loginRateLimit,
  loginFailed,
  loginSucceeded
} = require('../auth');
const { contestStatus, broadcastScoreboard } = require('../scoreboard');

const router = express.Router();

// 公开：比赛列表（登录页用）
router.get('/contests', (req, res) => {
  const now = Date.now();
  const list = db.prepare('SELECT id, name, start_time, end_time FROM contests ORDER BY id DESC').all()
    .map(c => ({ ...c, status: contestStatus(c, now) }));
  res.json(list);
});

// 选手登录：比赛 + 密码（同一账号同时只允许一个会话：新登录踢掉旧登录）
router.post('/login', loginRateLimit, async (req, res) => {
  const id = parseInt(req.body && req.body.contest_id, 10);
  const pwd = String((req.body && req.body.password) || '').trim();
  if (!id || !pwd) return res.status(400).json({ error: '请选择比赛并输入密码' });
  const user = db.prepare('SELECT * FROM users WHERE contest_id = ? AND password = ?').get(id, pwd);
  if (!user) {
    loginFailed(req);
    return res.status(403).json({ error: '密码错误' });
  }
  loginSucceeded(req);
  // 单会话：会话版本 +1，使该账号之前的所有登录令牌失效（新登录踢掉旧登录）
  db.prepare('UPDATE users SET session_ver = session_ver + 1 WHERE id = ?').run(user.id);
  const ver = db.prepare('SELECT session_ver FROM users WHERE id = ?').get(user.id).session_ver;
  const token = sign({ uid: user.id, contest_id: user.contest_id, role: 'user', ver }, 24 * 3600);
  // 断开该账号的旧 Socket 实时连接
  const io = req.app.get('io');
  try {
    const sockets = await io.fetchSockets();
    for (const s of sockets) {
      const a = s.data && s.data.auth;
      if (a && a.role === 'user' && a.uid === user.id) s.disconnect(true);
    }
  } catch (e) { /* 忽略连接层错误 */ }
  res.json({ token, needs_username: !user.username, username: user.username });
});

// 首次登录设置用户名（不超过 20 字符、不重名、不可修改）
router.post('/username', requireUser, (req, res) => {
  const raw = String((req.body && req.body.username) || '').trim();
  if (!raw) return res.status(400).json({ error: '用户名不能为空' });
  if (raw.length > 20) return res.status(400).json({ error: '用户名不能超过 20 个字符' });
  if (/[\s\u0000-\u001f]/.test(raw)) return res.status(400).json({ error: '用户名不能包含空格或控制字符' });
  if (req.user.username) return res.status(400).json({ error: '用户名已设置，不可修改' });
  const dup = db.prepare('SELECT id FROM users WHERE contest_id = ? AND lower(username) = lower(?) AND id != ?')
    .get(req.user.contest_id, raw, req.user.id);
  if (dup) return res.status(409).json({ error: '该用户名已被占用，请换一个' });
  db.prepare('UPDATE users SET username = ? WHERE id = ?').run(raw, req.user.id);
  broadcastScoreboard(req.user.contest_id, req.app.get('io'));
  res.json({ username: raw });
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

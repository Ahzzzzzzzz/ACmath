'use strict';
const express = require('express');
const db = require('../db');
const { sign, requireUser, checkAdminPassword } = require('../auth');
const { contestStatus } = require('../scoreboard');

const router = express.Router();

// 公开：比赛列表（登录页用）
router.get('/contests', (req, res) => {
  const now = Date.now();
  const list = db.prepare('SELECT id, name, start_time, end_time FROM contests ORDER BY id DESC').all()
    .map(c => ({ ...c, status: contestStatus(c, now) }));
  res.json(list);
});

// 选手登录：比赛 + 密码
router.post('/login', (req, res) => {
  const id = parseInt(req.body && req.body.contest_id, 10);
  const pwd = String((req.body && req.body.password) || '').trim();
  if (!id || !pwd) return res.status(400).json({ error: '请选择比赛并输入密码' });
  const user = db.prepare('SELECT * FROM users WHERE contest_id = ? AND password = ?').get(id, pwd);
  if (!user) return res.status(403).json({ error: '密码错误' });
  const token = sign({ uid: user.id, contest_id: user.contest_id, role: 'user' }, 24 * 3600);
  res.json({ token, needs_username: !user.username, username: user.username });
});

// 首次登录设置用户名（不超过 20 字符、不重名、不可修改）
router.post('/username', requireUser, (req, res) => {
  const raw = String((req.body && req.body.username) || '').trim();
  if (!raw) return res.status(400).json({ error: '用户名不能为空' });
  if (raw.length > 20) return res.status(400).json({ error: '用户名不能超过 20 个字符' });
  if (/[\s\u0000-\u001f]/.test(raw)) return res.status(400).json({ error: '用户名不能包含空格或控制字符' });
  if (req.user.username) return res.status(400).json({ error: '用户名已设置，不可修改' });
  const dup = db.prepare('SELECT id FROM users WHERE lower(username) = lower(?) AND id != ?').get(raw, req.user.id);
  if (dup) return res.status(409).json({ error: '该用户名已被占用，请换一个' });
  db.prepare('UPDATE users SET username = ? WHERE id = ?').run(raw, req.user.id);
  res.json({ username: raw });
});

// 管理员登录（默认密码 LOVEACmath，可用环境变量 ADMIN_PASSWORD 覆盖）
router.post('/admin/login', (req, res) => {
  const pwd = String((req.body && req.body.password) || '');
  if (!checkAdminPassword(pwd)) return res.status(403).json({ error: '管理员密码错误' });
  res.json({ token: sign({ role: 'admin' }, 7 * 24 * 3600) });
});

module.exports = router;

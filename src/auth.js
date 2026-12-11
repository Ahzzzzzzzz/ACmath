'use strict';
const crypto = require('crypto');
const config = require('./config');
const db = require('./db');

function sign(payload, ttlSec) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlSec * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', config.secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verify(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expect = crypto.createHmac('sha256', config.secret).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && payload.exp < Date.now()) return null;
    return payload;
  } catch { return null; }
}

function readToken(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.query.token;
  return verify(token);
}

function checkAdminPassword(pwd) {
  const a = crypto.createHash('sha256').update(String(pwd || '')).digest();
  const b = crypto.createHash('sha256').update(config.adminPassword).digest();
  return crypto.timingSafeEqual(a, b);
}

// 选手接口：必须持有有效选手 token，并注入 req.user
function requireUser(req, res, next) {
  const payload = readToken(req);
  if (!payload || payload.role !== 'user') return res.status(401).json({ error: '未登录或登录已过期' });
  const user = db.prepare('SELECT id, username, contest_id, session_ver FROM users WHERE id = ?').get(payload.uid);
  if (!user) return res.status(401).json({ error: '账号不存在' });
  // 单会话校验：会话版本不一致说明该账号已在其他设备重新登录
  if (payload.ver !== user.session_ver) return res.status(401).json({ error: '该账号已在其他设备登录，请重新登录' });
  req.auth = payload;
  req.user = user;
  next();
}

// 文件等接口：选手（校验所属）或管理员均可访问
function requireAnyUser(req, res, next) {
  const payload = readToken(req);
  if (!payload) return res.status(401).json({ error: '未登录' });
  req.auth = payload;
  if (payload.role === 'user') {
    const user = db.prepare('SELECT id, username, contest_id, session_ver FROM users WHERE id = ?').get(payload.uid);
    if (!user) return res.status(401).json({ error: '账号不存在' });
    if (payload.ver !== user.session_ver) return res.status(401).json({ error: '该账号已在其他设备登录，请重新登录' });
    req.user = user;
  }
  next();
}

function requireAdmin(req, res, next) {
  const payload = readToken(req);
  if (!payload || payload.role !== 'admin') return res.status(401).json({ error: '管理员未登录或登录已过期' });
  req.auth = payload;
  next();
}

module.exports = { sign, verify, checkAdminPassword, requireUser, requireAnyUser, requireAdmin };

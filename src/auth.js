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

// 匹配次管理员密码（定时安全比较，避免时序侧信道）
function findSubAdminByPassword(pwd) {
  const input = String(pwd || '').trim();
  if (!input) return null;
  const inputHash = crypto.createHash('sha256').update(input).digest();
  const rows = db.prepare('SELECT id, password, label, created_at FROM sub_admins').all();
  let matched = null;
  for (const row of rows) {
    const rowHash = crypto.createHash('sha256').update(String(row.password || '')).digest();
    if (crypto.timingSafeEqual(inputHash, rowHash)) matched = row;
  }
  return matched;
}

// 校验并解析管理员身份（主管理员 / 次管理员）；次管理员密码被删除后立即失效
function resolveAdminAuth(payload) {
  if (!payload || payload.role !== 'admin') return null;
  if (payload.admin_type === 'sub') {
    const id = parseInt(payload.sub_admin_id, 10);
    if (!id) return null;
    const sub = db.prepare('SELECT id, label, created_at FROM sub_admins WHERE id = ?').get(id);
    if (!sub) return null;
    return { ...payload, admin_type: 'sub', sub_admin_id: sub.id, label: sub.label || '' };
  }
  return { ...payload, admin_type: 'primary', sub_admin_id: null, label: '' };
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

// 文件等接口：选手（校验所属）或有效管理员（主/次）均可访问
function requireAnyUser(req, res, next) {
  const payload = readToken(req);
  if (!payload) return res.status(401).json({ error: '未登录' });
  if (payload.role === 'user') {
    const user = db.prepare('SELECT id, username, contest_id, session_ver FROM users WHERE id = ?').get(payload.uid);
    if (!user) return res.status(401).json({ error: '账号不存在' });
    if (payload.ver !== user.session_ver) return res.status(401).json({ error: '该账号已在其他设备登录，请重新登录' });
    req.auth = payload;
    req.user = user;
    return next();
  }
  if (payload.role === 'admin') {
    const admin = resolveAdminAuth(payload);
    if (!admin) return res.status(401).json({ error: '次管理员密码已被删除或失效，请重新登录' });
    req.auth = admin;
    return next();
  }
  return res.status(401).json({ error: '登录凭证无效' });
}

function requireAdmin(req, res, next) {
  const payload = readToken(req);
  if (!payload || payload.role !== 'admin') return res.status(401).json({ error: '管理员未登录或登录已过期' });
  const admin = resolveAdminAuth(payload);
  if (!admin) return res.status(401).json({ error: '次管理员密码已被删除或失效，请重新登录' });
  req.auth = admin;
  next();
}

// 仅主管理员可访问（例如生成/查看/删除次管理员密码）
function requirePrimaryAdmin(req, res, next) {
  const check = () => {
    if (req.auth.admin_type !== 'primary') {
      return res.status(403).json({ error: '仅主管理员可管理次管理员' });
    }
    next();
  };
  if (req.auth && req.auth.role === 'admin') return check();
  return requireAdmin(req, res, check);
}

// ---- 密码验证限速（防公网暴力破解）：同一 IP 5 分钟内最多 30 次失败尝试 ----
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_FAILS = 30;
const loginAttempts = new Map(); // ip -> { count, resetAt }

function pruneLoginAttempts(now) {
  if (loginAttempts.size <= 500) return;
  for (const [ip, rec] of loginAttempts) {
    if (rec.resetAt < now) loginAttempts.delete(ip);
  }
}

function loginRateLimit(req, res, next) {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  pruneLoginAttempts(now);
  let rec = loginAttempts.get(ip);
  if (!rec || rec.resetAt < now) {
    rec = { count: 0, resetAt: now + RATE_WINDOW_MS };
    loginAttempts.set(ip, rec);
  }
  if (rec.count >= RATE_MAX_FAILS) return res.status(429).json({ error: '尝试次数过多，请 5 分钟后再试' });
  req._rateRec = rec;
  next();
}

function loginFailed(req) { if (req._rateRec) req._rateRec.count++; }
function loginSucceeded(req) { if (req._rateRec) req._rateRec.count = 0; }

module.exports = {
  sign,
  verify,
  checkAdminPassword,
  findSubAdminByPassword,
  resolveAdminAuth,
  requireUser,
  requireAnyUser,
  requireAdmin,
  requirePrimaryAdmin,
  loginRateLimit,
  loginFailed,
  loginSucceeded
};

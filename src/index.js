'use strict';
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const multer = require('multer');
const { Server } = require('socket.io');
const config = require('./config');
const db = require('./db');
const { verify, resolveAdminAuth } = require('./auth');
const authRoutes = require('./routes/auth');
const contestantRoutes = require('./routes/contestant');
const adminRoutes = require('./routes/admin');

const app = express();
// 内网穿透（cpolar 等）从本机回环地址转发请求时，信任其 X-Forwarded-For，
// 使登录限速按选手真实 IP 统计（直连局域网访问不受影响）
app.set('trust proxy', 'loopback');
app.use(express.json({ limit: '1mb' }));
// 静态资源禁止浏览器缓存，避免改版后选手/管理员看到旧页面
app.use(express.static(path.join(config.root, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(html|js|css|json)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

app.use('/api', authRoutes);
app.use('/api', contestantRoutes);
app.use('/api/admin', adminRoutes);

// 统一错误处理（含上传超限与张数超限）
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? '单张图片超过 20MB 限制'
      : (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT')
        ? `单次最多上传 ${config.maxSubmissionImages} 张图片`
      : `上传失败：${err.code}`;
    return res.status(400).json({ error: msg });
  }
  console.error('[server]', err);
  res.status(500).json({ error: `服务器错误：${(err && err.message) || err}` });
});

const server = http.createServer(app);
const io = new Server(server);
app.set('io', io);

// Socket.IO 鉴权：选手进入自己比赛的房间，主/次管理员进入 admin 房间；校验单会话与次管理员有效性
io.use((socket, next) => {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  const payload = verify(token);
  if (!payload) return next(new Error('unauthorized'));
  if (payload.role === 'user') {
    const u = db.prepare('SELECT session_ver FROM users WHERE id = ?').get(payload.uid);
    if (!u || payload.ver !== u.session_ver) return next(new Error('unauthorized'));
    socket.data.auth = payload;
    return next();
  }
  if (payload.role === 'admin') {
    const admin = resolveAdminAuth(payload);
    if (!admin) return next(new Error('unauthorized'));
    socket.data.auth = admin;
    return next();
  }
  return next(new Error('unauthorized'));
});

io.on('connection', socket => {
  const auth = socket.data.auth;
  if (auth.role === 'admin') socket.join('admin');
  else if (auth.role === 'user' && auth.contest_id) socket.join(`contest:${auth.contest_id}`);
});

server.listen(config.port, () => {
  console.log(`ACmath server started: http://localhost:${config.port}`);
  const seen = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal && !seen.has(ni.address)) {
        seen.add(ni.address);
        console.log(`LAN access: http://${ni.address}:${config.port}`);
      }
    }
  }
});

// 优雅停机：关闭实时连接与 HTTP 服务，并刷盘关闭 SQLite WAL
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[ACmath] 收到 ${signal}，正在优雅关闭服务…`);
  const finish = (code = 0) => {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* 忽略 */ }
    try { db.close(); } catch { /* 忽略 */ }
    console.log('[ACmath] 服务已安全关闭');
    process.exit(code);
  };
  const forceTimer = setTimeout(() => finish(0), 5000);
  forceTimer.unref();
  try {
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
    io.close(() => {
      if (server.listening) server.close(() => finish(0));
      else finish(0);
    });
  } catch (err) {
    console.error('[ACmath] 关闭异常：', err && err.message);
    finish(1);
  }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGBREAK', () => shutdown('SIGBREAK'));

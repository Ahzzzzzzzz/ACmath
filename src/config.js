'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* 无 .env 时使用默认值 */ }

const DATA_DIR = process.env.ACMATH_DATA_DIR ? path.resolve(process.env.ACMATH_DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = process.env.ACMATH_UPLOAD_DIR ? path.resolve(process.env.ACMATH_UPLOAD_DIR) : path.join(ROOT, 'uploads');
const STATEMENT_DIR = path.join(UPLOAD_DIR, 'statements');
const ANSWER_DIR = path.join(UPLOAD_DIR, 'answers');
const SUBMISSION_DIR = path.join(UPLOAD_DIR, 'submissions');
const EDITORIAL_DIR = path.join(UPLOAD_DIR, 'editorials');
for (const dir of [DATA_DIR, STATEMENT_DIR, ANSWER_DIR, SUBMISSION_DIR, EDITORIAL_DIR]) fs.mkdirSync(dir, { recursive: true });

// 会话签名密钥：持久化保存，服务重启后登录状态不失效
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');
let secret = '';
try { secret = fs.readFileSync(SECRET_FILE, 'utf8').trim(); } catch { /* 首次运行 */ }
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SECRET_FILE, secret);
}

// 管理员密码：.env 的 ADMIN_PASSWORD 优先；
// 未配置时首次启动自动生成随机密码，保存到 data/admin-password.txt（本地文件，不进 Git、不公开）
const ADMIN_PASSWORD_FILE = path.join(DATA_DIR, 'admin-password.txt');
let adminPassword = (process.env.ADMIN_PASSWORD || '').trim();
if (!adminPassword) {
  try { adminPassword = fs.readFileSync(ADMIN_PASSWORD_FILE, 'utf8').trim(); } catch { /* 首次运行 */ }
  if (!adminPassword) {
    adminPassword = crypto.randomBytes(12).toString('base64url');
    fs.writeFileSync(ADMIN_PASSWORD_FILE, adminPassword + '\n');
    console.log('[ACmath] 未配置管理员密码：已生成随机密码并保存到 data/admin-password.txt');
  }
}

const rawCooldownSec = process.env.SUBMIT_COOLDOWN_SEC;
const parsedCooldownSec = rawCooldownSec !== undefined && rawCooldownSec !== ''
  ? Number(rawCooldownSec)
  : 10;
const submitCooldownSec = Number.isFinite(parsedCooldownSec)
  ? Math.min(Math.max(parsedCooldownSec, 0), 600)
  : 10;

const rawMailCooldownSec = process.env.MAIL_CODE_COOLDOWN_SEC;
const parsedMailCooldownSec = rawMailCooldownSec !== undefined && rawMailCooldownSec !== ''
  ? Number(rawMailCooldownSec)
  : 60;
const mailCodeCooldownSec = Number.isFinite(parsedMailCooldownSec)
  ? Math.min(Math.max(parsedMailCooldownSec, 0), 600)
  : 60;

const smtpUser = (process.env.SMTP_USER || '').trim();
function inferSmtpHost(user) {
  const low = String(user || '').toLowerCase();
  if (low.endsWith('@qq.com') || low.endsWith('@foxmail.com')) return 'smtp.qq.com';
  if (low.endsWith('@163.com')) return 'smtp.163.com';
  if (low.endsWith('@126.com')) return 'smtp.126.com';
  if (low.endsWith('@gmail.com')) return 'smtp.gmail.com';
  return '';
}
const smtpHost = (process.env.SMTP_HOST || '').trim() || inferSmtpHost(smtpUser);
const smtpPort = parseInt(process.env.SMTP_PORT || '465', 10) || 465;
const smtpSecure = process.env.SMTP_SECURE != null && process.env.SMTP_SECURE !== ''
  ? !['false', '0', 'no'].includes(String(process.env.SMTP_SECURE).trim().toLowerCase())
  : smtpPort === 465;

module.exports = {
  root: ROOT,
  port: parseInt(process.env.PORT || '3000', 10),
  secret,
  adminPassword,
  dataDir: DATA_DIR,
  uploadDir: UPLOAD_DIR,
  statementDir: STATEMENT_DIR,
  answerDir: ANSWER_DIR,
  submissionDir: SUBMISSION_DIR,
  editorialDir: EDITORIAL_DIR,
  dbFile: path.join(DATA_DIR, 'acmath.db'),
  maxSubmissionImages: Math.min(Math.max(parseInt(process.env.MAX_SUBMISSION_IMAGES || '6', 10) || 6, 1), 12),
  submitCooldownSec,
  submitCooldownMs: Math.round(submitCooldownSec * 1000),
  mail: {
    mode: (process.env.SMTP_MODE || 'auto').trim().toLowerCase(), // auto | smtp | mock
    host: smtpHost,
    port: smtpPort,
    secure: smtpSecure,
    user: smtpUser,
    pass: (process.env.SMTP_PASS || '').trim(),
    from: (process.env.SMTP_FROM || '').trim() || smtpUser,
    codeTtlMs: 10 * 60 * 1000,
    codeCooldownSec: mailCodeCooldownSec,
    codeCooldownMs: Math.round(mailCodeCooldownSec * 1000)
  },
  ai: {
    textProvider: (process.env.AI_TEXT_PROVIDER || 'auto').toLowerCase(),
    blankProvider: (process.env.AI_BLANK_PROVIDER || 'auto').toLowerCase(),
    visionProvider: (process.env.AI_VISION_PROVIDER || 'auto').toLowerCase(),
    timeoutMs: Math.max(10000, parseInt(process.env.AI_TIMEOUT_MS || '180000', 10) || 180000),
    deepseek: {
      key: process.env.DEEPSEEK_API_KEY || '',
      base: 'https://api.deepseek.com/v1',
      model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
      reasoningEffort: (process.env.DEEPSEEK_REASONING_EFFORT || '').trim()
    },
    glm: {
      key: process.env.GLM_API_KEY || '',
      base: 'https://open.bigmodel.cn/api/paas/v4',
      model: process.env.GLM_MODEL || 'glm-4v-flash',
      reasoningEffort: (process.env.GLM_REASONING_EFFORT || '').trim()
    },
    doubao: {
      key: process.env.DOUBAO_API_KEY || '',
      base: 'https://ark.cn-beijing.volces.com/api/v3',
      model: process.env.DOUBAO_MODEL || 'doubao-1-5-vision-pro-32k-250115',
      reasoningEffort: (process.env.DOUBAO_REASONING_EFFORT || '').trim()
    }
  }
};

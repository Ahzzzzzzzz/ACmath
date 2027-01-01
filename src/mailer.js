'use strict';
const nodemailer = require('nodemailer');
const config = require('./config');

let cachedTransporter = null;

function isMockMailMode() {
  const m = config.mail;
  if (m.mode === 'mock') return true;
  if (m.mode === 'smtp') return false;
  return !(m.host && m.user && m.pass);
}

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  const m = config.mail;
  if (!m.host || !m.user || !m.pass) {
    throw new Error('邮件服务未配置完整（请在 .env 设置 SMTP_HOST、SMTP_USER、SMTP_PASS）');
  }
  cachedTransporter = nodemailer.createTransport({
    host: m.host,
    port: m.port,
    secure: m.secure,
    auth: { user: m.user, pass: m.pass },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  });
  return cachedTransporter;
}

async function sendVerificationCode(toEmail, code, purpose) {
  const action = purpose === 'reset' ? '重置密码' : '注册账号';
  if (isMockMailMode()) {
    console.log(`[ACmath Mail Mock] 收件人: ${toEmail} | 用途: ${action} | 验证码: ${code}（10 分钟内有效）`);
    return { mock: true };
  }
  const transporter = getTransporter();
  const fromAddr = config.mail.from.includes('<')
    ? config.mail.from
    : `"ACmath" <${config.mail.from}>`;
  const subject = `【ACmath】${action}验证码：${code}`;
  const text = `您好，您正在 ACmath 进行${action}操作，您的邮箱验证码为：${code}（10 分钟内有效，请勿泄露给他人）。如非本人操作请忽略此邮件。`;
  const html = `
    <div style="font-family:-apple-system,'Microsoft YaHei',sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e3e8ef;border-radius:12px;color:#1f2733">
      <h2 style="margin:0 0 12px;color:#1e4f8f">ACmath 邮箱验证</h2>
      <p style="margin:0 0 14px;font-size:14px;line-height:1.6">您好！您正在 ACmath 进行<strong>${action}</strong>操作，请填写下方 6 位验证码：</p>
      <div style="font-family:Consolas,'Courier New',monospace;font-size:30px;font-weight:800;letter-spacing:8px;color:#1e4f8f;background:#f0f7ff;border:1px dashed #93c5fd;border-radius:10px;padding:14px 20px;text-align:center;margin:16px 0">${code}</div>
      <p style="margin:0;font-size:12.5px;color:#6b7686;line-height:1.6">验证码 <strong>10 分钟内有效</strong>，单次使用后立即失效。如非本人操作，请忽略此邮件。</p>
    </div>
  `;
  await transporter.sendMail({
    from: fromAddr,
    to: toEmail,
    subject,
    text,
    html
  });
  return { mock: false };
}

module.exports = { isMockMailMode, sendVerificationCode };

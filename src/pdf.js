'use strict';
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const config = require('./config');
const db = require('./db');

// 中文字体：优先使用黑体（标准 TTF），其次微软雅黑/宋体
const FONT_CANDIDATES = [
  'C:\\Windows\\Fonts\\simhei.ttf',
  'C:\\Windows\\Fonts\\msyh.ttc',
  'C:\\Windows\\Fonts\\msyh.ttf',
  'C:\\Windows\\Fonts\\simsun.ttc',
  'C:\\Windows\\Fonts\\Deng.ttf'
];
function findCjkFont() {
  for (const f of FONT_CANDIDATES) {
    if (fs.existsSync(f)) return f;
  }
  return null;
}

const pad = n => String(n).padStart(2, '0');
function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 生成某位选手的赛后提交报告 PDF：
 * 每次提交的时间、题号、判定结果、错误理由、提交内容/图片
 */
function buildUserReport(userId, filePath) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new Error('选手不存在');
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(user.contest_id);
  const subs = db.prepare(`
    SELECT s.*, p.letter, p.title, p.type
    FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? ORDER BY s.submit_time ASC, s.id ASC
  `).all(userId);

  const doc = new PDFDocument({ size: 'A4', margins: { top: 48, bottom: 48, left: 48, right: 48 } });
  const stream = fs.createWriteStream(filePath);
  doc.pipe(stream);

  const font = findCjkFont();
  const use = () => {
    try { if (font) return doc.font(font); } catch { /* 字体加载失败时退回内置字体 */ }
    return doc.font('Helvetica');
  };

  use().fontSize(18).fillColor('#111').text(`提交报告 — ${user.username || '（未设置用户名）'}`, { align: 'center' });
  use().fontSize(11).text(`比赛：${contest.name}`, { align: 'center' });
  use().fontSize(10).fillColor('#666').text(`导出时间：${fmtDate(Date.now())}　|　共 ${subs.length} 次提交`, { align: 'center' });
  doc.moveDown(1);

  subs.forEach((s, i) => {
    if (doc.y > 700) doc.addPage();
    use().fontSize(12).fillColor('#111').text(`${i + 1}. ${s.letter} ${s.title || '（无标题）'}　提交时间：${fmtDate(s.submit_time)}`);
    const color = s.verdict === 'AC' ? '#0a7d32' : s.verdict === 'WA' ? '#c62828' : '#888888';
    const label = s.verdict === 'AC' ? 'AC（正确）' : s.verdict === 'WA' ? 'WA（错误）' : s.verdict === 'pending' ? '判题中' : '判题异常';
    use().fontSize(11).fillColor(color).text(`判定：${label}${s.judged_by === 'admin' ? '（管理员判定）' : ''}`);
    if (s.judge_reason) use().fontSize(10).fillColor('#333').text(`判定理由：${s.judge_reason}`);
    if (s.answer_text) use().fontSize(10).fillColor('#333').text(`提交内容：${s.answer_text}`);
    if (s.answer_image) {
      const img = path.join(config.submissionDir, s.answer_image);
      if (fs.existsSync(img)) {
        try {
          doc.image(img, { fit: [430, 280] });
        } catch { use().fontSize(10).fillColor('#888').text('（图片无法嵌入）'); }
      }
    }
    doc.moveDown(0.6);
    doc.moveTo(48, doc.y).lineTo(547, doc.y).strokeColor('#dddddd').lineWidth(1).stroke();
    doc.moveDown(0.6);
  });

  doc.end();
  return new Promise((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);
  });
}

module.exports = { buildUserReport };

'use strict';
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const config = require('./config');
const db = require('./db');
const { parseAnswerImages } = require('./images');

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
 * 将某位选手的赛后提交报告渲染到 PDFDocument（精确计算图文坐标与分页，杜绝图文重叠）
 */
function renderUserReport(doc, userId) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new Error('选手不存在');
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(user.contest_id);
  const subs = db.prepare(`
    SELECT s.*, p.letter, p.title, p.type
    FROM submissions s JOIN problems p ON p.id = s.problem_id
    WHERE s.user_id = ? ORDER BY s.submit_time ASC, s.id ASC
  `).all(userId);

  const MARGIN = doc.page.margins.left;
  const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const pageBottom = () => doc.page.height - doc.page.margins.bottom;
  const font = findCjkFont();
  const use = () => {
    try { if (font) return doc.font(font); } catch { /* 字体加载失败时退回内置字体 */ }
    return doc.font('Helvetica');
  };
  const ensureSpace = need => {
    if (doc.y + need > pageBottom()) doc.addPage();
    doc.x = MARGIN;
  };
  const writeLine = (text, size, color, opts = {}) => {
    use().fontSize(size).fillColor(color).text(text, MARGIN, doc.y, { width: contentWidth, ...opts });
    doc.x = MARGIN;
  };

  writeLine(`提交报告 — ${user.username || `（未设置用户名 #${user.id}）`}`, 18, '#111', { align: 'center' });
  doc.y += 4;
  writeLine(`比赛：${contest ? contest.name : ''}`, 11, '#111', { align: 'center' });
  doc.y += 2;
  writeLine(`导出时间：${fmtDate(Date.now())}　|　共 ${subs.length} 次提交`, 10, '#666', { align: 'center' });
  doc.y += 14;

  if (!subs.length) {
    writeLine('该选手暂无提交记录。', 11, '#666', { align: 'center' });
    return;
  }

  subs.forEach((s, i) => {
    // 预留至少 64pt 空间，避免单条提交的标题与结果被截断在页尾
    ensureSpace(64);
    writeLine(`${i + 1}. ${s.letter} ${s.title || '（无标题）'}　提交时间：${fmtDate(s.submit_time)}`, 12, '#111');
    doc.y += 2;
    const color = s.verdict === 'AC' ? '#0a7d32' : s.verdict === 'WA' ? '#c62828' : '#888888';
    const label = s.verdict === 'AC' ? 'Accept（正确）' : s.verdict === 'WA' ? 'Wrong Answer（错误）' : s.verdict === 'pending' ? 'Pending...' : '判题异常';
    writeLine(`判定：${label}${s.judged_by === 'admin' ? '（管理员判定）' : ''}`, 11, color);
    doc.y += 2;
    if (s.judge_reason) {
      writeLine(`判定理由：${s.judge_reason}`, 10, '#333', { lineGap: 2 });
      doc.y += 2;
    }
    if (s.answer_text) {
      writeLine(`提交内容：${s.answer_text}`, 10, '#333', { lineGap: 2 });
      doc.y += 2;
    }
    const imgFiles = parseAnswerImages(s);
    if (imgFiles.length) {
      imgFiles.forEach((fname, idx) => {
        const img = path.join(config.submissionDir, fname);
        if (!fs.existsSync(img)) return;
        try {
          const opened = doc.openImage(img);
          const maxW = Math.min(430, contentWidth);
          const maxH = 280;
          const scale = Math.min(maxW / opened.width, maxH / opened.height, 1);
          const drawW = Math.max(1, opened.width * scale);
          const drawH = Math.max(1, opened.height * scale);
          const captionNeed = imgFiles.length > 1 ? 16 : 0;
          doc.y += 4;
          // 精确检测图片（含多图序号）高度是否超出当前页可用底部，超出先换页再绘
          ensureSpace(captionNeed + drawH + 14);
          if (imgFiles.length > 1) {
            writeLine(`图片 ${idx + 1} / ${imgFiles.length}`, 9, '#666');
            doc.y += 2;
          }
          const imgY = doc.y;
          doc.image(img, MARGIN, imgY, { width: drawW, height: drawH });
          // 显式推进光标至图片正下方，彻底避免后续文字/分隔线与图片重叠
          doc.x = MARGIN;
          doc.y = imgY + drawH + 10;
        } catch {
          writeLine(`（图片${imgFiles.length > 1 ? ` ${idx + 1}` : ''}无法嵌入）`, 10, '#888');
        }
      });
    }
    doc.y += 4;
    if (doc.y + 18 <= pageBottom()) {
      doc.moveTo(MARGIN, doc.y).lineTo(doc.page.width - MARGIN, doc.y).strokeColor('#dddddd').lineWidth(1).stroke();
      doc.y += 12;
    } else if (i < subs.length - 1) {
      doc.addPage();
    }
    doc.x = MARGIN;
  });
}

function buildUserReportBuffer(userId) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 48, bottom: 48, left: 48, right: 48 } });
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try {
      renderUserReport(doc, userId);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

async function buildUserReport(userId, filePath) {
  const buf = await buildUserReportBuffer(userId);
  fs.writeFileSync(filePath, buf);
}

module.exports = { buildUserReport, buildUserReportBuffer };

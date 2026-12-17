'use strict';

const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * 兼容解析单图（answer_image）与多图（answer_images JSON 数组），返回文件名数组
 */
function parseAnswerImages(row) {
  if (!row) return [];
  const out = [];
  const push = v => {
    if (typeof v !== 'string') return;
    const s = v.trim();
    if (s && !out.includes(s)) out.push(s);
  };
  if (Array.isArray(row.answer_images)) {
    for (const f of row.answer_images) push(f);
  } else if (typeof row.answer_images === 'string' && row.answer_images.trim()) {
    try {
      const parsed = JSON.parse(row.answer_images);
      if (Array.isArray(parsed)) {
        for (const f of parsed) push(f);
      }
    } catch { /* 非法 JSON 时回退到 answer_image */ }
  }
  if (!out.length && row.answer_image) push(row.answer_image);
  return out;
}

/**
 * 规范化提交对象：保证同时带有向后兼容的 answer_image（首图）与 answer_images（数组）
 */
function normalizeSubmission(row) {
  if (!row) return null;
  const images = parseAnswerImages(row);
  return {
    ...row,
    answer_image: images[0] || null,
    answer_images: images
  };
}

/**
 * 汇总多条提交记录关联的所有图片文件名（用于级联清理磁盘文件）
 */
function collectSubmissionImages(rows) {
  const seen = new Set();
  for (const r of (rows || [])) {
    for (const f of parseAnswerImages(r)) seen.add(f);
  }
  return Array.from(seen);
}

/**
 * 根据文件名反查所属提交记录（同时兼容旧单图与新多图提交）
 */
function findSubmissionByImage(db, filename) {
  if (typeof filename !== 'string' || !SAFE_FILENAME_RE.test(filename)) return null;
  const direct = db.prepare('SELECT * FROM submissions WHERE answer_image = ?').get(filename);
  if (direct) return direct;
  const candidates = db.prepare('SELECT * FROM submissions WHERE answer_images LIKE ?')
    .all(`%${JSON.stringify(filename)}%`);
  return candidates.find(r => parseAnswerImages(r).includes(filename)) || null;
}

module.exports = {
  SAFE_FILENAME_RE,
  parseAnswerImages,
  normalizeSubmission,
  collectSubmissionImages,
  findSubmissionByImage
};

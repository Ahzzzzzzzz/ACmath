'use strict';
const fs = require('fs');
const path = require('path');
const db = require('../db');
const config = require('../config');
const { pickProvider, chatCompletion } = require('./providers');

const SYSTEM = '你是一位严谨的考研数学阅卷老师。请严格按要求只输出一个合法 JSON 对象，不要输出任何其他内容。';

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'image/gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return 'image/jpeg';
}

function fileToDataUrl(filePath) {
  const buf = fs.readFileSync(filePath);
  return `data:${detectImageMime(buf)};base64,${buf.toString('base64')}`;
}

function buildTextMessages(problem, answerText) {
  return [
    { role: 'system', content: SYSTEM },
    {
      role: 'user',
      content: [
        `题目：${problem.title || '（无标题）'}`,
        `类型：${problem.type === 'choice' ? '选择题' : '填空题'}`,
        `标准答案：${problem.answer_text || '（未设置）'}`,
        `学生答案：${answerText}`,
        `判题规则：`,
        `1. 标准答案可能以多种等价形式出现（如 1/2 与 0.5、等价根式与小数），数学上等价即判正确；`,
        `2. 选择题比较选项字母，大小写等价（A 与 a 相同）；`,
        `3. 只有完全正确才判 AC，有任何错误判 WA；`,
        `4. 只输出合法 JSON：{"verdict":"AC"或"WA","reason":"一句话简短理由，WA 时简要指出错误，避免未转义反斜杠"}`
      ].join('\n')
    }
  ];
}

function buildBlankMessages(problem, answerText, statementDataUrl) {
  const text = [
    statementDataUrl
      ? `下面附带【题目原题】图片。请结合原题、标准答案与评分要点，判定学生的考研数学填空题答案是否正确。`
      : `请判定下面这道考研数学填空题的学生答案是否正确。`,
    `题目：${problem.title || '（无标题）'}`,
    `类型：填空题`,
    `标准答案：${problem.answer_text || '（未设置，请结合原题自行推导后判定）'}`,
    ...(problem.rubric ? [`评分要点：${problem.rubric}`] : []),
    `学生答案：${answerText}`,
    `判题规则：`,
    `1. 数学上完全等价的不同写法均判 AC（如 1/2 与 0.5、\\frac{1}{2}，sqrt(2) 与 \\sqrt{2}，pi 与 π，ln2 与 \\ln 2，e^x 与 exp(x)，等价根式/分式/代数化简，全角与半角符号及空格差异等）；`,
    `2. 若包含多个空，须各空按顺序均与标准答案数学等价才判 AC；`,
    `3. 存在计算错误、数值误差（题目未要求近似时）、符号错误、漏解/多解、区间开闭端点错误或概念错误，均判 WA；`,
    `4. 只输出合法 JSON：{"verdict":"AC"或"WA","reason":"一句话简短理由，WA 时简要指出错误，避免未转义反斜杠"}`
  ].join('\n');

  if (statementDataUrl) {
    return [
      { role: 'system', content: SYSTEM },
      {
        role: 'user',
        content: [
          { type: 'text', text },
          { type: 'image_url', image_url: { url: statementDataUrl } }
        ]
      }
    ];
  }
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: text }
  ];
}

function buildBlankVisionMessages(problem, answerDataUrl, statementDataUrl) {
  const content = [
    {
      type: 'text',
      text: [
        statementDataUrl
          ? `下面共有两张图片：第一张图片是【题目原题】，第二张图片是【学生的填空题作答图片】。请结合题目原题、标准答案与评分要点，识别图片中学生的最终答案并判定是否正确。`
          : `请识别下面这张考研数学填空题作答图片中学生的最终答案，并结合标准答案判定是否正确。`,
        `题目：${problem.title || '（无标题）'}`,
        `类型：填空题（图片提交）`,
        `标准答案：${problem.answer_text || '（未设置，请结合原题自行推导后判定）'}`,
        ...(problem.rubric ? [`评分要点：${problem.rubric}`] : []),
        `判题规则：`,
        `1. 填空题以学生的最终答案为准，不要求书写完整证明或推导过程；若图片中含草稿过程，请以最终结论/答案为准；`,
        `2. 数学上完全等价的不同表达均判 AC（如 1/2 与 0.5、等价根式/分式/三角/指数/对数化简形式等）；若为多空填空题，须各空按顺序均数学等价才判 AC；`,
        `3. 最终答案数值/表达式错误、符号错误、漏解/多解、区间开闭端点错误，或字迹过于模糊无法确认最终答案，均判 WA；`,
        `4. 只输出合法 JSON：{"verdict":"AC"或"WA","reason":"一句话简短理由，先说明识别到的学生答案，WA 时简要指出错误，避免未转义反斜杠"}`
      ].join('\n')
    }
  ];
  if (statementDataUrl) {
    content.push({ type: 'image_url', image_url: { url: statementDataUrl } });
  }
  content.push({ type: 'image_url', image_url: { url: answerDataUrl } });
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content }
  ];
}

function buildVisionMessages(problem, answerDataUrl, statementDataUrl) {
  const content = [
    {
      type: 'text',
      text: [
        statementDataUrl
          ? `下面共有两张图片：第一张图片是【题目原题】，第二张图片是【学生的解答过程】。请结合题目原题与评分要点，判定学生的解答过程是否正确。`
          : `请判定下面这张考研数学大题解答图片是否正确。`,
        `题目：${problem.title || '（无标题）'}`,
        problem.rubric ? `评分要点：${problem.rubric}` : `评分要点：（未提供，请按标准考研数学评分标准判断）`,
        `判题规则：`,
        `1. 只有解题思路正确、关键步骤完整、最终结果正确才判 AC；`,
        `2. 关键步骤错误、计算错误、结论错误、证明不完整，或字迹模糊无法确认正确，判 WA；`,
        `3. 只输出合法 JSON：{"verdict":"AC"或"WA","reason":"一句话简短理由，WA 时简要指出主要错误，避免未转义反斜杠"}`
      ].join('\n')
    }
  ];
  if (statementDataUrl) {
    content.push({ type: 'image_url', image_url: { url: statementDataUrl } });
  }
  content.push({ type: 'image_url', image_url: { url: answerDataUrl } });
  return [
    { role: 'system', content: SYSTEM },
    { role: 'user', content }
  ];
}

// mock 文本判题：选择题忽略大小写与空白比对；其余题型忽略空白逐字符比对
function mockJudgeText(problem, answerText) {
  const a = String(problem.answer_text || '').trim().replace(/\s+/g, '');
  const b = String(answerText || '').trim().replace(/\s+/g, '');
  const matched = problem.type === 'choice'
    ? (Boolean(a) && a.toUpperCase() === b.toUpperCase())
    : (Boolean(a) && a === b);
  return matched
    ? { verdict: 'AC', reason: '（mock：与标准答案一致）' }
    : { verdict: 'WA', reason: '（mock：与标准答案不一致）' };
}

/**
 * 执行一次 AI 判题并把结果写回数据库。
 * 返回更新后的提交记录；失败时 verdict 置为 error，等待管理员处理。
 */
async function judgeSubmission(submissionId) {
  const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(submissionId);
  if (!sub) return null;
  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(sub.problem_id);
  const t0 = Date.now();
  let result, meta;
  try {
    if (problem.type === 'proof') {
      const provider = pickProvider('vision');
      if (provider.mock) {
        result = { verdict: 'AC', reason: '（mock：图片判题默认 AC，仅供测试演示）' };
        meta = { provider: 'mock', model: '-', latencyMs: 0 };
      } else {
        const answerFile = sub.answer_image ? path.join(config.submissionDir, sub.answer_image) : '';
        if (!answerFile || !fs.existsSync(answerFile)) throw new Error('提交图片文件不存在');
        const answerDataUrl = fileToDataUrl(answerFile);
        let statementDataUrl = null;
        if (problem.statement_image) {
          const stmtFile = path.join(config.statementDir, problem.statement_image);
          if (fs.existsSync(stmtFile)) statementDataUrl = fileToDataUrl(stmtFile);
        }
        result = await chatCompletion(provider, buildVisionMessages(problem, answerDataUrl, statementDataUrl));
        meta = {
          provider: provider.name, model: provider.model,
          latencyMs: Date.now() - t0, usage: result.usage || null,
          withStatementImage: Boolean(statementDataUrl)
        };
      }
    } else if (problem.type === 'blank') {
      const provider = pickProvider('blank');
      if (sub.answer_image) {
        // 填空题图片提交：走视觉 AI 判题（附带原题图 + 答案图 + 标准答案 + 可选评分要点）
        if (provider.mock) {
          result = { verdict: 'AC', reason: '（mock：填空题图片判题默认 AC，仅供测试演示）' };
          meta = { provider: 'mock', model: '-', latencyMs: 0 };
        } else {
          const answerFile = path.join(config.submissionDir, sub.answer_image);
          if (!fs.existsSync(answerFile)) throw new Error('提交图片文件不存在');
          const answerDataUrl = fileToDataUrl(answerFile);
          let statementDataUrl = null;
          if (problem.statement_image) {
            const stmtFile = path.join(config.statementDir, problem.statement_image);
            if (fs.existsSync(stmtFile)) statementDataUrl = fileToDataUrl(stmtFile);
          }
          result = await chatCompletion(provider, buildBlankVisionMessages(problem, answerDataUrl, statementDataUrl));
          meta = {
            provider: provider.name, model: provider.model,
            latencyMs: Date.now() - t0, usage: result.usage || null,
            withStatementImage: Boolean(statementDataUrl)
          };
        }
      } else if (sub.answer_text) {
        // 兼容历史纯文本填空提交的重判
        if (provider.mock) {
          result = mockJudgeText(problem, sub.answer_text);
          meta = { provider: 'mock', model: '-', latencyMs: 0 };
        } else {
          let statementDataUrl = null;
          if (provider.vision && problem.statement_image) {
            const stmtFile = path.join(config.statementDir, problem.statement_image);
            if (fs.existsSync(stmtFile)) statementDataUrl = fileToDataUrl(stmtFile);
          }
          result = await chatCompletion(provider, buildBlankMessages(problem, sub.answer_text, statementDataUrl));
          meta = {
            provider: provider.name, model: provider.model,
            latencyMs: Date.now() - t0, usage: result.usage || null,
            withStatementImage: Boolean(statementDataUrl)
          };
        }
      } else {
        throw new Error('提交图片文件不存在');
      }
    } else {
      const provider = pickProvider('text');
      if (provider.mock) {
        result = mockJudgeText(problem, sub.answer_text);
        meta = { provider: 'mock', model: '-', latencyMs: 0 };
      } else {
        result = await chatCompletion(provider, buildTextMessages(problem, sub.answer_text));
        meta = { provider: provider.name, model: provider.model, latencyMs: Date.now() - t0, usage: result.usage || null };
      }
    }
    db.prepare(`UPDATE submissions SET verdict = ?, judge_reason = ?, judge_meta = ?, judged_time = ?, judged_by = 'ai' WHERE id = ?`)
      .run(result.verdict, result.reason || '', JSON.stringify(meta), Date.now(), submissionId);
  } catch (err) {
    db.prepare(`UPDATE submissions SET verdict = 'error', judge_reason = ?, judge_meta = ?, judged_time = ?, judged_by = 'ai' WHERE id = ?`)
      .run(String((err && err.message) || err).slice(0, 2000),
        JSON.stringify({ error: String((err && err.message) || err).slice(0, 2000), latencyMs: Date.now() - t0 }),
        Date.now(), submissionId);
  }
  return db.prepare('SELECT * FROM submissions WHERE id = ?').get(submissionId);
}

module.exports = {
  judgeSubmission,
  buildTextMessages,
  buildBlankMessages,
  buildBlankVisionMessages,
  buildVisionMessages,
  mockJudgeText
};

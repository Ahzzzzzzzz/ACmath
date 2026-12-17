'use strict';
const config = require('../config');

function buildExtra(name, cfg) {
  const raw = (cfg && cfg.reasoningEffort || '').trim().toLowerCase();
  if (raw === 'off' || raw === 'none' || raw === 'false') return null;
  const model = (cfg && cfg.model) || '';
  const isGlm53Plus = name === 'glm' && /glm-5\.[3-9]/i.test(model);
  const isGlmReasoning = name === 'glm' && /(?:thinking|z1|4\.[5-9]|glm-5)/i.test(model);

  const normalizeEffort = val => {
    if (val === 'mid' || val === 'medium') {
      // GLM-5.3 / 5.4 系列原生仅支持 low / high / max 三档，其中 high 为中档；其余推理模型对应 medium
      return isGlm53Plus ? 'high' : 'medium';
    }
    return val;
  };

  if (raw) return { reasoning_effort: normalizeEffort(raw) };
  // 对已知支持思考/推理档位的 GLM 模型默认设为中档（mid），避免 glm-4v-flash 等非推理模型报 400
  if (isGlmReasoning) {
    return { reasoning_effort: normalizeEffort('mid') };
  }
  return null;
}

// 三家服务商均为 OpenAI 兼容的 /chat/completions 接口，仅地址、Key、模型不同
const PROVIDER_DEFS = {
  deepseek: {
    base: config.ai.deepseek.base, key: config.ai.deepseek.key, model: config.ai.deepseek.model,
    vision: false, extra: buildExtra('deepseek', config.ai.deepseek)
  },
  glm: {
    base: config.ai.glm.base, key: config.ai.glm.key, model: config.ai.glm.model,
    vision: true, extra: buildExtra('glm', config.ai.glm)
  },
  doubao: {
    base: config.ai.doubao.base, key: config.ai.doubao.key, model: config.ai.doubao.model,
    vision: true, extra: buildExtra('doubao', config.ai.doubao)
  },
  mock: { mock: true, vision: true }
};

// 记录运行时已确认不支持 extra 参数的「服务商:模型」，后续请求自动跳过 extra
const extraUnsupported = new Set();

// kind: 'text'（选择题文本）| 'blank'（填空题图片，走视觉 AI）| 'vision'（大题图片）
function pickProvider(kind) {
  if (kind === 'blank') {
    const requested = config.ai.blankProvider;
    if (requested !== 'auto' && PROVIDER_DEFS[requested]) {
      const def = PROVIDER_DEFS[requested];
      if (!def.vision && !def.mock) {
        console.warn(`[judge] 填空题需要图片识别，服务商 ${requested} 不支持视觉输入，将自动选择视觉服务商`);
      } else if (def.mock || def.key) {
        return { name: requested, ...def };
      } else {
        console.warn(`[judge] 填空题服务商 ${requested} 未配置 API Key，已回退到 mock 模式`);
        return { name: 'mock', ...PROVIDER_DEFS.mock };
      }
    } else if (requested !== 'auto') {
      console.warn(`[judge] 未知填空题服务商 ${requested}，已按视觉服务商自动选择`);
    }
    // 填空题提交图片，默认复用视觉判题服务商（AI_VISION_PROVIDER，优先 glm / doubao）
    if (config.ai.visionProvider === 'mock') {
      return { name: 'mock', ...PROVIDER_DEFS.mock };
    }
    const preferred = [];
    for (const p of [config.ai.visionProvider, 'glm', 'doubao']) {
      if (p && p !== 'auto' && p !== 'mock' && PROVIDER_DEFS[p] && PROVIDER_DEFS[p].vision && !preferred.includes(p)) {
        preferred.push(p);
      }
    }
    for (const name of preferred) {
      const def = PROVIDER_DEFS[name];
      if (def.key) return { name, ...def };
    }
    return { name: 'mock', ...PROVIDER_DEFS.mock };
  }

  const requested = kind === 'text' ? config.ai.textProvider : config.ai.visionProvider;
  if (requested !== 'auto' && PROVIDER_DEFS[requested]) {
    const def = PROVIDER_DEFS[requested];
    if (def.mock || def.key) return { name: requested, ...def };
    console.warn(`[judge] 服务商 ${requested} 未配置 API Key，已回退到 mock 模式`);
    return { name: 'mock', ...PROVIDER_DEFS.mock };
  }
  if (requested !== 'auto') console.warn(`[judge] 未知服务商 ${requested}，已按已配置的 Key 自动选择`);
  const order = kind === 'text' ? ['deepseek', 'glm', 'doubao', 'mock'] : ['glm', 'doubao', 'mock'];
  for (const name of order) {
    const def = PROVIDER_DEFS[name];
    if (def.mock || def.key) return { name, ...def };
  }
  return { name: 'mock', ...PROVIDER_DEFS.mock };
}

// 提取文本中所有括号平衡的 {...} 候选片段（避免数学集合 {x|x>0} 与 JSON 混在一起被贪婪正则吞并）
function extractBalancedObjects(str) {
  const out = [];
  let depth = 0, start = -1, inStr = false, escaped = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        out.push(str.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return out;
}

// 兼容 LaTeX 反斜杠（如 \sin、\pi、\sqrt）未双写导致的 JSON.parse 失败
function tryParseJsonLoose(raw) {
  try { return JSON.parse(raw); } catch { /* 尝试修复非标准转义 */ }
  try {
    const fixed = raw
      .replace(/\\(?!["\\/bfnrtu])/g, '\\\\')
      .replace(/[\u0000-\u0019]/g, ch => (ch === '\n' ? '\\n' : ch === '\r' ? '\\r' : ch === '\t' ? '\\t' : ''));
    return JSON.parse(fixed);
  } catch { return null; }
}

function parseVerdictJson(content, usage) {
  const rawStr = Array.isArray(content)
    ? content.map(part => (typeof part === 'string' ? part : (part && part.text) || '')).join('\n')
    : String(content || '');
  // 剥离推理模型的 <think>...</think> 思考段，防止内部草稿干扰最终判定
  const cleaned = rawStr.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // 1. 优先从平衡的 {...} 候选对象中自后向前查找包含合法 verdict 的 JSON
  const candidates = extractBalancedObjects(cleaned);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const obj = tryParseJsonLoose(candidates[i]);
    if (obj && typeof obj === 'object') {
      const verdict = String(obj.verdict || '').trim().toUpperCase();
      if (verdict === 'AC' || verdict === 'WA') {
        return { verdict, reason: String(obj.reason || '').slice(0, 2000), usage };
      }
    }
  }

  // 2. JSON 字符串内存在未转义引号或轻微截断时的结构化正则兜底
  const kvMatch = cleaned.match(/"verdict"\s*:\s*"(AC|WA)"/i);
  if (kvMatch) {
    const verdict = kvMatch[1].toUpperCase();
    const reasonMatch = cleaned.match(/"reason"\s*:\s*"([\s\S]*?)"(?=\s*[,}\n]|$)/i);
    const reason = reasonMatch
      ? reasonMatch[1].replace(/\\"/g, '"').replace(/\\n/g, '\n').slice(0, 2000)
      : '';
    return { verdict, reason, usage };
  }

  // 3. 保守纯文本兜底：仅当明确只出现 WA 时判 WA，不轻易误判 AC
  const upper = cleaned.toUpperCase();
  if (/\bWA\b/.test(upper) && !/\bAC\b/.test(upper)) {
    return { verdict: 'WA', reason: cleaned.slice(0, 2000), usage };
  }
  throw new Error(`无法解析 AI 判题结果：${cleaned.slice(0, 200)}`);
}

async function doRequest(provider, messages, useExtra, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = { model: provider.model, messages, temperature: 0.1 };
    if (useExtra && provider.extra) Object.assign(body, provider.extra);
    const res = await fetch(`${provider.base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`API ${res.status}：${text.slice(0, 300)}`);
      err.httpStatus = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function chatCompletion(provider, messages, timeoutMs = config.ai.timeoutMs) {
  const modelKey = `${provider.name}:${provider.model}`;
  const wantExtra = Boolean(provider.extra) && !extraUnsupported.has(modelKey);
  let data;
  try {
    data = await doRequest(provider, messages, wantExtra, timeoutMs);
  } catch (err) {
    // 若模型不支持专属扩展参数（如 reasoning_effort）导致 400，自动降级去掉 extra 重试一次
    if (wantExtra && err && err.httpStatus === 400) {
      console.warn(`[judge] 模型 ${modelKey} 拒绝扩展参数（${err.message}），已自动降级重试`);
      extraUnsupported.add(modelKey);
      data = await doRequest(provider, messages, false, timeoutMs);
    } else {
      throw err;
    }
  }
  const msg = data && data.choices && data.choices[0] && data.choices[0].message;
  const content = (msg && msg.content) || (msg && msg.reasoning_content) || '';
  return parseVerdictJson(content, data && data.usage || null);
}

module.exports = { pickProvider, chatCompletion, parseVerdictJson, PROVIDER_DEFS };

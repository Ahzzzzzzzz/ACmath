'use strict';
const config = require('../config');

// 三家服务商均为 OpenAI 兼容的 /chat/completions 接口，仅地址、Key、模型不同
const PROVIDER_DEFS = {
  deepseek: { base: config.ai.deepseek.base, key: config.ai.deepseek.key, model: config.ai.deepseek.model, vision: false },
  glm: { base: config.ai.glm.base, key: config.ai.glm.key, model: config.ai.glm.model, vision: true },
  doubao: { base: config.ai.doubao.base, key: config.ai.doubao.key, model: config.ai.doubao.model, vision: true },
  mock: { mock: true, vision: true }
};

// kind: 'text'（选填题）| 'vision'（大题图片）
function pickProvider(kind) {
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

function parseVerdictJson(content, usage) {
  const str = String(content || '');
  const match = str.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      const verdict = String(obj.verdict || '').toUpperCase();
      if (verdict === 'AC' || verdict === 'WA') {
        return { verdict, reason: String(obj.reason || '').slice(0, 2000), usage };
      }
    } catch { /* 继续尝试兜底 */ }
  }
  const upper = str.toUpperCase();
  if (/\bWA\b/.test(upper) && !/\bAC\b/.test(upper)) {
    return { verdict: 'WA', reason: str.slice(0, 2000), usage };
  }
  throw new Error(`无法解析 AI 判题结果：${str.slice(0, 200)}`);
}

async function chatCompletion(provider, messages, timeoutMs = 90000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${provider.base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify({ model: provider.model, messages, temperature: 0.1 }),
      signal: controller.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`API ${res.status}：${text.slice(0, 300)}`);
    }
    const data = await res.json();
    const content = data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content : '';
    return parseVerdictJson(content, data.usage || null);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { pickProvider, chatCompletion, PROVIDER_DEFS };

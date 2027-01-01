'use strict';

/**
 * ACmath Rating 计算引擎（0 分起步 · 动态人数对称 Elo-Performance 模型）
 *
 * 核心机制：
 * 1. 0 分起步（参考 Codeforces 2020+ / AtCoder 新手爬坡机制）：
 *    - 新账户展示 Rating 与历史最高均从 0 开始，内部真实实力分（internalRating）初始化为 1500；
 *    - 前 5 场 Rated 比赛展示偏移量平滑衰减：[1500, 900, 500, 250, 100, 0]，第 5 场起与内部 Elo 完全重合；
 *    - 这样新用户从 0 稳步攀升（不出现负分或半数人卡在 0 分），且对阵老手时胜率评估准确无失真。
 * 2. 动态人数自适应（按本场实际参赛人数 N 动态计算，不写死固定人数）：
 *    - 胜率 P(A > B) = 1 / (1 + 10^((R_B - R_A) / 400))，期望名次 seed_i(R) 遍历本场实际 N 位选手；
 *    - 对称平滑目标名次 target_i = 1 + (actualRank_i - 0.5) * (N - 1) / N；
 *    - 人数置信因子 scale(N) = sqrt((N - 1) / (N - 1 + 15))，小规模比赛波动克制、大规模比赛充分区分；
 *    - 单场表现差软限幅同样随 N 动态伸缩：min(850, 350 + 220 * log10(max(2, N)))。
 * 3. 并列公平：同解题数且同罚时选手取组内平均名次。
 * 4. 动态 K 系数（新手 0.32 → 中期 0.26 → 老手 0.20）+ 全局零和校准（防止内部 Elo 长期通胀/通缩）。
 */

const INITIAL_DISPLAY_RATING = 0;
const INITIAL_INTERNAL_RATING = 1500;
const MIN_INTERNAL_RATING = 100;
const MIN_DISPLAY_RATING = 0;

// 按已参加 Rated 场次衰减的展示偏移量（0 场 -> 0 分起步，5 场后完全收敛至真实 Elo）
const DISPLAY_OFFSETS = [1500, 900, 500, 250, 100, 0];

const RATING_COLORS = [
  { min: 2400, key: 'grandmaster' },
  { min: 2100, key: 'master' },
  { min: 1900, key: 'cm' },
  { min: 1600, key: 'expert' },
  { min: 1400, key: 'specialist' },
  { min: 1200, key: 'pupil' },
  { min: -Infinity, key: 'newbie' }
];

function displayOffsetFor(ratedContests) {
  const k = Math.max(0, Math.floor(Number(ratedContests) || 0));
  if (k >= DISPLAY_OFFSETS.length) return 0;
  return DISPLAY_OFFSETS[k];
}

function toDisplayRating(internalRating, ratedContests) {
  if (!ratedContests || ratedContests <= 0) return INITIAL_DISPLAY_RATING;
  const base = Number.isFinite(internalRating) ? Math.round(internalRating) : INITIAL_INTERNAL_RATING;
  return Math.max(MIN_DISPLAY_RATING, base - displayOffsetFor(ratedContests));
}

function getRatingColorKey(rating, ratedContests = 0) {
  if (!ratedContests || ratedContests <= 0) return 'unrated';
  const r = Number.isFinite(Number(rating)) ? Number(rating) : INITIAL_DISPLAY_RATING;
  for (const c of RATING_COLORS) {
    if (r >= c.min) return c.key;
  }
  return 'newbie';
}

function winProbability(ra, rb) {
  return 1 / (1 + Math.pow(10, (rb - ra) / 400));
}

function calcSeed(internalRatings, selfIdx, candidateRating) {
  let seed = 1;
  for (let j = 0; j < internalRatings.length; j++) {
    if (j === selfIdx) continue;
    seed += winProbability(internalRatings[j], candidateRating);
  }
  return seed;
}

function ratingForRank(internalRatings, selfIdx, targetRank) {
  let lo = -500;
  let hi = 5000;
  for (let iter = 0; iter < 50; iter++) {
    const mid = (lo + hi) / 2;
    if (calcSeed(internalRatings, selfIdx, mid) < targetRank) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return (lo + hi) / 2;
}

function kFactorFor(ratedContests) {
  const n = Number(ratedContests) || 0;
  if (n <= 0) return 0.32;
  if (n <= 2) return 0.26;
  return 0.20;
}

// 随本场实际参赛人数 N 动态伸缩的置信系数与单场表现差软限幅
function participantConfidenceScale(n) {
  if (n <= 1) return 0;
  return Math.sqrt((n - 1) / (n - 1 + 15));
}

function maxPerfDiffFor(n) {
  return Math.min(850, 350 + 220 * Math.log10(Math.max(2, n)));
}

/**
 * 计算预期排名（按当前展示 Rating 从高到低排序，同分采用标准竞赛排名 1, 2, 2, 4）
 * @param {Array<{ id: any, rating: number, internalRating?: number }>} items
 * @returns {Map<any, { expectedRank: number, expectedSeed: number }>}
 */
function computeExpectedRanks(items) {
  const result = new Map();
  if (!items || !items.length) return result;
  const displayRatings = items.map(x => Number.isFinite(x.rating) ? x.rating : INITIAL_DISPLAY_RATING);
  const internalRatings = items.map(x => Number.isFinite(x.internalRating) ? x.internalRating : INITIAL_INTERNAL_RATING);

  const sortedIdx = items.map((_, i) => i).sort((a, b) => displayRatings[b] - displayRatings[a]);
  const compRank = new Array(items.length);
  for (let pos = 0; pos < sortedIdx.length; pos++) {
    const idx = sortedIdx[pos];
    if (pos > 0 && displayRatings[idx] === displayRatings[sortedIdx[pos - 1]]) {
      compRank[idx] = compRank[sortedIdx[pos - 1]];
    } else {
      compRank[idx] = pos + 1;
    }
  }

  for (let i = 0; i < items.length; i++) {
    const seed = items.length > 1 ? calcSeed(internalRatings, i, internalRatings[i]) : 1;
    result.set(items[i].id, {
      expectedRank: compRank[i],
      expectedSeed: Math.round(seed * 10) / 10
    });
  }
  return result;
}

/**
 * 按本场实际参赛人数 N 动态计算整场比赛的 Rating 变化
 * @param {Array<{ accountId: number, userId: number, username: string, rating: number, internalRating?: number, ratedContests?: number, solved: number, penalty: number }>} participants
 *        需已按最终成绩从高到低排序
 */
function calculateContestRatings(participants) {
  const n = participants ? participants.length : 0;
  if (n === 0) return [];

  const oldDisplays = participants.map(p => Number.isFinite(p.rating) ? Math.round(p.rating) : INITIAL_DISPLAY_RATING);
  const oldInternals = participants.map(p => Number.isFinite(p.internalRating) ? Math.round(p.internalRating) : INITIAL_INTERNAL_RATING);
  const expMap = computeExpectedRanks(participants.map((p, idx) => ({
    id: idx,
    rating: oldDisplays[idx],
    internalRating: oldInternals[idx]
  })));

  // 按 (solved, penalty) 划分并列组：展示名次取组首，算法名次取组内平均名次
  const displayRank = new Array(n);
  const effectiveRank = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (
      j < n &&
      participants[j].solved === participants[i].solved &&
      Math.abs((participants[j].penalty || 0) - (participants[i].penalty || 0)) < 1e-6
    ) {
      j++;
    }
    const first = i + 1;
    const last = j;
    const avg = (first + last) / 2;
    for (let k = i; k < j; k++) {
      displayRank[k] = first;
      effectiveRank[k] = avg;
    }
    i = j;
  }

  // 仅 1 人参赛时无法进行相对评估：内部实力不变，展示分按参赛场次平滑更新
  if (n === 1) {
    const p = participants[0];
    const nextCount = (p.ratedContests || 0) + 1;
    const newInternal = oldInternals[0];
    const newDisplay = toDisplayRating(newInternal, nextCount);
    return [{
      accountId: p.accountId,
      userId: p.userId,
      rank: 1,
      expectedRank: 1,
      solved: p.solved || 0,
      penalty: p.penalty || 0,
      performance: newInternal,
      oldRating: oldDisplays[0],
      newRating: newDisplay,
      delta: newDisplay - oldDisplays[0],
      oldInternalRating: oldInternals[0],
      newInternalRating: newInternal
    }];
  }

  const confScale = participantConfidenceScale(n);
  const maxDiff = maxPerfDiffFor(n);
  const performances = new Array(n);
  const rawDeltas = new Array(n);
  let sumRaw = 0;

  for (let idx = 0; idx < n; idx++) {
    const targetRank = 1 + (effectiveRank[idx] - 0.5) * (n - 1) / n;
    const perf = ratingForRank(oldInternals, idx, targetRank);
    performances[idx] = Math.max(MIN_INTERNAL_RATING, Math.round(perf));

    const k = kFactorFor(participants[idx].ratedContests) * confScale;
    const diff = Math.max(-maxDiff, Math.min(maxDiff, perf - oldInternals[idx]));
    const d = Math.round(diff * k);
    rawDeltas[idx] = d;
    sumRaw += d;
  }

  // 内部 Elo 全局零和校准（消除长期通胀与通缩）
  const shift = -Math.round(sumRaw / n);

  return participants.map((p, idx) => {
    const oldInternal = oldInternals[idx];
    const newInternal = Math.max(MIN_INTERNAL_RATING, oldInternal + rawDeltas[idx] + shift);
    const nextCount = (p.ratedContests || 0) + 1;
    const oldDisplay = oldDisplays[idx];
    const newDisplay = toDisplayRating(newInternal, nextCount);
    return {
      accountId: p.accountId,
      userId: p.userId,
      rank: displayRank[idx],
      expectedRank: expMap.get(idx).expectedRank,
      solved: p.solved || 0,
      penalty: p.penalty || 0,
      performance: performances[idx],
      oldRating: oldDisplay,
      newRating: newDisplay,
      delta: newDisplay - oldDisplay,
      oldInternalRating: oldInternal,
      newInternalRating: newInternal
    };
  });
}

module.exports = {
  INITIAL_DISPLAY_RATING,
  INITIAL_INTERNAL_RATING,
  DEFAULT_RATING: INITIAL_DISPLAY_RATING,
  DISPLAY_OFFSETS,
  RATING_COLORS,
  toDisplayRating,
  getRatingColorKey,
  computeExpectedRanks,
  calculateContestRatings
};

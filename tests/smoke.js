'use strict';
/**
 * 端到端冒烟测试（需服务器已启动；建议使用 mock 判题与 mock 邮件模式）
 * 用法：node tests/smoke.js [http://localhost:3000]
 * 覆盖：管理员登录/建赛/传题、个人账户邮箱验证码注册/登录/单会话互踢/找回密码、
 *       赛前自主报名与取消报名、赛中报名截止与未报名观战权限、文本与多图提交及冷却、
 *       AI 判题与 ICPC 罚时计分、实时排行榜推送、手动判定/重判、全站账户改名/禁用/删除、
 *       次管理员分级权限与即时吊销、赛后解锁评语与公开查看他人提交。
 */
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');

const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const SUF = Date.now().toString(36).slice(-5); // 保证可重复运行
const U1 = 'SmokeA' + SUF, U2 = 'SmokeB' + SUF, U3 = 'SmokeC' + SUF, U4 = 'SmokeD' + SUF;
const E1 = `smokea_${SUF}@test.local`;
const E2 = `smokeb_${SUF}@test.local`;
const E3 = `smokec_${SUF}@test.local`;
const E4 = `smoked_${SUF}@test.local`;

// 管理员密码：.env 的 ADMIN_PASSWORD 优先，其次 data/admin-password.txt（自动生成模式），最后测试兜底值
try { process.loadEnvFile(path.join(__dirname, '..', '.env')); } catch { /* CI 无 .env */ }
let ADMIN_PWD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PWD) {
  try { ADMIN_PWD = fs.readFileSync(path.join(__dirname, '..', 'data', 'admin-password.txt'), 'utf8').trim(); } catch { /* 忽略 */ }
}
if (!ADMIN_PWD) ADMIN_PWD = 'LOVEACmath';
let passed = 0, failed = 0;
const fails = [];

function ok(cond, name) {
  if (cond) { passed++; console.log('  ✔', name); }
  else { failed++; fails.push(name); console.log('  ✘', name); }
}

async function api(method, url, body, token, isForm) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  let payload;
  if (isForm) payload = body;
  else if (body != null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(BASE + url, { method, headers, body: payload });
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, data, raw: res };
}

const FIXTURE_ANSWER = path.join(__dirname, 'fixtures', 'answer.jpg');
const FIXTURE_STMT = path.join(__dirname, 'fixtures', 'statement.jpg');

function fileForm(problemId, filePath, field = 'image') {
  const form = new FormData();
  form.append('problem_id', String(problemId));
  form.append(field, new Blob([fs.readFileSync(filePath)]), 'answer.jpg');
  return form;
}

async function registerAccount(email, username, password) {
  const send = await api('POST', '/api/auth/send-code', { email, purpose: 'register' });
  if (send.status !== 200 || !send.data || !send.data.debug_code) {
    throw new Error(`无法获取 mock 验证码（请确认服务端处于 mock 邮件模式）：${send.status} ${JSON.stringify(send.data)}`);
  }
  const reg = await api('POST', '/api/auth/register', {
    email,
    code: send.data.debug_code,
    username,
    password
  });
  return { send, reg };
}

(async () => {
  console.log('== ACmath 冒烟测试 ==');

  // 1. 管理员登录与建赛（先创建为未开始状态，用于测试自主报名）
  console.log('[1] 管理员、比赛与题目');
  let r = await api('POST', '/api/admin/login', { password: ADMIN_PWD });
  ok(r.status === 200 && r.data.token && r.data.admin_type === 'primary' && r.data.is_primary === true, '主管理员登录成功');
  const admin = r.data.token;
  r = await api('GET', '/api/admin/me', null, admin);
  ok(r.status === 200 && r.data.admin_type === 'primary' && r.data.is_primary === true, '主管理员身份接口正确');
  r = await api('POST', '/api/admin/login', { password: 'wrong' });
  ok(r.status === 403, '错误管理员密码被拒绝');

  const now = Date.now();
  r = await api('POST', '/api/admin/contests', {
    name: '非法人数限制赛',
    start_time: now + 60 * 60000,
    end_time: now + 120 * 60000,
    max_participants: -5
  }, admin);
  ok(r.status === 400, '非法人数限制（负数）被拒绝');

  r = await api('POST', '/api/admin/contests', {
    name: '冒烟测试赛' + SUF,
    author: '出题组' + SUF,
    start_time: now + 60 * 60000,
    end_time: now + 120 * 60000,
    max_participants: 2,
    is_rated: true
  }, admin);
  ok(r.status === 200 && r.data.id && r.data.max_participants === 2 && r.data.is_rated === true && r.data.author === '出题组' + SUF, '创建未开始 Rated 比赛（带人数限制 2 人与出题人）');
  const cid = r.data.id;

  // 旧版生成选手密码接口已下线
  r = await api('POST', '/api/admin/users/generate', { contest_id: cid, count: 1, length: 8 }, admin);
  ok(r.status === 404, '旧版随机选手密码生成接口已移除（404）');

  // 添加题目：A 选择题（标准答案 B）、B 大题（带题面图片与标准答案图片）
  r = await api('POST', '/api/admin/problems', { contest_id: cid, type: 'choice', title: '单选题', answer_text: 'B' }, admin);
  ok(r.status === 200 && r.data.letter === 'A', '添加选择题 A');
  const choiceId = r.data.id;

  const stmtForm = new FormData();
  stmtForm.append('contest_id', String(cid));
  stmtForm.append('type', 'proof');
  stmtForm.append('title', '证明题');
  stmtForm.append('rubric', '评分要点：步骤完整，结果正确');
  stmtForm.append('statement_image', new Blob([fs.readFileSync(FIXTURE_STMT)]), 'statement.jpg');
  stmtForm.append('answer_image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'answer-key.jpg');
  r = await api('POST', '/api/admin/problems', stmtForm, admin, true);
  ok(r.status === 200 && r.data.letter === 'B' && !!r.data.answer_image, '添加大题 B（含题面图片与标准答案图片）');
  const proofId = r.data.id;
  const proofStmtImg = r.data.statement_image;
  const proofAnsImg = r.data.answer_image;

  const adminAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}?token=${admin}`);
  const noAuthAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}`);
  ok(adminAnsRes.status === 200 && noAuthAnsRes.status === 401, '标准答案图片仅管理员可访问（未授权 401）');

  const upcomingStmtGuest = await fetch(`${BASE}/api/files/statements/${proofStmtImg}`);
  const upcomingStmtAdmin = await fetch(`${BASE}/api/files/statements/${proofStmtImg}?token=${admin}`);
  ok(upcomingStmtGuest.status === 401 && upcomingStmtAdmin.status === 200, '未开始比赛题面图仅管理员可看（游客 401）');

  // 2. 个人账户注册（邮箱验证码）、登录、单会话互踢与找回密码
  console.log('[2] 个人账户注册、登录、单会话与重置密码');
  r = await api('POST', '/api/auth/send-code', { email: 'not-an-email', purpose: 'register' });
  ok(r.status === 400, '无效邮箱发送验证码被拒绝');

  r = await api('POST', '/api/auth/send-code', { email: E1, purpose: 'register' });
  ok(r.status === 200 && r.data.mock === true && /^\d{6}$/.test(r.data.debug_code), '发送注册邮箱验证码成功（mock 模式返回 6 位码）');
  const code1 = r.data.debug_code;

  r = await api('POST', '/api/auth/send-code', { email: E1, purpose: 'register' });
  ok(r.status === 429 && r.data.retry_after_sec >= 1, '同邮箱短时间内重复发送验证码被限流（429）');

  r = await api('POST', '/api/auth/register', { email: E1, code: '000000', username: U1, password: 'Password1' });
  ok(r.status === 400, '错误邮箱验证码注册被拒绝');

  r = await api('POST', '/api/auth/register', { email: E1, code: code1, username: U1, password: 'Password1' });
  ok(r.status === 200 && r.data.token && r.data.account && r.data.account.username === U1, `账户 1 注册成功（${U1}）`);
  const t1 = r.data.token;
  const aid1 = r.data.account.id;

  r = await api('GET', '/api/auth/me', null, t1);
  ok(r.status === 200 && r.data.email === E1 && r.data.username === U1 && r.data.rating === 0 && r.data.max_rating === 0, '获取当前账户信息成功（新账号初始 Rating 为 0）');

  r = await api('POST', '/api/auth/send-code', { email: E1, purpose: 'register' });
  ok(r.status === 409, '已注册邮箱再次请求注册验证码被拒绝（409）');

  // 校验重名与超长用户名
  const sendDup = await api('POST', '/api/auth/send-code', { email: E2, purpose: 'register' });
  const code2 = sendDup.data.debug_code;
  r = await api('POST', '/api/auth/register', { email: E2, code: code2, username: U1, password: 'Password2' });
  ok(r.status === 409, '重复用户名注册被拒绝（409）');
  r = await api('POST', '/api/auth/register', { email: E2, code: code2, username: '超长'.repeat(11), password: 'Password2' });
  ok(r.status === 400, '超过 20 字符用户名被拒绝（400）');

  // 注册账户 2、3、4（校验失败未消耗验证码，code2 仍可直接用于 E2 注册）
  r = await api('POST', '/api/auth/register', { email: E2, code: code2, username: U2, password: 'Password2' });
  ok(r.status === 200 && r.data.token, `账户 2 注册成功（${U2}）`);
  const t2 = r.data.token;
  const aid2 = r.data.account.id;

  const acc3 = await registerAccount(E3, U3, 'Password3');
  ok(acc3.reg.status === 200 && acc3.reg.data.token, `账户 3 注册成功（${U3}）`);
  const t3 = acc3.reg.data.token;
  const aid3 = acc3.reg.data.account.id;

  const acc4 = await registerAccount(E4, U4, 'Password4');
  ok(acc4.reg.status === 200 && acc4.reg.data.token, `账户 4 注册成功（${U4}，用于观战测试）`);
  let t4 = acc4.reg.data.token;
  const aid4 = acc4.reg.data.account.id;

  // 登录（邮箱 & 用户名）+ 单会话互踢（含实时 Socket 踢下线）
  r = await api('POST', '/api/auth/login', { identifier: E3, password: 'wrong' });
  ok(r.status === 403, '错误密码登录被拒绝');

  const sock3 = io(BASE, { auth: { token: t3, contest_id: cid }, transports: ['websocket'] });
  let kickedReason = '';
  sock3.on('account-kicked', d => { kickedReason = (d && d.reason) || 'kicked'; });
  await new Promise(res => { sock3.on('connect', res); setTimeout(res, 3000); });
  ok(sock3.connected, '账户 3 实时连接建立成功');

  r = await api('POST', '/api/auth/login', { identifier: U3, password: 'Password3' });
  ok(r.status === 200 && r.data.token, '支持使用用户名登录');
  const t3b = r.data.token;
  await new Promise(res => setTimeout(res, 350));
  ok(!!kickedReason && !sock3.connected, '同一账户再次登录后旧 Socket 收到互踢通知并断开');
  sock3.close();

  r = await api('GET', '/api/auth/me', null, t3);
  ok(r.status === 401 && /其他设备/.test(r.data.error), '旧会话令牌调用接口立即失效');
  r = await api('GET', '/api/auth/me', null, t3b);
  ok(r.status === 200, '新会话令牌可正常使用');

  // 找回密码（邮箱验证码重置）
  r = await api('POST', '/api/auth/send-code', { email: E3, purpose: 'reset' });
  ok(r.status === 200 && /^\d{6}$/.test(r.data.debug_code), '发送找回密码验证码成功');
  r = await api('POST', '/api/auth/reset-password', { email: E3, code: r.data.debug_code, new_password: 'NewPassword3' });
  ok(r.status === 200, '重置密码成功');
  r = await api('GET', '/api/auth/me', null, t3b);
  ok(r.status === 401, '重置密码后原令牌失效');
  r = await api('POST', '/api/auth/login', { identifier: E3, password: 'Password3' });
  ok(r.status === 403, '重置密码后旧密码无法登录');
  r = await api('POST', '/api/auth/login', { identifier: E3, password: 'NewPassword3' });
  ok(r.status === 200 && r.data.token, '重置密码后使用新密码与邮箱登录成功');
  const t3c = r.data.token;

  // 3. 赛前自主报名 / 人数限制 / 取消报名 / 开赛后报名截止与观战权限
  console.log('[3] 赛前自主报名、人数限制与赛中观战权限');
  r = await api('GET', '/api/contests', null, t1);
  const cRow0 = (r.data || []).find(c => c.id === cid);
  ok(
    cRow0 && cRow0.status === 'upcoming' && cRow0.registered === false &&
    cRow0.max_participants === 2 && cRow0.is_full === false,
    '比赛列表正确展示未开始、未报名与人数上限（2 人）'
  );

  r = await api('POST', `/api/contests/${cid}/register`, null, t1);
  ok(r.status === 200 && r.data.registered === true, '账户 1 赛前自主报名成功');
  r = await api('DELETE', `/api/contests/${cid}/register`, null, t1);
  ok(r.status === 200 && r.data.registered === false, '账户 1 赛前取消报名成功');
  r = await api('POST', `/api/contests/${cid}/register`, null, t1);
  ok(r.status === 200 && r.data.registered === true, '账户 1 重新报名成功');
  const r2 = await api('POST', `/api/contests/${cid}/register`, null, t2);
  ok(r2.status === 200 && r2.data.registered === true, '账户 2 报名成功（达到 2 人上限）');

  // 满员校验与名额释放
  const r1Again = await api('POST', `/api/contests/${cid}/register`, null, t1);
  ok(r1Again.status === 200 && r1Again.data.already === true, '满员时已报名用户重复调用保持幂等');
  const r3Full = await api('POST', `/api/contests/${cid}/register`, null, t3c);
  ok(r3Full.status === 409 && r3Full.data.full === true && /人数已满/.test(r3Full.data.error), '超出比赛人数上限时拒绝报名（409）');
  const cFull = await api('GET', `/api/contests/${cid}`, null, t3c);
  ok(cFull.status === 200 && cFull.data.contest.is_full === true && cFull.data.contest.max_participants === 2, '比赛详情接口正确标记名额已满');

  // 取消报名释放名额，随后管理员调高上限后继续报名
  await api('DELETE', `/api/contests/${cid}/register`, null, t2);
  const r3AfterFree = await api('POST', `/api/contests/${cid}/register`, null, t3c);
  ok(r3AfterFree.status === 200 && r3AfterFree.data.registered === true, '有人取消报名后空出名额，账户 3 报名成功');
  const rExpand = await api('PUT', `/api/admin/contests/${cid}`, { max_participants: 3 }, admin);
  ok(rExpand.status === 200 && rExpand.data.max_participants === 3, '管理员可将比赛人数上限调整为 3 人');
  const r2Rejoin = await api('POST', `/api/contests/${cid}/register`, null, t2);
  ok(r2Rejoin.status === 200 && r2Rejoin.data.registered === true, '调高上限后账户 2 再次报名成功（账户 4 保持未报名）');

  // 未开始阶段隐藏题目、禁止提交、禁止非管理员看题面图；排行榜展示预期排名
  r = await api('GET', `/api/contests/${cid}`, null, t1);
  ok(r.status === 200 && r.data.registered === true && r.data.can_submit === false && r.data.problems.length === 0 && r.data.contest.is_rated === true, '比赛未开始时不暴露题目且标记 Rated');
  const upcomingSb = await api('GET', `/api/contests/${cid}/scoreboard`);
  ok(
    upcomingSb.status === 200 && upcomingSb.data.rows.length === 3 &&
    upcomingSb.data.rows.every(row => typeof row.expectedRank === 'number' && row.expectedRank >= 1),
    '赛前排行榜正确展示报名选手与预期排名'
  );
  const settleBeforeEnd = await api('POST', `/api/admin/contests/${cid}/settle-rating`, {}, admin);
  ok(settleBeforeEnd.status === 400, '比赛未结束时拒绝结算 Rating');
  const upcomingStmtAcct = await fetch(`${BASE}/api/files/statements/${proofStmtImg}?token=${t1}`);
  ok(upcomingStmtAcct.status === 403, '比赛未开始时已报名选手亦不可访问题面图片（403）');
  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t1);
  ok(r.status === 403 && /尚未开始/.test(r.data.error), '比赛未开始不能提交');

  // 将比赛调整为进行中
  r = await api('PUT', `/api/admin/contests/${cid}`, { start_time: now - 5 * 60000, end_time: now + 60 * 60000 }, admin);
  ok(r.status === 200, '比赛切换为进行中状态');

  // 比赛开始后报名截止 & 禁止取消报名
  r = await api('POST', `/api/contests/${cid}/register`, null, t4);
  ok(r.status === 403 && /已截止|已开始/.test(r.data.error), '比赛开始后拒绝未报名用户补报名（403）');
  r = await api('DELETE', `/api/contests/${cid}/register`, null, t1);
  ok(r.status === 403, '比赛开始后拒绝取消报名（403）');

  // 未报名用户（U4）与未登录游客观战：可看题目、题面图与实时榜单，禁止提交
  const specAcct = await api('GET', `/api/contests/${cid}`, null, t4);
  const specGuest = await api('GET', `/api/contests/${cid}`);
  ok(
    specAcct.status === 200 && specAcct.data.registered === false && specAcct.data.can_submit === false &&
    specAcct.data.problems.length === 2 &&
    specAcct.data.problems.every(p => !('answer_text' in p) && !('answer_image' in p) && !('rubric' in p)),
    '赛中未报名登录用户可观战浏览题目且不泄露标准答案'
  );
  ok(
    specGuest.status === 200 && specGuest.data.account === null && specGuest.data.registered === false &&
    specGuest.data.can_submit === false && specGuest.data.problems.length === 2,
    '赛中未登录游客可观战浏览题目'
  );
  const runningStmtGuest = await fetch(`${BASE}/api/files/statements/${proofStmtImg}`);
  ok(runningStmtGuest.status === 200, '赛中题面图片开放观战浏览（200）');
  const runningSbGuest = await api('GET', `/api/contests/${cid}/scoreboard`);
  ok(runningSbGuest.status === 200 && Array.isArray(runningSbGuest.data.rows) && runningSbGuest.data.rows.length === 3, '赛中游客可查看实时排行榜');

  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t4);
  ok(r.status === 403 && /未报名/.test(r.data.error), '未报名用户在赛中提交被严格拒绝（403）');
  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' });
  ok(r.status === 401, '未登录游客提交被拒绝（401）');
  r = await api('GET', `/api/contests/${cid}/submissions/mine`, null, t4);
  ok(r.status === 200 && Array.isArray(r.data) && r.data.length === 0, '未报名用户查询个人提交记录返回空数组');
  r = await api('GET', `/api/public/contests/${cid}/submissions`);
  ok(r.status === 403, '赛中拒绝公开查看他人提交');

  // 赛中管理员可预先上传题解 PDF，但赛前/赛中对选手与游客严格保密
  const samplePdfBuf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
  const badEdForm = new FormData();
  badEdForm.append('editorial', new Blob([Buffer.from('not a pdf')], { type: 'application/pdf' }), 'fake.pdf');
  r = await api('POST', `/api/admin/contests/${cid}/editorial`, badEdForm, admin, true);
  ok(r.status === 400 && /PDF/.test(r.data.error), '题解上传拒绝非 PDF 伪造文件（400）');

  const edForm = new FormData();
  edForm.append('editorial', new Blob([samplePdfBuf], { type: 'application/pdf' }), '官方题解.pdf');
  r = await api('POST', `/api/admin/contests/${cid}/editorial`, edForm, admin, true);
  ok(r.status === 200 && r.data.has_editorial === true && r.data.editorial_name === '官方题解.pdf', '管理员赛中可预先上传 PDF 题解');

  const runningEdMeta = await api('GET', `/api/contests/${cid}`, null, t1);
  const runningList = await api('GET', '/api/contests');
  const runningListItem = (runningList.data || []).find(c => c.id === cid);
  ok(
    runningEdMeta.status === 200 && runningEdMeta.data.contest.has_editorial === false &&
    runningListItem && runningListItem.has_editorial === false,
    '比赛未结束时不向选手或首页列表泄露题解信息'
  );
  const runningEdUser = await fetch(`${BASE}/api/contests/${cid}/editorial?token=${t1}`);
  const runningEdGuest = await fetch(`${BASE}/api/contests/${cid}/editorial`);
  const runningEdAdmin = await fetch(`${BASE}/api/contests/${cid}/editorial?token=${admin}`);
  ok(
    runningEdUser.status === 403 && runningEdGuest.status === 401 &&
    runningEdAdmin.status === 200 && /application\/pdf/i.test(runningEdAdmin.headers.get('content-type') || ''),
    '比赛未结束时选手（403）与游客（401）不可读取题解 PDF，管理员可预览（200）'
  );

  // 4. 提交、冷却、AI 判题与实时推送（含游客观战 Socket）
  console.log('[4] 提交、冷却、判题与实时推送');
  const s1 = io(BASE, { auth: { token: t1, contest_id: cid }, transports: ['websocket'] });
  const s2 = io(BASE, { auth: { token: t2, contest_id: cid }, transports: ['websocket'] });
  const sGuest = io(BASE, { auth: { token: '', contest_id: cid }, transports: ['websocket'] });
  const boardEvents = [];
  const guestBoardEvents = [];
  const judgedEvents = [];
  s1.on('scoreboard', sb => boardEvents.push(sb));
  s1.on('judged', j => judgedEvents.push(j));
  sGuest.on('scoreboard', sb => guestBoardEvents.push(sb));
  await Promise.all([
    new Promise(res => { s1.on('connect', res); setTimeout(res, 3000); }),
    new Promise(res => { sGuest.on('connect', res); setTimeout(res, 3000); })
  ]);
  ok(s1.connected && sGuest.connected, '选手与游客观战 Socket 均连接成功');

  const cInfo1 = (await api('GET', `/api/contests/${cid}`, null, t1)).data;
  const cooldownMs = Math.round(((cInfo1.contest && cInfo1.contest.submit_cooldown_sec) || 0) * 1000);
  const lastSubMap = new Map();
  const waitCooldown = async key => {
    if (cooldownMs <= 0) return;
    const prev = lastSubMap.get(key) || 0;
    const wait = prev ? (prev + cooldownMs + 150 - Date.now()) : 0;
    if (wait > 0) await new Promise(res => setTimeout(res, wait));
  };
  const markSub = key => lastSubMap.set(key, Date.now());

  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'A' }, t1);
  ok(r.status === 200, '选手 1 首次提交成功');
  markSub('t1');

  if (cooldownMs > 0) {
    const rapid = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t1);
    ok(
      rapid.status === 429 && /秒后再试/.test((rapid.data && rapid.data.error) || '') && (rapid.data && rapid.data.retry_after_sec >= 1),
      `提交间隔冷却生效（${Math.round(cooldownMs / 1000)} 秒内重复提交返回 429）`
    );
  }

  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t2);
  ok(r.status === 200, '不同选手提交互不影响（选手 2 提交成功）');
  markSub('t2');

  await waitCooldown('t1');
  r = await api('POST', '/api/submissions', fileForm(proofId, FIXTURE_ANSWER), t1, true);
  ok(r.status === 200, '冷却结束后选手 1 提交大题成功');
  markSub('t1');

  await waitCooldown('t2');
  await new Promise(res => setTimeout(res, 120)); // 确保大题一血归选手 1
  r = await api('POST', '/api/submissions', fileForm(proofId, FIXTURE_ANSWER), t2, true);
  ok(r.status === 200, '冷却结束后选手 2 提交大题成功');
  markSub('t2');

  await waitCooldown('t1');
  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t1);
  ok(r.status === 200, '选手 1 再次提交选择题通过');
  markSub('t1');

  await new Promise(res => setTimeout(res, 2500));
  ok(judgedEvents.length >= 3, `选手 1 收到判题完成推送（${judgedEvents.length} 条）`);
  ok(boardEvents.length >= 1 && guestBoardEvents.length >= 1, `选手与观战游客均收到实时榜单推送（${boardEvents.length}/${guestBoardEvents.length}）`);

  // 5. ICPC 计分与排序
  console.log('[5] ICPC 计分、判题中心与文件隔离');
  r = await api('GET', `/api/contests/${cid}/scoreboard`, null, t1);
  ok(r.status === 200, '获取排行榜');
  const sb = r.data;
  const rowA = sb.rows.find(x => x.username === U1);
  const rowB = sb.rows.find(x => x.username === U2);
  ok(rowA && rowB, '两名选手均在榜单');
  ok(rowA.solved === 2 && rowB.solved === 2, '两人均解出 2 题');
  ok(rowA.rank === 2 && rowB.rank === 1, `排序正确：${U2} 第一（题数相同比罚时）`);
  ok(rowA.per[proofId] && rowA.per[proofId].solved, '大题判 AC');
  ok(sb.firstBlood[proofId] === rowA.userId, `大题一血属于 ${U1}`);
  ok(rowA.per[choiceId].wrongs === 1 && rowB.per[choiceId].wrongs === 0, '错误次数统计正确');
  ok(rowA.penalty - rowB.penalty >= 19.5, `罚时差 ≈ 20 分钟（实际 ${(rowA.penalty - rowB.penalty).toFixed(2)}）`);

  // 赛时选手提交记录不暴露 judge_reason
  r = await api('GET', `/api/contests/${cid}/submissions/mine`, null, t1);
  ok(r.status === 200 && r.data.length === 3, '我的提交记录 3 条');
  ok(r.data.every(s => !('judge_reason' in s)), '赛时选手端不返回判题理由');

  // 管理员查看判题理由 + 手动改判 + 重判
  r = await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin);
  ok(r.status === 200 && r.data.length === 5, '管理员可见全部 5 条提交');
  const waSub = r.data.find(s => s.verdict === 'WA');
  ok(waSub && waSub.judge_reason && waSub.judge_reason.includes('mock'), 'WA 提交带有判题理由');
  const prevJudgedCount = judgedEvents.length;
  r = await api('POST', `/api/admin/submissions/${waSub.id}/judge`, { verdict: 'AC' }, admin);
  ok(r.status === 200, '管理员手动改判 AC');
  await new Promise(res => setTimeout(res, 600));
  ok(judgedEvents.length > prevJudgedCount, '手动改判后选手端收到实时 judged 通知');
  r = await api('GET', `/api/contests/${cid}/scoreboard`, null, t1);
  const rowA2 = r.data.rows.find(x => x.username === U1);
  ok(rowA2.per[choiceId].wrongs === 0 && rowA2.penalty < rowA.penalty, '改判后罚时重算（错数清零）');

  const someSub = (await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin)).data[0];
  r = await api('POST', `/api/admin/submissions/${someSub.id}/rejudge`, {}, admin);
  ok(r.status === 200, '重新 AI 判题已受理');
  await new Promise(res => setTimeout(res, 1000));

  // 提交图片权限隔离（赛中仅本人与管理员可见）
  r = await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin);
  const imgSub = r.data.find(s => s.answer_image && s.user_id === rowA.userId);
  ok(!!imgSub, '定位到选手 1 的图片提交');
  const ownImg = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t1}`);
  const crossImg = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t2}`);
  const specImg = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t4}`);
  const guestImg = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}`);
  ok(ownImg.status === 200 && crossImg.status === 403 && specImg.status === 403 && guestImg.status === 401, '赛中提交图片权限隔离正确（本人 200，他人/观战者 403，游客 401）');

  // 确认 PDF / ZIP 接口已移除
  const adminPdfRes = await fetch(`${BASE}/api/admin/export/${rowA.userId}/report.pdf?token=${admin}`);
  const adminZipRes = await fetch(`${BASE}/api/admin/export/contest/${cid}/reports.zip?token=${admin}`);
  const minePdfRes = await fetch(`${BASE}/api/report/mine.pdf?token=${t1}`);
  ok(adminPdfRes.status === 404 && adminZipRes.status === 404 && minePdfRes.status === 404, 'PDF / ZIP 导出接口均已移除（404）');

  // 6. 填空题图片提交、选择题忽略大小写与多图提交
  console.log('[6] 填空题、多图提交与权限隔离');
  const blankForm = new FormData();
  blankForm.append('contest_id', String(cid));
  blankForm.append('type', 'blank');
  blankForm.append('title', '填空题C');
  blankForm.append('answer_text', '0.5');
  blankForm.append('rubric', '数学等价即可');
  blankForm.append('answer_image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'blank-key.jpg');
  r = await api('POST', '/api/admin/problems', blankForm, admin, true);
  ok(r.status === 200 && r.data.letter === 'C' && !!r.data.answer_image, '添加填空题 C（含标准答案图片）');
  const blankId = r.data.id;
  const blankAnsImg = r.data.answer_image;

  const contestantAnsRes = await fetch(`${BASE}/api/admin/files/answers/${blankAnsImg}?token=${t1}`);
  ok(contestantAnsRes.status === 401, '选手无法访问标准答案图片接口');
  r = await api('PUT', `/api/admin/problems/${blankId}`, { clear_answer_image: true }, admin);
  ok(r.status === 200, '管理员可清除题目标准答案图片');
  const clearedAnsRes = await fetch(`${BASE}/api/admin/files/answers/${blankAnsImg}?token=${admin}`);
  ok(clearedAnsRes.status === 404, '清除后的标准答案图片不再可访问');

  r = await api('POST', '/api/submissions', { problem_id: blankId, answer_text: '0.5' }, t1);
  ok(r.status === 400 && /图片/.test(r.data.error), '填空题纯文本提交被拒绝（必须上传图片）');

  await waitCooldown('t1');
  r = await api('POST', '/api/submissions', fileForm(blankId, FIXTURE_ANSWER), t1, true);
  ok(r.status === 200 && r.data.id, '填空题上传答案图片提交成功');
  markSub('t1');

  await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'b' }, t3c);
  markSub('t3c');
  await new Promise(res => setTimeout(res, 1200));

  r = await api('GET', `/api/admin/submissions?contest_id=${cid}&problem_id=${blankId}`, null, admin);
  const blankSub = (r.data || [])[0];
  ok(blankSub && !!blankSub.answer_image && blankSub.verdict === 'AC', '填空题图片提交已保存并完成判题');
  r = await api('GET', `/api/admin/submissions?contest_id=${cid}&problem_id=${choiceId}`, null, admin);
  ok((r.data || []).some(s => s.answer_text === 'b' && s.verdict === 'AC'), '选择题本地比对忽略大小写（b 判 AC）');

  // 多图提交（3 张）
  const multiForm = new FormData();
  multiForm.append('problem_id', String(proofId));
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'page1.jpg');
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_STMT)]), 'page2.jpg');
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'page3.jpg');
  await waitCooldown('t3c');
  r = await api('POST', '/api/submissions', multiForm, t3c, true);
  ok(r.status === 200 && r.data.id && r.data.image_count === 3, '单次上传 3 张图片提交成功');
  markSub('t3c');
  const multiSubId = r.data.id;
  await new Promise(res => setTimeout(res, 1200));

  r = await api('GET', `/api/contests/${cid}/submissions/mine`, null, t3c);
  const myMulti = (r.data || []).find(s => s.id === multiSubId);
  ok(
    myMulti && Array.isArray(myMulti.answer_images) && myMulti.answer_images.length === 3 &&
    myMulti.answer_image === myMulti.answer_images[0] && myMulti.verdict === 'AC',
    '多图提交返回完整 answer_images 数组并完成判题'
  );
  const mOwn2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${t3c}`);
  const mOther2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${t1}`);
  const mAdmin3 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[2]}?token=${admin}`);
  ok(mOwn2.status === 200 && mAdmin3.status === 200 && mOther2.status === 403, '多图提交中第 2/3 张图片权限隔离正确');

  const tooManyForm = new FormData();
  tooManyForm.append('problem_id', String(proofId));
  for (let i = 0; i < 7; i++) {
    tooManyForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), `over-${i}.jpg`);
  }
  r = await api('POST', '/api/submissions', tooManyForm, t3c, true);
  ok(r.status === 400 && /最多上传/.test(r.data.error), '超出单次最大图片张数时被拒绝');

  r = await api('DELETE', `/api/admin/submissions/${multiSubId}`, null, admin);
  ok(r.status === 200, '管理员删除多图提交');
  const mDel2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${admin}`);
  ok(mDel2.status === 404, '删除多图提交后其第 2 张图片不再可访问');

  // 7. 管理员本场选手 & 全站注册账户管理
  console.log('[7] 管理员本场选手与全站注册账户管理');
  r = await api('GET', `/api/admin/users?contest_id=${cid}`, null, admin);
  ok(
    r.status === 200 && r.data.length === 3 &&
    r.data.some(u => u.username === U1 && u.email === E1),
    '管理员查看本场已报名选手（含绑定邮箱与提交次数）'
  );
  r = await api('GET', `/api/admin/accounts?q=${encodeURIComponent(E4)}`, null, admin);
  ok(r.status === 200 && r.data.length === 1 && r.data[0].id === aid4, '管理员按邮箱搜索全站注册账户成功');

  // 改名并同步排行榜
  const renamedU1 = U1 + 'X';
  r = await api('PUT', `/api/admin/accounts/${aid1}`, { username: renamedU1 }, admin);
  ok(r.status === 200 && r.data.username === renamedU1, '管理员修改账户用户名成功');
  r = await api('GET', `/api/contests/${cid}/scoreboard`);
  ok(r.data.rows.some(x => x.username === renamedU1), '修改用户名后排行榜显示名同步更新');
  await api('PUT', `/api/admin/accounts/${aid1}`, { username: U1 }, admin);

  // 禁用 / 启用 / 删除账户
  const sock4 = io(BASE, { auth: { token: t4, contest_id: cid }, transports: ['websocket'] });
  let disabledKicked = false;
  sock4.on('account-kicked', () => { disabledKicked = true; });
  await new Promise(res => { sock4.on('connect', res); setTimeout(res, 3000); });
  r = await api('PUT', `/api/admin/accounts/${aid4}`, { disabled: true }, admin);
  ok(r.status === 200 && r.data.disabled === true, '管理员禁用账户成功');
  await new Promise(res => setTimeout(res, 350));
  ok(disabledKicked && !sock4.connected, '禁用账户后实时踢下线');
  sock4.close();
  r = await api('GET', '/api/auth/me', null, t4);
  ok(r.status === 401 && /禁用/.test(r.data.error), '禁用后原令牌立即失效');
  r = await api('POST', '/api/auth/login', { identifier: E4, password: 'Password4' });
  ok(r.status === 403 && /禁用/.test(r.data.error), '禁用后无法登录');

  r = await api('PUT', `/api/admin/accounts/${aid4}`, { disabled: false }, admin);
  ok(r.status === 200 && r.data.disabled === false, '管理员重新启用账户成功');
  r = await api('POST', '/api/auth/login', { identifier: E4, password: 'Password4' });
  ok(r.status === 200 && r.data.token, '重新启用后恢复登录');
  t4 = r.data.token;

  r = await api('DELETE', `/api/admin/accounts/${aid4}`, null, admin);
  ok(r.status === 200, '管理员删除账户成功');
  r = await api('GET', '/api/auth/me', null, t4);
  ok(r.status === 401, '删除账户后原令牌失效');

  // 8. 次管理员全流程
  console.log('[8] 次管理员全流程');
  r = await api('POST', '/api/admin/sub-admins/generate', { count: 2, length: 10, label: '助教' + SUF }, admin);
  ok(r.status === 200 && Array.isArray(r.data.created) && r.data.created.length === 2, '主管理员生成 2 个次管理员密码');
  const [sa1, sa2] = r.data.created;
  ok(/^[A-Za-z0-9]{10}$/.test(sa1.password) && sa1.password !== sa2.password, '次管理员密码格式正确且互不相同');

  r = await api('POST', '/api/admin/login', { password: sa1.password });
  ok(r.status === 200 && r.data.token && r.data.admin_type === 'sub' && r.data.is_primary === false, '次管理员密码登录成功');
  const subToken = r.data.token;

  r = await api('GET', '/api/admin/sub-admins', null, subToken);
  ok(r.status === 403, '次管理员不能查看次管理员密码列表');
  r = await api('POST', '/api/admin/sub-admins/generate', { count: 1, length: 10 }, subToken);
  ok(r.status === 403, '次管理员不能生成次管理员密码');
  r = await api('DELETE', `/api/admin/sub-admins/${sa2.id}`, null, subToken);
  ok(r.status === 403, '次管理员不能删除次管理员密码');

  r = await api('POST', '/api/admin/contests', { name: '次管理员测试赛' + SUF, start_time: now - 60000, end_time: now + 3600000 }, subToken);
  ok(r.status === 200 && r.data.id, '次管理员可创建比赛');
  const subCid = r.data.id;
  r = await api('PUT', `/api/admin/contests/${subCid}`, { name: '次管理员改名赛' + SUF }, subToken);
  ok(r.status === 200, '次管理员可编辑比赛');
  r = await api('POST', '/api/admin/problems', { contest_id: subCid, type: 'blank', title: '次管题目', answer_text: '42' }, subToken);
  ok(r.status === 200 && r.data.letter === 'A', '次管理员可添加题目');
  r = await api('GET', '/api/admin/accounts', null, subToken);
  ok(r.status === 200 && Array.isArray(r.data), '次管理员可查看注册账户列表');
  r = await api('GET', `/api/admin/scoreboard?contest_id=${cid}`, null, subToken);
  ok(r.status === 200 && Array.isArray(r.data.rows), '次管理员可查看实时榜单');
  r = await api('GET', `/api/admin/submissions?contest_id=${cid}`, null, subToken);
  ok(r.status === 200 && r.data.length >= 1, '次管理员可查看提交记录');
  r = await api('POST', `/api/admin/submissions/${r.data[0].id}/judge`, { verdict: 'AC', reason: '次管理员手动判定' }, subToken);
  ok(r.status === 200, '次管理员可手动判题');
  const subAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}?token=${subToken}`);
  ok(subAnsRes.status === 200, '次管理员可查看标准答案图片');
  r = await api('DELETE', `/api/admin/contests/${subCid}`, null, subToken);
  ok(r.status === 403, '次管理员不能删除比赛');
  r = await api('DELETE', `/api/admin/contests/${subCid}`, null, admin);
  ok(r.status === 200, '主管理员可删除次管理员创建的比赛');

  const subSock = io(BASE, { auth: { token: subToken }, transports: ['websocket'] });
  let subRevoked = false;
  subSock.on('admin-revoked', () => { subRevoked = true; });
  await new Promise(res => { subSock.on('connect', res); setTimeout(res, 3000); });
  ok(subSock.connected, '次管理员实时连接建立成功');

  r = await api('DELETE', `/api/admin/sub-admins/${sa1.id}`, null, admin);
  ok(r.status === 200, '主管理员删除次管理员密码');
  await new Promise(res => setTimeout(res, 400));
  ok(subRevoked && !subSock.connected, '删除后次管理员实时连接收到失效通知并断开');
  subSock.close();

  r = await api('GET', '/api/admin/me', null, subToken);
  ok(r.status === 401, '删除后原次管理员令牌立即失效');
  r = await api('POST', '/api/admin/login', { password: sa1.password });
  ok(r.status === 403, '已删除的次管理员密码无法再次登录');
  await api('DELETE', `/api/admin/sub-admins/${sa2.id}`, null, admin);

  // 9. 赛后解锁评语与公开查看所有人提交
  console.log('[9] 赛后复盘与公开查看他人提交');
  r = await api('PUT', `/api/admin/contests/${cid}`, { start_time: now - 3600000, end_time: now - 1000 }, admin);
  ok(r.status === 200, '将测试赛调整为已结束状态');

  r = await api('POST', `/api/contests/${cid}/register`, null, t1);
  ok(r.status === 403 && /已结束/.test(r.data.error), '已结束比赛禁止报名');
  r = await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'B' }, t1);
  ok(r.status === 403 && /已结束/.test(r.data.error), '已结束比赛禁止提交');

  r = await api('GET', `/api/contests/${cid}/submissions/mine`, null, t1);
  ok(r.status === 200 && r.data.length >= 3 && r.data.every(s => 'judge_reason' in s), '赛后选手个人提交记录自动解锁判题评语');

  r = await api('GET', `/api/public/contests/${cid}/submissions`);
  ok(
    r.status === 200 && Array.isArray(r.data) && r.data.length >= 5 &&
    r.data.every(s => !('password' in s) && !('password_hash' in s) && Array.isArray(s.answer_images)),
    '已结束比赛公开查看全部提交成功且不泄露敏感字段'
  );
  r = await api('GET', `/api/public/contests/${cid}/submissions?user_id=${rowA.userId}&problem_id=${choiceId}`);
  ok(
    r.status === 200 && Array.isArray(r.data) && r.data.length === 2 &&
    r.data.every(s => s.user_id === rowA.userId && s.problem_id === choiceId) &&
    r.data[0].submit_time <= r.data[1].submit_time,
    '赛后按选手与题目筛选他人提交成功（按时间先后排列）'
  );
  const pubSubImgNoToken = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}`);
  const pubSubImgOtherUser = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t2}`);
  ok(pubSubImgNoToken.status === 200 && pubSubImgOtherUser.status === 200, '赛后任何人均无需授权即可查看他人提交图片');

  // 赛后官方题解 PDF 公开阅读、下载、删除与重传（删除比赛时自动级联清理）
  const endedEdMeta = await api('GET', `/api/contests/${cid}`);
  const endedList = await api('GET', '/api/contests');
  const endedListItem = (endedList.data || []).find(c => c.id === cid);
  ok(
    endedEdMeta.status === 200 && endedEdMeta.data.contest.has_editorial === true &&
    endedEdMeta.data.contest.editorial_name === '官方题解.pdf' &&
    endedListItem && endedListItem.has_editorial === true,
    '比赛结束后接口与首页列表自动开放题解标记与文件名'
  );
  const endedEdInline = await fetch(`${BASE}/api/contests/${cid}/editorial`);
  const endedEdInlineBuf = Buffer.from(await endedEdInline.arrayBuffer());
  const endedEdDl = await fetch(`${BASE}/api/contests/${cid}/editorial?download=1`);
  ok(
    endedEdInline.status === 200 &&
    /application\/pdf/i.test(endedEdInline.headers.get('content-type') || '') &&
    /^inline/i.test(endedEdInline.headers.get('content-disposition') || '') &&
    endedEdInlineBuf.subarray(0, 5).toString('ascii') === '%PDF-' &&
    endedEdDl.status === 200 &&
    /^attachment/i.test(endedEdDl.headers.get('content-disposition') || ''),
    '赛后所有人可免登录在线阅读（inline）与下载（attachment）题解 PDF'
  );
  r = await api('DELETE', `/api/admin/contests/${cid}/editorial`, null, admin);
  ok(r.status === 200 && r.data.has_editorial === false, '管理员删除题解 PDF 成功');
  const afterDelEd = await fetch(`${BASE}/api/contests/${cid}/editorial`);
  ok(afterDelEd.status === 404, '删除题解 PDF 后接口返回 404');
  // 重新上传一份题解以验证后续删除比赛时级联清理磁盘文件
  const edForm2 = new FormData();
  edForm2.append('editorial', new Blob([samplePdfBuf], { type: 'application/pdf' }), '终版题解.pdf');
  r = await api('POST', `/api/admin/contests/${cid}/editorial`, edForm2, admin, true);
  ok(r.status === 200 && r.data.has_editorial === true, '管理员可重新上传题解 PDF');

  // 10. Rating 赛后一键结算、个人主页、全站 Rating 榜、次场预期排名排序与撤销结算
  console.log('[10] Rating 结算、预期排名排序与个人主页');
  // 创建一场 Unrated 已结束赛，校验 Unrated 拒绝结算
  const unratedC = await api('POST', '/api/admin/contests', {
    name: 'Unrated测试赛' + SUF,
    start_time: now - 7200000,
    end_time: now - 3600000,
    is_rated: false
  }, admin);
  const unratedCid = unratedC.data.id;
  r = await api('POST', `/api/admin/contests/${unratedCid}/settle-rating`, {}, admin);
  ok(r.status === 400 && /Unrated/.test(r.data.error), 'Unrated 比赛拒绝结算 Rating');
  await api('DELETE', `/api/admin/contests/${unratedCid}`, null, admin);

  // 对本场 Rated 已结束比赛执行一键结算
  r = await api('POST', `/api/admin/contests/${cid}/settle-rating`, {}, admin);
  ok(r.status === 200 && r.data.ok === true && r.data.count === 3, '管理员一键按本场实际 3 人结算 Rating');
  const ch1 = r.data.changes.find(x => x.accountId === aid1);
  const ch2 = r.data.changes.find(x => x.accountId === aid2);
  const ch3 = r.data.changes.find(x => x.accountId === aid3);
  ok(
    ch1 && ch2 && ch3 &&
    ch1.oldRating === 0 && ch1.newRating > ch2.newRating && ch2.newRating > ch3.newRating && ch3.newRating > 0 &&
    ch1.newInternalRating > 1500 && ch3.newInternalRating < 1500,
    '0 分起步结算后名次越高分值越高（#1 > #2 > #3 > 0，且内部 Elo 胜者涨、负者降）'
  );

  // 重复结算与删除已结算比赛被拦截
  r = await api('POST', `/api/admin/contests/${cid}/settle-rating`, {}, admin);
  ok(r.status === 409, '禁止重复结算同一场比赛 Rating（409）');
  r = await api('DELETE', `/api/admin/contests/${cid}`, null, admin);
  ok(r.status === 400 && /撤销/.test(r.data.error), '已结算 Rating 的比赛删除前需先撤销结算');

  // 结算后榜单携带 rating_applied 与 ratingChange
  r = await api('GET', `/api/contests/${cid}/scoreboard`);
  ok(
    r.status === 200 && r.data.contest.rating_applied === true &&
    r.data.rows.every(row => row.ratingChange && typeof row.ratingChange.delta === 'number'),
    '结算后排行榜自动展示每位选手的 Rating 变化'
  );

  // 新开一场未开始 Unrated 比赛：验证选手只能以 Unrated 报名（选择 Rated 被拒 400）
  const unratedUp = await api('POST', '/api/admin/contests', {
    name: '未开始Unrated赛' + SUF,
    start_time: now + 3600000,
    end_time: now + 7200000,
    is_rated: false
  }, admin);
  const unratedUpCid = unratedUp.data.id;
  const badRatedReg = await api('POST', `/api/contests/${unratedUpCid}/register`, { is_rated: true }, t1);
  ok(badRatedReg.status === 400, '管理员设为 Unrated 的比赛拒绝选手选择 Rated 报名（400）');
  const okUnratedReg = await api('POST', `/api/contests/${unratedUpCid}/register`, { is_rated: false }, t1);
  ok(okUnratedReg.status === 200 && okUnratedReg.data.is_rated === false, 'Unrated 比赛选手以 Unrated 身份报名成功');
  const badSwitch = await api('PUT', `/api/contests/${unratedUpCid}/register`, { is_rated: true }, t1);
  ok(badSwitch.status === 400, 'Unrated 比赛拒绝赛前切换为 Rated（400）');
  await api('DELETE', `/api/admin/contests/${unratedUpCid}`, null, admin);

  // 新开一场未开始 Rated 比赛：验证选手可自选 Rated / Unrated、切换模式、预期排名排序与仅结算 Rated 选手
  const nextC = await api('POST', '/api/admin/contests', {
    name: '二轮预期排名赛' + SUF,
    start_time: now + 3600000,
    end_time: now + 7200000,
    is_rated: true
  }, admin);
  const nextCid = nextC.data.id;
  const reg3Unrated = await api('POST', `/api/contests/${nextCid}/register`, { is_rated: false }, t3c);
  ok(reg3Unrated.status === 200 && reg3Unrated.data.is_rated === false, 'Rated 比赛允许选手自选 Unrated 报名');
  const sw3On = await api('PUT', `/api/contests/${nextCid}/register`, { is_rated: true }, t3c);
  ok(sw3On.status === 200 && sw3On.data.is_rated === true, 'Rated 比赛允许赛前切换为 Rated');
  await api('POST', `/api/contests/${nextCid}/register`, { is_rated: true }, t1);
  await api('POST', `/api/contests/${nextCid}/register`, { is_rated: true }, t2);
  const nextSb = await api('GET', `/api/contests/${nextCid}/scoreboard`);
  const nextRows = (nextSb.data && nextSb.data.rows) || [];
  ok(
    nextRows.length === 3 &&
    nextRows[0].accountId === aid1 && nextRows[0].expectedRank === 1 &&
    nextRows[2].accountId === aid3 && nextRows[2].expectedRank === 3 &&
    nextRows[0].preRating >= nextRows[1].preRating && nextRows[1].preRating >= nextRows[2].preRating,
    '赛前排行榜严格按 Rating 降序排列并计算预期排名（#1 > #2 > #3）'
  );
  // 切换账户 3 为 Unrated 后结束比赛并结算：确认仅结算 2 位 Rated 选手，账户 3 不受影响
  await api('PUT', `/api/contests/${nextCid}/register`, { is_rated: false }, t3c);
  const sbWithUnrated = await api('GET', `/api/contests/${nextCid}/scoreboard`);
  const row3Unrated = (sbWithUnrated.data.rows || []).find(x => x.accountId === aid3);
  ok(row3Unrated && row3Unrated.isRatedEntry === false && row3Unrated.expectedRank === null, 'Rated 比赛中选择 Unrated 的选手不占 Rated 预期排名');
  await api('PUT', `/api/admin/contests/${nextCid}`, { start_time: now - 3600000, end_time: now - 1000 }, admin);
  const settleNext = await api('POST', `/api/admin/contests/${nextCid}/settle-rating`, {}, admin);
  ok(
    settleNext.status === 200 && settleNext.data.count === 2 &&
    !settleNext.data.changes.some(x => x.accountId === aid3),
    'Rated 比赛结算时仅按实际选择 Rated 的 2 位选手结算，Unrated 选手不受影响'
  );
  await api('DELETE', `/api/admin/contests/${nextCid}/settle-rating`, null, admin);
  await api('DELETE', `/api/admin/contests/${nextCid}`, null, admin);

  // 全站 Rating 排行榜与个人主页（本人含邮箱、他人隐藏邮箱、支持 ID/用户名双查）
  const lbRes = await api('GET', '/api/rating/leaderboard');
  ok(
    lbRes.status === 200 && Array.isArray(lbRes.data) &&
    lbRes.data.some(u => u.id === aid1 && u.rating === ch1.newRating && u.rated_contests === 1),
    '全站 Rating 排行榜接口返回正确排名与分值'
  );
  const selfProf = await api('GET', '/api/profile/me', null, t1);
  ok(
    selfProf.status === 200 && selfProf.data.account.is_self === true &&
    selfProf.data.account.email === E1 && selfProf.data.account.rating === ch1.newRating &&
    selfProf.data.rating_history.length === 1 && selfProf.data.contests.length >= 1,
    '个人主页 /api/profile/me 返回完整 Rating 曲线、参赛历史与本人邮箱'
  );
  const pubProfById = await api('GET', `/api/profile/${aid1}`);
  const pubProfByName = await api('GET', `/api/profile/${encodeURIComponent(U1)}`, null, t2);
  ok(
    pubProfById.status === 200 && !('email' in pubProfById.data.account) &&
    pubProfByName.status === 200 && pubProfByName.data.account.id === aid1 && !('email' in pubProfByName.data.account),
    '公开个人主页支持按 ID 与用户名查看，且严格不向他人暴露邮箱'
  );

  // 撤销结算：Rating 回退到赛前 0，rated_contests 归零，之后可正常删除比赛
  r = await api('DELETE', `/api/admin/contests/${cid}/settle-rating`, null, admin);
  ok(r.status === 200, '管理员撤销 Rating 结算成功');
  const afterUndo = await api('GET', '/api/profile/me', null, t1);
  ok(
    afterUndo.status === 200 && afterUndo.data.account.rating === 0 &&
    afterUndo.data.account.rated_contests === 0 && afterUndo.data.rating_history.length === 0,
    '撤销结算后选手 Rating（归 0）与历史曲线完整回滚'
  );

  // 清理测试比赛与测试账户
  const dC = await api('DELETE', `/api/admin/contests/${cid}`, null, admin);
  const dA1 = await api('DELETE', `/api/admin/accounts/${aid1}`, null, admin);
  const dA2 = await api('DELETE', `/api/admin/accounts/${aid2}`, null, admin);
  const dA3 = await api('DELETE', `/api/admin/accounts/${aid3}`, null, admin);
  ok(dC.status === 200 && dA1.status === 200 && dA2.status === 200 && dA3.status === 200, '清理测试比赛与测试账户（级联清理）');

  s1.close(); s2.close(); sGuest.close();
  console.log(`\n== 结果：通过 ${passed}，失败 ${failed} ==`);
  if (failed) { console.log('失败项：\n' + fails.map(f => ' - ' + f).join('\n')); process.exit(1); }
  process.exit(0);
})().catch(err => {
  console.error('测试异常：', err);
  process.exit(1);
});

'use strict';
/**
 * 端到端冒烟测试（需服务器已启动；建议使用 mock 判题模式 .env）
 * 用法：node tests/smoke.js [http://localhost:3000]
 * 覆盖：管理员登录/建赛/传题/生成密码、选手登录/设用户名/文本与图片提交、
 *       AI 判题与罚时计分、实时排行榜推送、手动判定/重判、文件访问、PDF 导出、异常流程。
 */
const fs = require('fs');
const path = require('path');
const { io } = require('socket.io-client');

const BASE = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const SUF = Date.now().toString(36).slice(-4); // 用户名后缀，保证可重复运行
const U1 = 'SmokeA' + SUF, U2 = 'SmokeB' + SUF, U3 = 'SmokeC' + SUF;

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

(async () => {
  console.log('== ACmath 冒烟测试 ==');

  // 1. 管理员登录
  console.log('[1] 管理员与比赛');
  let r = await api('POST', '/api/admin/login', { password: ADMIN_PWD });
  ok(r.status === 200 && r.data.token && r.data.admin_type === 'primary' && r.data.is_primary === true, '主管理员登录成功');
  const admin = r.data.token;
  r = await api('GET', '/api/admin/me', null, admin);
  ok(r.status === 200 && r.data.admin_type === 'primary' && r.data.is_primary === true, '主管理员身份接口正确');
  r = await api('POST', '/api/admin/login', { password: 'wrong' });
  ok(r.status === 403, '错误管理员密码被拒绝');

  // 2. 创建比赛（进行中）
  const now = Date.now();
  r = await api('POST', '/api/admin/contests', { name: '冒烟测试赛', start_time: now - 5 * 60000, end_time: now + 60 * 60000 }, admin);
  ok(r.status === 200 && r.data.id, '创建比赛');
  const cid = r.data.id;

  // 3. 添加题目：A 选择题（标准答案 B）、B 大题（带题面图片）
  r = await api('POST', '/api/admin/problems', { contest_id: cid, type: 'choice', title: '单选题', answer_text: 'B' }, admin);
  ok(r.status === 200 && r.data.letter === 'A', '添加选择题 A');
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
  const proofAnsImg = r.data.answer_image;
  const adminAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}?token=${admin}`);
  const noAuthAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}`);
  ok(adminAnsRes.status === 200 && noAuthAnsRes.status === 401, '标准答案图片仅管理员可访问（未授权 401）');

  // 4. 生成 3 个选手密码
  r = await api('POST', '/api/admin/users/generate', { contest_id: cid, count: 3, length: 8 }, admin);
  ok(r.status === 200 && r.data.created.length === 3, '随机生成 3 个密码');
  const [pwd1, pwd2, pwd3] = r.data.created;
  ok(/^[A-Za-z0-9]{8}$/.test(pwd1) && pwd1 !== pwd2, '密码为 8 位字母数字且互不相同');

  // 5. 选手登录 + 设置用户名
  console.log('[2] 选手登录与用户名');
  r = await api('POST', '/api/login', { contest_id: cid, password: pwd1 });
  ok(r.status === 200 && r.data.needs_username === true, '选手 1 登录成功（需设用户名）');
  const t1 = r.data.token;
  r = await api('POST', '/api/username', { username: U1 }, t1);
  ok(r.status === 200, `选手 1 设置用户名 ${U1}`);
  r = await api('POST', '/api/login', { contest_id: cid, password: pwd2 });
  const t2 = r.data.token;
  await api('POST', '/api/username', { username: U2 }, t2);
  r = await api('POST', '/api/login', { contest_id: cid, password: pwd3 });
  const t3 = r.data.token;
  r = await api('POST', '/api/username', { username: U1 }, t3);
  ok(r.status === 409, '重名用户名被拒绝');
  r = await api('POST', '/api/username', { username: '超长'.repeat(11) }, t3);
  ok(r.status === 400, '超过 20 字符用户名被拒绝');
  await api('POST', '/api/username', { username: U3 }, t3);
  r = await api('POST', '/api/login', { contest_id: cid, password: 'badpwd' });
  ok(r.status === 403, '错误选手密码被拒绝');

  // 5.5 单会话：同一账号再次登录后，旧会话被踢下线
  r = await api('POST', '/api/login', { contest_id: cid, password: pwd3 });
  const t3b = r.data.token;
  r = await api('GET', '/api/contest', null, t3);
  ok(r.status === 401 && /其他设备/.test(r.data.error), '同一账号再次登录后，旧会话被踢下线');
  r = await api('GET', '/api/contest', null, t3b);
  ok(r.status === 200, '新会话可正常使用');

  // 6. 实时排行榜推送
  console.log('[3] 提交、判题与实时推送');
  const s1 = io(BASE, { auth: { token: t1 }, transports: ['websocket'] });
  const s2 = io(BASE, { auth: { token: t2 }, transports: ['websocket'] });
  const boardEvents = [];
  const judgedEvents = [];
  s1.on('scoreboard', sb => boardEvents.push(sb));
  s1.on('judged', j => judgedEvents.push(j));
  s2.on('scoreboard', () => {});
  await new Promise(res => { s1.on('connect', res); setTimeout(res, 3000); });

  // 选手 1：A 题先错后对（1 次错误罚时）；B 题直接对（一血）
  // 选手 2：A 题直接对；B 题也对
  const cInfo1 = (await api('GET', '/api/contest', null, t1)).data;
  const choiceIdInit = cInfo1.problems[0].id;
  const cooldownMs = Math.round(((cInfo1.contest && cInfo1.contest.submit_cooldown_sec) || 0) * 1000);
  const lastSubMap = new Map();
  const waitCooldown = async key => {
    if (cooldownMs <= 0) return;
    const prev = lastSubMap.get(key) || 0;
    const wait = prev ? (prev + cooldownMs + 150 - Date.now()) : 0;
    if (wait > 0) await new Promise(res => setTimeout(res, wait));
  };
  const markSub = key => lastSubMap.set(key, Date.now());

  r = await api('POST', '/api/submissions', { problem_id: choiceIdInit, answer_text: 'A' }, t1);
  ok(r.status === 200, '选手 1 首次提交成功');
  markSub('t1');

  if (cooldownMs > 0) {
    const rapid = await api('POST', '/api/submissions', { problem_id: choiceIdInit, answer_text: 'B' }, t1);
    ok(
      rapid.status === 429 && /秒后再试/.test((rapid.data && rapid.data.error) || '') && (rapid.data && rapid.data.retry_after_sec >= 1),
      `提交间隔冷却生效（${Math.round(cooldownMs / 1000)} 秒内重复提交返回 429）`
    );
  }

  r = await api('POST', '/api/submissions', { problem_id: choiceIdInit, answer_text: 'B' }, t2);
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
  r = await api('POST', '/api/submissions', { problem_id: choiceIdInit, answer_text: 'B' }, t1);
  ok(r.status === 200, '选手 1 再次提交选择题通过');
  markSub('t1');

  // 等待判题与推送
  await new Promise(res => setTimeout(res, 2500));
  ok(judgedEvents.length >= 3, `收到判题完成推送（${judgedEvents.length} 条）`);
  ok(boardEvents.length >= 1, `收到排行榜推送（${boardEvents.length} 条）`);

  // 7. 计分校验
  console.log('[4] ICPC 计分与排序');
  r = await api('GET', '/api/scoreboard', null, t1);
  ok(r.status === 200, '获取排行榜');
  const sb = r.data;
  const rowA = sb.rows.find(x => x.username === U1);
  const rowB = sb.rows.find(x => x.username === U2);
  ok(rowA && rowB, '两名选手均在榜单');
  ok(rowA.solved === 2 && rowB.solved === 2, '两人均解出 2 题');
  // A 错一次多 20 分钟罚时；B 两次提交用时更久 → SmokeA 罚时更大
  ok(rowA.rank === 2 && rowB.rank === 1, `排序正确：${U2} 第一（题数相同比罚时）`);
  ok(rowA.per[proofId] && rowA.per[proofId].solved, '大题判 AC');
  ok(sb.firstBlood[proofId] === rowA.userId, `大题一血属于 ${U1}`);
  const choiceId = sb.problems.find(p => p.letter === 'A').id;
  ok(rowA.per[choiceId].wrongs === 1 && rowB.per[choiceId].wrongs === 0, '错误次数统计正确');
  ok(rowA.penalty - rowB.penalty >= 19.5, `罚时差 ≈ 20 分钟（实际 ${(rowA.penalty - rowB.penalty).toFixed(2)}）`);

  // 8. 提交记录：选手看不到判题理由
  console.log('[5] 提交记录与理由隐藏');
  r = await api('GET', '/api/submissions/mine', null, t1);
  ok(r.status === 200 && r.data.length === 3, '我的提交记录 3 条');
  ok(r.data.every(s => !('judge_reason' in s)), '选手端不返回判题理由');
  ok(r.data.every(s => ['AC', 'WA'].includes(s.verdict)), '记录含 AC/WA 与时间');

  // 9. 管理员看判题理由 + 手动判定
  console.log('[6] 管理员判题中心');
  r = await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin);
  ok(r.status === 200 && r.data.length === 5, '管理员可见全部 5 条提交');
  const waSub = r.data.find(s => s.verdict === 'WA');
  ok(waSub && waSub.judge_reason && waSub.judge_reason.includes('mock'), 'WA 提交带有判题理由（后台记录）');
  r = await api('POST', `/api/admin/submissions/${waSub.id}/judge`, { verdict: 'AC' }, admin);
  ok(r.status === 200, '管理员手动改判 AC');
  await new Promise(res => setTimeout(res, 800));
  r = await api('GET', '/api/scoreboard', null, t1);
  const rowA2 = r.data.rows.find(x => x.username === U1);
  ok(rowA2.per[choiceId].wrongs === 0 && rowA2.penalty < rowA.penalty, '改判后罚时重算（错数清零）');

  // 10. 重判
  r = await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin);
  const someSub = r.data[0];
  r = await api('POST', `/api/admin/submissions/${someSub.id}/rejudge`, {}, admin);
  ok(r.status === 200, '重新 AI 判题已受理');
  await new Promise(res => setTimeout(res, 1200));

  // 11. 文件访问控制
  console.log('[7] 文件访问与 PDF 导出');
  r = await api('GET', '/api/admin/problems?contest_id=' + cid, null, admin);
  const stmtFile = r.data.find(p => p.type === 'proof').statement_image;
  ok(!!stmtFile, '题面图片存在');
  const imgRes = await fetch(`${BASE}/api/files/statements/${stmtFile}?token=${t2}`);
  ok(imgRes.status === 200, '选手可查看题面图片');
  const imgRes2 = await fetch(`${BASE}/api/files/statements/${stmtFile}`);
  ok(imgRes2.status === 401, '无 token 访问题面被拒绝');
  // 选手 2 不能看选手 1 的提交图片
  r = await api('GET', '/api/admin/submissions?contest_id=' + cid, null, admin);
  const imgSub = r.data.find(s => s.answer_image && s.user_id === rowA.userId);
  ok(!!imgSub, '定位到选手 1 的图片提交');
  const cross = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t2}`);
  ok(cross.status === 403, '不能查看他人提交图片');
  const own = await fetch(`${BASE}/api/files/submissions/${imgSub.answer_image}?token=${t1}`);
  ok(own.status === 200, '本人可查看自己的提交图片');

  // 12. PDF 导出
  const uid = rowA.userId;
  const pdf = await fetch(`${BASE}/api/admin/export/${uid}/report.pdf?token=${admin}`);
  const buf = Buffer.from(await pdf.arrayBuffer());
  ok(pdf.status === 200 && buf.length > 500, `PDF 导出成功（${buf.length} 字节）`);
  ok(buf.subarray(0, 4).toString() === '%PDF', 'PDF 文件头正确');
  fs.writeFileSync(path.join(__dirname, '..', 'data', 'smoke-report.pdf'), buf);

  // 13. 异常流程：未开始/已结束不能提交
  console.log('[8] 边界情况');
  r = await api('POST', '/api/admin/contests', { name: '未来赛', start_time: now + 3600000, end_time: now + 7200000 }, admin);
  const futureCid = r.data.id;
  await api('POST', '/api/admin/users/generate', { contest_id: futureCid, count: 1, length: 8 }, admin);
  r = await api('GET', `/api/admin/users?contest_id=${futureCid}`, null, admin);
  const futurePwd = r.data[0].password;
  r = await api('POST', '/api/login', { contest_id: futureCid, password: futurePwd });
  const tF = r.data.token;
  r = await api('POST', '/api/submissions', { problem_id: 1, answer_text: 'B' }, tF);
  ok(r.status === 403 && /尚未开始/.test(r.data.error), '比赛未开始不能提交');
  r = await api('GET', '/api/contest', null, tF);
  ok(r.data.problems.length === 0, '比赛未开始看不到题目');
  r = await api('POST', '/api/admin/contests', { name: '已结束赛', start_time: now - 7200000, end_time: now - 3600000 }, admin);
  const pastCid = r.data.id;
  const pastStmtForm = new FormData();
  pastStmtForm.append('contest_id', String(pastCid));
  pastStmtForm.append('type', 'blank');
  pastStmtForm.append('title', '赛后填空题');
  pastStmtForm.append('answer_text', '1/2');
  pastStmtForm.append('rubric', '等价小数 0.5 亦判 AC');
  pastStmtForm.append('statement_image', new Blob([fs.readFileSync(FIXTURE_STMT)]), 'statement.jpg');
  r = await api('POST', '/api/admin/problems', pastStmtForm, admin, true);
  ok(r.status === 200 && r.data.letter === 'A', '已结束赛添加带题面图填空题');
  r = await api('GET', `/api/admin/problems?contest_id=${pastCid}`, null, admin);
  const pastStmtFile = r.data[0].statement_image;
  await api('POST', '/api/admin/users/generate', { contest_id: pastCid, count: 1, length: 8 }, admin);
  r = await api('GET', `/api/admin/users?contest_id=${pastCid}`, null, admin);
  const pastPwd = r.data[0].password;
  r = await api('POST', '/api/login', { contest_id: pastCid, password: pastPwd });
  const pastToken = r.data.token;
  r = await api('POST', '/api/submissions', { problem_id: 1, answer_text: 'B' }, pastToken);
  ok(r.status === 403 && /已结束/.test(r.data.error), '比赛已结束不能提交');

  // 13.5 赛后公开浏览（无需登录）与赛后密码导出个人 PDF
  console.log('[8.5] 赛后公开访问与密码导出 PDF');
  r = await api('GET', `/api/public/contests/${cid}`);
  ok(r.status === 403, '进行中比赛拒绝免密公开进入');
  r = await api('GET', `/api/public/contests/${cid}/scoreboard`);
  ok(r.status === 403, '进行中比赛拒绝免密公开查看榜单');
  r = await api('GET', `/api/public/contests/${cid}/submissions`);
  ok(r.status === 403, '进行中比赛拒绝公开查看他人提交');
  r = await api('POST', `/api/contests/${cid}/export-pdf`, { password: pwd1 });
  ok(r.status === 403, '进行中比赛禁止凭密码导出 PDF');
  r = await api('GET', `/api/public/contests/${futureCid}`);
  ok(r.status === 403, '未开始比赛拒绝免密公开进入');
  r = await api('GET', `/api/public/contests/${futureCid}/submissions`);
  ok(r.status === 403, '未开始比赛拒绝公开查看他人提交');

  r = await api('GET', `/api/public/contests/${pastCid}`);
  ok(
    r.status === 200 && r.data.public_view === true && r.data.me === null &&
    Array.isArray(r.data.problems) && r.data.problems.length === 1 &&
    !('answer_text' in r.data.problems[0]) && !('rubric' in r.data.problems[0]),
    '已结束比赛免密公开进入成功且不泄露标准答案与评分要点'
  );
  r = await api('GET', `/api/public/contests/${pastCid}/scoreboard`);
  ok(r.status === 200 && r.data.contest && r.data.contest.status === 'ended', '已结束比赛免密公开查看终榜');
  const pastStmtRes = await fetch(`${BASE}/api/files/statements/${pastStmtFile}`);
  ok(pastStmtRes.status === 200, '已结束比赛题面图片无需 token 即可公开查看');

  r = await api('POST', `/api/contests/${pastCid}/export-pdf`, { password: '' });
  ok(r.status === 400, '赛后密码导出空密码被拒绝');
  r = await api('POST', `/api/contests/${pastCid}/export-pdf`, { password: 'wrong-password' });
  ok(r.status === 403, '赛后密码导出错误密码被拒绝');
  const pwdPdfRes = await fetch(`${BASE}/api/contests/${pastCid}/export-pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: pastPwd })
  });
  const pwdPdfBuf = Buffer.from(await pwdPdfRes.arrayBuffer());
  ok(
    pwdPdfRes.status === 200 &&
    (pwdPdfRes.headers.get('content-type') || '').includes('application/pdf') &&
    pwdPdfBuf.length > 400 &&
    pwdPdfBuf.subarray(0, 4).toString() === '%PDF',
    `赛后凭选手密码直接导出个人 PDF 成功（${pwdPdfBuf.length} 字节）`
  );
  // 密码导出不应踢掉已有会话
  r = await api('GET', '/api/contest', null, pastToken);
  ok(r.status === 200, '赛后密码导出 PDF 不影响选手已有登录会话');

  // 13.6 填空题图片提交与选择题大小写判题（mock 模式）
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
  r = await api('GET', '/api/contest', null, t1);
  ok((r.data.problems || []).every(p => !('answer_image' in p)), '选手端题目接口不泄露标准答案图片字段');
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
  await api('POST', '/api/submissions', { problem_id: choiceId, answer_text: 'b' }, t3b);
  markSub('t3b');
  await new Promise(res => setTimeout(res, 1200));
  r = await api('GET', `/api/admin/submissions?contest_id=${cid}&problem_id=${blankId}`, null, admin);
  const blankSub = (r.data || [])[0];
  ok(blankSub && !!blankSub.answer_image && blankSub.verdict === 'AC', '填空题图片提交已保存并完成判题');
  const blankOwnImg = await fetch(`${BASE}/api/files/submissions/${blankSub.answer_image}?token=${t1}`);
  const blankOtherImg = await fetch(`${BASE}/api/files/submissions/${blankSub.answer_image}?token=${t2}`);
  ok(blankOwnImg.status === 200 && blankOtherImg.status === 403, '填空题提交图片权限隔离正确（本人可看，他人 403）');
  r = await api('GET', `/api/admin/submissions?contest_id=${cid}&problem_id=${choiceId}`, null, admin);
  ok((r.data || []).some(s => s.answer_text === 'b' && s.verdict === 'AC'), '选择题本地比对忽略大小写（b 判 AC）');

  // 13.7 单次多图提交、权限隔离、超限校验、PDF 导出与删除清理
  console.log('[8.7] 多图提交与权限隔离');
  const multiForm = new FormData();
  multiForm.append('problem_id', String(proofId));
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'page1.jpg');
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_STMT)]), 'page2.jpg');
  multiForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), 'page3.jpg');
  await waitCooldown('t3b');
  r = await api('POST', '/api/submissions', multiForm, t3b, true);
  ok(r.status === 200 && r.data.id && r.data.image_count === 3, '单次上传 3 张图片提交成功');
  markSub('t3b');
  const multiSubId = r.data.id;
  await new Promise(res => setTimeout(res, 1200));

  r = await api('GET', '/api/submissions/mine', null, t3b);
  const myMulti = (r.data || []).find(s => s.id === multiSubId);
  ok(
    myMulti && Array.isArray(myMulti.answer_images) && myMulti.answer_images.length === 3 &&
    myMulti.answer_image === myMulti.answer_images[0] && myMulti.verdict === 'AC',
    '选手端提交记录返回完整 answer_images 数组且完成判题'
  );
  const mOwn2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${t3b}`);
  const mOwn3 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[2]}?token=${t3b}`);
  const mOther2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${t1}`);
  const mAdmin3 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[2]}?token=${admin}`);
  ok(mOwn2.status === 200 && mOwn3.status === 200 && mAdmin3.status === 200 && mOther2.status === 403, '多图提交中第 2/3 张图片权限隔离正确');

  // 超过单次最大张数限制（默认 6 张）应被拒绝
  const tooManyForm = new FormData();
  tooManyForm.append('problem_id', String(proofId));
  for (let i = 0; i < 7; i++) {
    tooManyForm.append('image', new Blob([fs.readFileSync(FIXTURE_ANSWER)]), `over-${i}.jpg`);
  }
  r = await api('POST', '/api/submissions', tooManyForm, t3b, true);
  ok(r.status === 400 && /最多上传/.test(r.data.error), '超出单次最大图片张数时被拒绝');

  // 含多图提交的 PDF 报告导出正常
  r = await api('GET', `/api/admin/users?contest_id=${cid}`, null, admin);
  const u3Row = (r.data || []).find(u => u.username === U3);
  const multiPdf = await fetch(`${BASE}/api/admin/export/${u3Row.id}/report.pdf?token=${admin}`);
  const multiPdfBuf = Buffer.from(await multiPdf.arrayBuffer());
  ok(multiPdf.status === 200 && multiPdfBuf.length > 500 && multiPdfBuf.subarray(0, 4).toString() === '%PDF', '含多图提交的 PDF 报告导出成功');

  // 删除多图提交后，该提交全部图片均不再可访问
  r = await api('DELETE', `/api/admin/submissions/${multiSubId}`, null, admin);
  ok(r.status === 200, '管理员删除多图提交');
  const mDel2 = await fetch(`${BASE}/api/files/submissions/${myMulti.answer_images[1]}?token=${admin}`);
  ok(mDel2.status === 404, '删除多图提交后其第 2 张图片不再可访问');

  // 14. 次管理员生成、登录、权限与删除失效
  console.log('[9] 次管理员全流程');
  r = await api('POST', '/api/admin/sub-admins/generate', { count: 2, length: 10, label: '助教' + SUF }, admin);
  ok(r.status === 200 && Array.isArray(r.data.created) && r.data.created.length === 2, '主管理员生成 2 个次管理员密码');
  const [sa1, sa2] = r.data.created;
  ok(/^[A-Za-z0-9]{10}$/.test(sa1.password) && sa1.password !== sa2.password, '次管理员密码格式正确且互不相同');
  r = await api('GET', '/api/admin/sub-admins', null, admin);
  ok(r.status === 200 && r.data.some(x => x.id === sa1.id && x.password === sa1.password), '主管理员可查看次管理员密码列表');

  // 次管理员登录
  r = await api('POST', '/api/admin/login', { password: sa1.password });
  ok(r.status === 200 && r.data.token && r.data.admin_type === 'sub' && r.data.is_primary === false, '次管理员密码登录成功');
  const subToken = r.data.token;
  r = await api('GET', '/api/admin/me', null, subToken);
  ok(r.status === 200 && r.data.admin_type === 'sub' && r.data.is_primary === false && r.data.sub_admin_id === sa1.id, '次管理员身份接口正确');

  // 次管理员不能查看/生成/删除次管理员密码
  r = await api('GET', '/api/admin/sub-admins', null, subToken);
  ok(r.status === 403, '次管理员不能查看次管理员密码列表');
  r = await api('POST', '/api/admin/sub-admins/generate', { count: 1, length: 10 }, subToken);
  ok(r.status === 403, '次管理员不能生成次管理员密码');
  r = await api('DELETE', `/api/admin/sub-admins/${sa2.id}`, null, subToken);
  ok(r.status === 403, '次管理员不能删除次管理员密码');

  // 次管理员具备其余全部管理功能
  r = await api('POST', '/api/admin/contests', { name: '次管理员测试赛' + SUF, start_time: now - 60000, end_time: now + 3600000 }, subToken);
  ok(r.status === 200 && r.data.id, '次管理员可创建比赛');
  const subCid = r.data.id;
  r = await api('PUT', `/api/admin/contests/${subCid}`, { name: '次管理员改名赛' + SUF }, subToken);
  ok(r.status === 200, '次管理员可编辑比赛');
  r = await api('POST', '/api/admin/problems', { contest_id: subCid, type: 'blank', title: '次管题目', answer_text: '42' }, subToken);
  ok(r.status === 200 && r.data.letter === 'A', '次管理员可添加题目');
  r = await api('POST', '/api/admin/users/generate', { contest_id: subCid, count: 1, length: 8 }, subToken);
  ok(r.status === 200 && r.data.created.length === 1, '次管理员可生成选手密码');
  r = await api('GET', `/api/admin/scoreboard?contest_id=${cid}`, null, subToken);
  ok(r.status === 200 && Array.isArray(r.data.rows), '次管理员可查看实时榜单');
  r = await api('GET', `/api/admin/submissions?contest_id=${cid}`, null, subToken);
  ok(r.status === 200 && r.data.length >= 1, '次管理员可查看提交记录');
  r = await api('POST', `/api/admin/submissions/${r.data[0].id}/judge`, { verdict: 'AC', reason: '次管理员手动判定' }, subToken);
  ok(r.status === 200, '次管理员可手动判题');
  const subStmtRes = await fetch(`${BASE}/api/files/statements/${stmtFile}?token=${subToken}`);
  const subAnsRes = await fetch(`${BASE}/api/admin/files/answers/${proofAnsImg}?token=${subToken}`);
  ok(subStmtRes.status === 200 && subAnsRes.status === 200, '次管理员可查看题面图片与标准答案图片');
  const subPdfRes = await fetch(`${BASE}/api/admin/export/${uid}/report.pdf?token=${subToken}`);
  ok(subPdfRes.status === 200, '次管理员可导出选手报告 PDF');
  r = await api('DELETE', `/api/admin/contests/${subCid}`, null, subToken);
  ok(r.status === 403, '次管理员不能删除比赛');
  r = await api('DELETE', `/api/admin/contests/${subCid}`, null, admin);
  ok(r.status === 200, '主管理员可删除次管理员创建的比赛');

  // 连接次管理员 Socket，验证主管理员删除次管理员密码后实时踢下线 + 令牌失效 + 无法再次登录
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
  ok(r.status === 401, '删除后原次管理员令牌调用 /api/admin/me 立即失效');
  r = await api('GET', '/api/admin/contests', null, subToken);
  ok(r.status === 401, '删除后原次管理员令牌调用业务接口立即失效');
  const revokedStmtRes = await fetch(`${BASE}/api/files/statements/${stmtFile}?token=${subToken}`);
  ok(revokedStmtRes.status === 401, '删除后原次管理员令牌无法再访问题面文件');
  r = await api('POST', '/api/admin/login', { password: sa1.password });
  ok(r.status === 403, '已删除的次管理员密码无法再次登录');

  // 另一条未删除的次管理员密码仍有效，随后清理
  r = await api('POST', '/api/admin/login', { password: sa2.password });
  ok(r.status === 200 && r.data.admin_type === 'sub', '未删除的另一条次管理员密码仍可正常登录');
  r = await api('DELETE', `/api/admin/sub-admins/${sa2.id}`, null, admin);
  ok(r.status === 200, '清理第二条测试次管理员密码');

  // 14.5 赛后公开查看所有人提交与图片（无需登录，支持按选手/题目筛选）
  console.log('[9.5] 赛后公开查看他人提交');
  r = await api('PUT', `/api/admin/contests/${cid}`, { start_time: now - 3600000, end_time: now - 1000 }, admin);
  ok(r.status === 200, '将测试赛调整为已结束状态');
  r = await api('GET', `/api/public/contests/${cid}/submissions`);
  ok(
    r.status === 200 && Array.isArray(r.data) && r.data.length >= 5 &&
    r.data.every(s => !('password' in s) && Array.isArray(s.answer_images)),
    '已结束比赛免密公开查看本场全部提交成功且不泄露密码'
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

  // 清理：删除测试赛（验证级联删除）
  r = await api('DELETE', `/api/admin/contests/${futureCid}`, null, admin);
  const okDel1 = r.status === 200;
  r = await api('DELETE', `/api/admin/contests/${pastCid}`, null, admin);
  ok(okDel1 && r.status === 200, '删除比赛（级联清理）');

  s1.close(); s2.close();
  console.log(`\n== 结果：通过 ${passed}，失败 ${failed} ==`);
  if (failed) { console.log('失败项：\n' + fails.map(f => ' - ' + f).join('\n')); process.exit(1); }
  process.exit(0);
})().catch(err => {
  console.error('测试异常：', err);
  process.exit(1);
});

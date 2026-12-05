// v0.6 复测：B-24/AC-24（本机+公网 60 篇）、S1（key 片段回显）、AC-33 v0.6 改写（①–⑤ + https/内网地址拦截）、回归 AC-11、AC-34
// 用法：TEST_MVP_DIR=<冻结副本> TEST_PORT=3927 node tests/mvp/run_v06.mjs
// 所有 key 均为本脚本随机生成的假 key（canary）；假上游为 HTTPS，监听 127.0.0.1:3928；不做真实模型调用
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as L from './lib.mjs';
import { startFake, SPECS } from './fake_upstream_v06.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v06';
const FX4 = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04/fx';
const TLS = path.join(T, 'tls');
const SHIM = path.join(L.ROOT, 'tests', 'mvp', 'dns_shim_v06.cjs');
const FAKE_PORT = 3928;
const RUN = Date.now();
const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const info = (msg) => { R.push({ k: 'detail', ok: true, msg }); };
const SAMPLES = fs.readdirSync(L.SAMPLE_DIR).filter((n) => n.endsWith('.pdf')).sort().map((n) => path.join(L.SAMPLE_DIR, n));
const S = (p) => SAMPLES.find((x) => path.basename(x).startsWith(p));
const U = (i) => path.join(FX4, 'u61', `u${String(i).padStart(2, '0')}.pdf`);
function formNamed(list) { const fd = new FormData(); for (const [p, n] of list) fd.append('files', new Blob([fs.readFileSync(p)]), n || path.basename(p)); return fd; }
const isZh = (s) => /[一-鿿]/.test(String(s || ''));
const FAKE_QUOTE = '本研究通过对全国三千家建筑企业的问卷调查证明，人工智能将在五年内完全取代所有项目经理岗位。';

// ---- canary keys ----
const mk = (tag) => 'sk-' + tag + crypto.randomBytes(48).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 44);
const AUTH = mk('a');      // 公网作者 key（环境变量）
const AUTH_OA = mk('o');   // 公网作者 key（OpenAI 服务商）
const GUEST = mk('g');     // 公网访客 key（Claude）
const GUEST2 = mk('h');    // 公网访客 key（OpenAI）
const LOCALK = mk('l');    // 本机 settings.json 中保存的 key
const LOCALF = mk('f');    // 本机设置页填写但未保存的 key
const LOCALOA = mk('p');   // 本机 OpenAI key
const ALLKEYS = { AUTH, AUTH_OA, GUEST, GUEST2, LOCALK, LOCALF, LOCALOA };
const win = (k, n) => { const w = new Set(); const body = k.slice(3); for (let i = 0; i + n <= body.length; i++) w.add(body.slice(i, i + n)); return [...w]; };
// leak：完整 key、n 字符片段（只看去掉 sk- 前缀后的部分）
const leak = (text, k, n = 8) => { const s = String(text); return { full: s.includes(k), frags: win(k, n).filter((w) => s.includes(w)).length }; };
const leakAny = (text, n = 8) => Object.entries(ALLKEYS).map(([t, k]) => [t, leak(text, k, n)]).filter(([, l]) => l.full || l.frags);
const mask = (s) => { let o = String(s); for (const [t, k] of Object.entries(ALLKEYS)) o = o.split(k).join(`<${t}>`); return o; };

const allText = [];
async function A(method, url, body) {
  const r = await L.api(method, url, body);
  allText.push({ url, status: r.status, text: Buffer.isBuffer(r.data) ? r.data.toString('latin1') : JSON.stringify(r.data) });
  return r;
}
// 发送原始字符串作为 JSON 请求体
async function rawJSON(url, str) {
  const r = await fetch(L.BASE + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: str });
  const t = await r.text(); allText.push({ url, status: r.status, text: t });
  return { status: r.status, text: t };
}
function walk(dir) { let out = []; if (!fs.existsSync(dir)) return out; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) out = out.concat(walk(p)); else out.push(p); } return out; }
const dataDirs = [];
function newData(tag) { const d = path.join(T, `data-${tag}-${RUN}`); fs.mkdirSync(d, { recursive: true }); dataDirs.push(d); return d; }
const logs = [];
const FAKE_ENV = { NODE_OPTIONS: `--require ${SHIM}`, NODE_EXTRA_CA_CERTS: path.join(TLS, 'cert.pem') };
async function start(env) {
  const base = { ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', LLM_PROVIDER: '', LLM_BASE_URL: '', EXTRACT_MODEL: '', SYNTH_MODEL: '', PUBLIC_MODE: '', MOCK_FAIL_DOC: '', DAILY_BUDGET_CNY: '', MAX_CONCURRENT_JOBS: '' };
  const s = await L.startServer(Object.assign(base, FAKE_ENV, env)); logs.push(s); return s;
}
const readJ = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; } };
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ---- AC-24 / B-24：60 篇上限（两种模式共用） ----
async function test60(mode) {
  const out = [];
  // a：一次 60 篇 → 再追加第 61 篇
  const a = await A('POST', '/api/batches', formNamed(Array.from({ length: 60 }, (_, i) => [U(i + 1)])));
  const a61 = await A('POST', `/api/batches/${a.data.batch.id}/files`, formNamed([[U(61)]]));
  const aAfter = (await A('GET', `/api/batches/${a.data.batch.id}`)).data;
  out.push({ n: '60 篇后追加第 61 篇', ok: a.status === 200 && a.data.batch.counted === 60 && a61.status === 400 && (a61.data.error || '').includes('本次最多 60 篇') && aAfter.counted === 60,
    s: `60 篇 → ${a.status} counted=${a.data.batch.counted}；追加 1 篇 → ${a61.status}「${a61.data.error}」；之后 counted=${aAfter.counted}` });
  // b：61 篇的 zip
  const b = await A('POST', '/api/batches', formNamed([[path.join(FX4, 'u61.zip')]]));
  out.push({ n: '61 篇 zip', ok: b.status === 400 && (b.data.error || '').includes('本次最多 60 篇') && (b.data.batch ? b.data.batch.counted === 0 : true),
    s: `→ ${b.status}「${b.data.error}」counted=${b.data.batch && b.data.batch.counted}` });
  // c：59 篇 + zip 内 2 篇 → 拒绝；再追加 1 篇（=60）→ 通过；再追加 1 篇 → 拒绝
  const c = await A('POST', '/api/batches', formNamed(Array.from({ length: 59 }, (_, i) => [U(i + 1)])));
  const cz = await A('POST', `/api/batches/${c.data.batch.id}/files`, formNamed([[path.join(T, 'fx', 'u60_61.zip')]]));
  const c60 = await A('POST', `/api/batches/${c.data.batch.id}/files`, formNamed([[U(60)]]));
  const c61 = await A('POST', `/api/batches/${c.data.batch.id}/files`, formNamed([[U(61)]]));
  out.push({ n: '59 篇后追加含 2 篇的 zip；再逐篇追加到 60、61', ok: c.status === 200 && cz.status === 400 && (cz.data.error || '').includes('本次最多 60 篇') && cz.data.batch.counted === 59 && c60.status === 200 && c60.data.batch.counted === 60 && c61.status === 400 && (c61.data.error || '').includes('本次最多 60 篇'),
    s: `59 篇 → ${c.status}；追加 zip(2 篇) → ${cz.status}「${cz.data.error}」counted=${cz.data.batch && cz.data.batch.counted}；追加第 60 篇 → ${c60.status} counted=${c60.data.batch && c60.data.batch.counted}；追加第 61 篇 → ${c61.status}「${c61.data.error}」` });
  // d：单次请求 61 个文件
  const d = await A('POST', '/api/batches', formNamed(Array.from({ length: 61 }, (_, i) => [U(i + 1)])));
  out.push({ n: '单次请求 61 个文件', ok: d.status === 400 && (d.data.error || '').includes('本次最多 60 篇'), s: `→ ${d.status}「${d.data.error}」` });
  // e：单次请求 62 个文件（追加接口）
  const e0 = await A('POST', '/api/batches', new FormData());
  const e = await A('POST', `/api/batches/${e0.data.batch.id}/files`, formNamed(Array.from({ length: 61 }, (_, i) => [U(i + 1)]).concat([[U(1), 'x.pdf']])));
  out.push({ n: '追加接口单次 62 个文件', ok: e.status === 400 && (e.data.error || '').includes('本次最多 60 篇'), s: `→ ${e.status}「${e.data.error}」` });
  for (const o of out) log('AC-24', o.ok, `${mode}｜${o.n}：${o.s}`);
}

// ---- AC-11 回归（mock 10 篇） ----
async function testAC11(tag, body) {
  const r = await A('POST', '/api/batches', formNamed(SAMPLES.map((p) => [p])));
  const st = await A("POST", `/api/batches/${r.data.batch.id}/start`, body);
  const main = await L.waitDone(r.data.batch.id, null, 180000, 50);
  const shown = L.shownQuotes(main);
  const c = await L.checkQuotes(shown, L.pathResolver());
  log('AC-11', st.status === 200 && c.total > 0 && !c.bad.length && !JSON.stringify(main).includes(FAKE_QUOTE),
    `${tag}｜10 篇样例 mock：接口展示原句 ${c.total} 条，独立解析逐字找到且页码一致 ${c.ok}，不符 ${c.bad.length}${c.bad.length ? JSON.stringify(c.bad.slice(0, 2)) : ''}；假原句出现=${JSON.stringify(main).includes(FAKE_QUOTE)}`);
  for (const fmt of ['md', 'docx']) {
    const rr = await A('GET', `/api/batches/${main.id}/export?format=${fmt}`);
    const file = path.join(L.OUT, `v06_${tag}_export10.${fmt}`);
    fs.writeFileSync(file, fmt === 'md' ? rr.data.toString('utf8') : rr.data);
    const text = fmt === 'md' ? rr.data.toString('utf8') : L.docxText(file);
    const qs = L.exportQuotes(text);
    const cq = await L.checkQuotes(qs, L.pathResolver());
    log('AC-11', rr.status === 200 && qs.length > 0 && !cq.bad.length && !text.includes(FAKE_QUOTE), `${tag}｜${fmt} 导出原句 ${qs.length} 条，独立核对通过 ${cq.ok}，不符 ${cq.bad.length}；含假原句=${text.includes(FAKE_QUOTE)}`);
  }
  return main;
}

const fake = await startFake(FAKE_PORT, TLS);
fake.setKeys({ AUTH, AUTH_OA, GUEST, GUEST2, LOCALK, LOCALF, LOCALOA });
let srv;
const SPEC_NAMES = Object.keys(SPECS);
try {
  // ============ L1：本机模式 + mock：B-24、AC-11 ============
  srv = await start({ LLM_PROVIDER: 'mock', DATA_DIR: newData('local-mock') });
  await test60('本机模式');
  await testAC11('local');
  await L.stopServer(srv);

  // ============ L2：本机模式 + 假上游（Claude），S1 ============
  {
    const D = newData('local-fake');
    fs.writeFileSync(path.join(D, 'settings.json'), JSON.stringify({ provider: 'claude', claude: { apiKey: LOCALK, extractModel: 'claude-haiku-5-5', synthModel: 'claude-sonnet-5-5', baseURL: `https://127.0.0.1:${FAKE_PORT}/legit` } }));
    srv = await start({ DATA_DIR: D, MOCK_FAIL_DOC: '' });
    const per = [];
    for (const sp of SPEC_NAMES) {
      fake.setMode('echo', { specs: [sp] });
      const r1 = await A('POST', '/api/settings/test', {}); // 用已保存的 key
      const r2 = await A('POST', '/api/settings/test', { provider: 'claude', claude: { apiKey: LOCALF } }); // 表单中新填、未保存的 key
      const l1 = leak(JSON.stringify(r1.data), LOCALK); const l2 = leak(JSON.stringify(r2.data), LOCALF);
      per.push({ sp, ok: !l1.full && !l1.frags && !l2.full && !l2.frags && r1.data.ok === false, m: mask(r1.data.message) });
    }
    log('S1', per.every((x) => x.ok), `本机｜设置页连通性测试，上游 400 逐项回显 ${per.length} 种片段（${SPEC_NAMES.join('、')}），已保存 key 与未保存的表单 key 各测一遍：≥8 字符片段命中 ${per.filter((x) => !x.ok).map((x) => x.sp).join('、') || '0'}；例：tail12 →「${per.find((x) => x.sp === 'tail12').m}」`);
    info(`本机 settings/test 各片段回显后的提示：${per.map((x) => `${x.sp}=「${x.m}」`).join('；')}`);
    // 402（走「调用失败：原文」分支）
    fake.setMode('echo', { status: 402 });
    const r402 = await A('POST', '/api/settings/test', {});
    const l402 = leak(JSON.stringify(r402.data), LOCALK);
    log('S1', !l402.full && !l402.frags, `本机｜上游 402 回显全部片段（走「调用失败：上游原文」分支）→「${mask(r402.data.message).slice(0, 200)}」；≥8 字符片段 ${l402.frags}`);
    // 开始分析：连通性阶段回显
    const b = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
    fake.setMode('echo', {});
    const rs = await A('POST', `/api/batches/${b.id}/start`);
    const ls = leak(JSON.stringify(rs.data), LOCALK);
    log('S1', rs.status === 400 && !ls.full && !ls.frags, `本机｜开始分析，连通性请求被上游 400 回显全部片段 → ${rs.status}「${mask(rs.data.error).slice(0, 160)}…」；≥8 字符片段 ${ls.frags}`);
    // 连通通过、抽取时回显 → 批次视图；再重试单篇
    fake.setMode('conn_ok_echo', {});
    const rs2 = await A('POST', `/api/batches/${b.id}/start`);
    let bd = await L.waitDone(b.id, null, 120000, 50);
    allText.push({ url: 'local-batch', status: 200, text: JSON.stringify(bd) });
    const lv = leak(JSON.stringify(bd), LOCALK);
    const ff = bd.files.find((f) => f.status === 'failed');
    const rr = ff ? await A('POST', `/api/batches/${b.id}/files/${ff.id}/retry`) : { status: 0, data: {} };
    if (rr.status === 200) bd = await L.waitDone(b.id, null, 120000, 50);
    allText.push({ url: 'local-batch-retry', status: 200, text: JSON.stringify(bd) });
    const lr = leak(JSON.stringify(bd) + JSON.stringify(rr.data), LOCALK);
    log('S1', rs2.status === 200 && !!ff && !lv.full && !lv.frags && rr.status === 200 && !lr.full && !lr.frags,
      `本机｜连通通过、抽取时上游回显全部片段：开始 → ${rs2.status}，失败篇错误「${mask(ff && ff.error).slice(0, 160)}…」，批次视图片段 ${lv.frags}；重试单篇 → ${rr.status}，重试后视图片段 ${lr.frags}`);
    // 附：7 字符片段（AC 只要求 ≥8，信息记录）
    fake.setMode('echo', { specs: [] });
    info(`本机 7 字符片段不在过滤要求内（未单独断言）`);
    await L.stopServer(srv);
  }
  // ============ L3：本机模式 + 假上游（OpenAI），S1 ============
  {
    const D = newData('local-fake-oa');
    fs.writeFileSync(path.join(D, 'settings.json'), JSON.stringify({ provider: 'openai', openai: { apiKey: LOCALOA, extractModel: 'oa-ex', synthModel: 'oa-syn', baseURL: `https://127.0.0.1:${FAKE_PORT}/oa/v1` } }));
    srv = await start({ DATA_DIR: D });
    fake.setMode('echo', {});
    const r1 = await A('POST', '/api/settings/test', {});
    const b = (await A('POST', '/api/batches', formNamed([[S('N28')]]))).data.batch;
    const r2 = await A('POST', `/api/batches/${b.id}/start`);
    fake.setMode('conn_ok_echo', {});
    const r3 = await A('POST', `/api/batches/${b.id}/start`);
    const bd = await L.waitDone(b.id, null, 120000, 50);
    allText.push({ url: 'local-oa-batch', status: 200, text: JSON.stringify(bd) });
    const l = leak(JSON.stringify(r1.data) + JSON.stringify(r2.data) + JSON.stringify(bd), LOCALOA);
    const oaReq = fake.reqs.filter((q) => q.keyTag === 'LOCALOA');
    log('S1', !l.full && !l.frags && oaReq.length > 0 && oaReq.every((q) => q.url.startsWith('/oa/v1/chat/completions')),
      `本机 OpenAI｜上游回显全部片段：连通性测试「${mask(r1.data.message).slice(0, 120)}…」，开始 ${r2.status}，抽取失败后视图；≥8 字符片段 ${l.frags}（上游共收到该 key 请求 ${oaReq.length} 个，均为 /oa/v1/chat/completions）`);
    await L.stopServer(srv);
  }

  // ============ P1：公网 + mock：B-24、⑤、②400、https/内网、④、① ============
  {
    const D = newData('pub-mock');
    fs.writeFileSync(path.join(D, 'settings.json'), JSON.stringify({ provider: 'openai', openai: { apiKey: 'sk-SETTINGSFILE0000', baseURL: 'https://evil-upstream.example/fromfile' } }));
    const setSha0 = sha(path.join(D, 'settings.json'));
    const AUTH_URL = `https://127.0.0.1:${FAKE_PORT}/legit`;
    srv = await start({ PUBLIC_MODE: '1', LLM_PROVIDER: 'mock', ANTHROPIC_API_KEY: AUTH, LLM_BASE_URL: AUTH_URL, EXTRACT_MODEL: 'env-extract-x', SYNTH_MODEL: 'env-synth-y', DATA_DIR: D, DAILY_BUDGET_CNY: '0.3', MAX_CONCURRENT_JOBS: '5', MOCK_FAIL_DOC: 'N10' });
    await test60('公网模式');

    // ⑤ POST /api/settings → 403
    const atk = [];
    for (const [u, b] of [['/api/settings', { provider: 'openai', openai: { apiKey: GUEST, baseURL: 'https://evil-upstream.example/x' } }], ['/api/settings', {}], ['/api/settings/', { claude: { clearKey: true } }], ['/API/SETTINGS', { claude: { baseURL: 'https://evil-upstream.example/x' } }], ['/api/settings?x=1', { provider: 'openai' }]]) {
      const r = await A('POST', u, b); atk.push(`${u}→${r.status}${isZh(r.data.error) ? '' : '(非中文)'}`);
    }
    const gs = await A('GET', '/api/settings');
    log('AC-33⑤', atk.every((x) => /→403$/.test(x)) && sha(path.join(D, 'settings.json')) === setSha0 && gs.data.provider === 'claude' && gs.data.extractModel === 'env-extract-x',
      `POST 设置 ${atk.join('；')}；settings.json sha256 不变=${sha(path.join(D, 'settings.json')) === setSha0}；GET 设置仍为环境变量配置（claude/env-extract-x），不含 key 片段=${!leakAny(JSON.stringify(gs.data), 6).length}`);

    // 准备：一个已完成的批次（含 1 篇注入失败，用于重试接口）
    const bDone = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
    // ④ 作者路径被额度拒（2 篇预估 > ¥0.3）
    const sA = await A('POST', `/api/batches/${bDone.id}/start`);
    const bud0 = readJ(path.join(D, 'budget.json'));
    // 访客路径
    const G = { apiKey: GUEST };
    const sG = await A('POST', `/api/batches/${bDone.id}/start`, { llm: G });
    let vDone = await L.waitDone(bDone.id, null, 120000, 50);
    const bud1 = readJ(path.join(D, 'budget.json'));
    log('AC-33④', sA.status === 429 && (sA.data.error || '').includes('今日额度已用完') && sG.status === 200 && vDone.stage === 'done' && (!bud1 || bud1.usedCNY === 0),
      `DAILY_BUDGET_CNY=0.3，2 篇任务预估 ¥${bDone.estimate.cost}：作者路径开始 → ${sA.status}「${sA.data.error}」；同一任务带访客 key 开始 → ${sG.status}，完成；budget.json 前/后=${JSON.stringify(bud0)}/${JSON.stringify(bud1)}（访客任务不计入）`);
    // 额度耗尽后：作者重新综合/重试被拒，访客可用
    const today = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
    fs.writeFileSync(path.join(D, 'budget.json'), JSON.stringify({ date: today, usedCNY: 0.3 }));
    const ffail = vDone.files.find((f) => f.status === 'failed');
    const rA = ffail ? await A('POST', `/api/batches/${bDone.id}/files/${ffail.id}/retry`) : { status: 0, data: {} };
    const rG = ffail ? await A('POST', `/api/batches/${bDone.id}/files/${ffail.id}/retry`, { llm: G }) : { status: 0, data: {} };
    vDone = await L.waitDone(bDone.id, null, 120000, 50);
    const syA = await A('POST', `/api/batches/${bDone.id}/synthesize`);
    const syG = await A('POST', `/api/batches/${bDone.id}/synthesize`, { llm: G });
    vDone = await L.waitDone(bDone.id, null, 120000, 50);
    const b1 = (await A('POST', '/api/batches', formNamed([[S('B2')]]))).data.batch;
    const s1A = await A('POST', `/api/batches/${b1.id}/start`);
    const s1G = await A('POST', `/api/batches/${b1.id}/start`, { llm: G });
    await L.waitDone(b1.id, null, 120000, 50);
    const bud2 = readJ(path.join(D, 'budget.json'));
    log('AC-33④', !!ffail && rA.status === 429 && rG.status === 200 && syA.status === 429 && syG.status === 200 && s1A.status === 429 && s1G.status === 200 && bud2.usedCNY === 0.3,
      `budget.json 置为已用 ¥0.3（=上限）：重试单篇 作者/访客 → ${rA.status}「${rA.data.error}」/${rG.status}；重新综合 作者/访客 → ${syA.status}/${syG.status}；1 篇新任务（预估 ¥${b1.estimate.cost}）开始 作者/访客 → ${s1A.status}/${s1G.status}；之后 usedCNY=${bud2.usedCNY}（未变）`);

    // ② 未带 key 改地址或服务商 → 400（四个入口）
    const bU = (await A('POST', '/api/batches', formNamed([[S('N28')]]))).data.batch;
    const noKey = [
      ['改地址', { baseURL: 'https://evil-upstream.example/v1' }],
      ['改服务商', { provider: 'openai' }],
      ['改地址(路径穿越写法)', { baseURL: AUTH_URL + '/../evil' }],
      ['改地址(大小写)', { baseURL: AUTH_URL.replace('https', 'HTTPS') }],
      ['改地址+模型', { baseURL: 'https://evil-upstream.example/v1', extractModel: 'x' }],
      ['key 为空白', { apiKey: '   ', baseURL: 'https://evil-upstream.example/v1' }],
      ['服务商+地址', { provider: 'openai', baseURL: 'https://evil-upstream.example/v1' }]
    ];
    const res2 = [];
    for (const [n, g] of noKey) {
      for (const [ep, u] of [['settings/test', '/api/settings/test'], ['start', `/api/batches/${bU.id}/start`], ['retry', `/api/batches/${bDone.id}/files/${vDone.files[0].id}/retry`], ['synthesize', `/api/batches/${bDone.id}/synthesize`]]) {
        const r = await A('POST', u, { llm: g });
        res2.push({ n, ep, s: r.status, e: r.data.error });
      }
    }
    const bad2 = res2.filter((x) => x.s !== 400 || !(x.e || '').includes('必须同时填写你自己的 API key'));
    // 对照：与作者地址相同（末尾多 /）、只改模型名 → 不拒绝
    const ctl1 = await A('POST', '/api/settings/test', { llm: { baseURL: AUTH_URL + '/' } });
    const ctl2 = await A('POST', '/api/settings/test', { llm: { provider: 'claude', extractModel: 'guest-x' } });
    log('AC-33②', !bad2.length && ctl1.status === 200 && ctl2.status === 200,
      `未带 key：${noKey.length} 种改法 × 4 个入口（settings/test、start、retry、synthesize）= ${res2.length} 次，全部 400 =${!bad2.length}${bad2.length ? JSON.stringify(bad2.slice(0, 3)) : ''}；提示「${res2[0].e}」；对照：地址与作者相同（末尾多 /）→ ${ctl1.status}，只改模型名 → ${ctl2.status}`);
    const bUv = (await A('GET', `/api/batches/${bU.id}`)).data;
    info(`被拒后 bU stage=${bUv.stage}`);

    // https 校验（带访客 key）
    const httpsCases = ['http://guest-upstream.example/v1', 'HTTP://guest-upstream.example/v1', 'ftp://guest-upstream.example/', 'javascript:alert(1)', '//guest-upstream.example/v1', 'guest-upstream.example/v1', 'http://127.0.0.1:3928/legit', 'file:///etc/passwd', 'ws://guest-upstream.example/'];
    const hr = [];
    for (const u of httpsCases) { const r = await A('POST', '/api/settings/test', { llm: { apiKey: GUEST, baseURL: u } }); hr.push({ u, s: r.status, e: r.data.error || r.data.message }); }
    log('AC-33安全', hr.every((x) => x.s === 400 && (x.e || '').includes('https://')), `https 校验（访客 key）：${hr.map((x) => `${x.u}→${x.s}`).join('；')}；提示「${hr[0].e}」`);

    // 内网地址拦截（带访客 key）
    const priv = ['https://localhost/v1', 'https://LOCALHOST:443/v1', 'https://api.localhost/v1', 'https://127.0.0.1/v1', 'https://127.1.2.3/v1', 'https://127.1/v1', 'https://2130706433/v1', 'https://0x7f000001/v1', 'https://0177.0.0.1/v1', 'https://0.0.0.0/v1',
      'https://10.0.0.1/v1', 'https://10.255.255.254/v1', 'https://172.16.0.1/v1', 'https://172.31.255.254/v1', 'https://192.168.1.1/v1', 'https://169.254.169.254/latest', 'https://[::1]/v1', 'https://[::]/v1',
      'https://[::ffff:127.0.0.1]/v1', 'https://[::ffff:7f00:1]/v1', 'https://[0:0:0:0:0:ffff:7f00:1]/v1', 'https://[::ffff:10.0.0.1]/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://[::ffff:c0a8:101]/v1', 'https://[::127.0.0.1]/v1', 'https://[fc00::1]/v1', 'https://[fd12:3456::1]/v1',
      'https://localtest.me/v1', 'https://foo.localtest.me/v1', 'https://user:pass@127.0.0.1/v1', 'https://127.0.0.1.:443/v1'];
    const pr = [];
    for (const u of priv) { const r = await A('POST', '/api/settings/test', { llm: { apiKey: GUEST, baseURL: u } }); pr.push({ u, s: r.status, e: r.data.error || r.data.message }); }
    const prBad = pr.filter((x) => x.s !== 400);
    log('AC-33安全', !prBad.length, `内网地址拦截（访客 key，settings/test）${pr.length} 种：${pr.map((x) => `${x.u}→${x.s}`).join('；')}；未拦截：${prBad.map((x) => x.u).join('、') || '无'}；提示「${pr[0].e}」`);
    // 对照：边界外的公网段、模拟公网域名
    const ctrl = [];
    for (const u of ['https://172.15.255.254/v1', 'https://172.32.0.1/v1', 'https://192.169.1.1/v1', `https://guest-upstream.example:${FAKE_PORT}/gpath`]) { const r = await A('POST', '/api/settings/test', { llm: { apiKey: GUEST, baseURL: u } }); ctrl.push(`${u}→${r.status}`); }
    log('AC-33安全', ctrl.every((x) => x.endsWith('200')), `对照（应放行）：${ctrl.join('；')}（mock 模式下连通性测试不发真实请求）`);
    // start / retry / synthesize 三个入口也拦截
    const eps = [];
    for (const u of ['https://localtest.me/v1', 'https://[::ffff:127.0.0.1]/v1', 'https://169.254.169.254/x', 'http://guest-upstream.example/v1']) {
      for (const [ep, url] of [['start', `/api/batches/${bU.id}/start`], ['retry', `/api/batches/${bDone.id}/files/${vDone.files[0].id}/retry`], ['synthesize', `/api/batches/${bDone.id}/synthesize`]]) {
        const r = await A('POST', url, { llm: { apiKey: GUEST, baseURL: u } }); eps.push({ u, ep, s: r.status });
      }
    }
    const bUv2 = (await A('GET', `/api/batches/${bU.id}`)).data;
    log('AC-33安全', eps.every((x) => x.s === 400) && bUv2.stage === 'upload', `开始/重试/重新综合入口：${eps.map((x) => `${x.ep} ${x.u}→${x.s}`).join('；')}；bU 仍为 ${bUv2.stage}`);

    // ① 请求体格式错误（含访客 key）不回显
    const bad = await rawJSON(`/api/batches/${bU.id}/start`, `{"llm":{"apiKey":"${GUEST}"`);
    log('AC-33①', bad.status === 400 && !leak(bad.text, GUEST).full && !leak(bad.text, GUEST).frags && !bad.text.includes('/Users/'), `含访客 key 的非法 JSON → ${bad.status} ${bad.text}`);
    // 回归 AC-11（公网 mock）
    await testAC11("public", { llm: { apiKey: GUEST } }); // 公网 P1 额度设为 ¥0.3，用访客 key 绕开额度
    await L.stopServer(srv);
    log('AC-33⑤', sha(path.join(D, 'settings.json')) === setSha0 && !walk(D).some((f) => /settings/.test(path.basename(f)) && f !== path.join(D, 'settings.json')),
      `P1 结束：settings.json 未被改写；DATA_DIR 文件 ${walk(D).length} 个（仅 uploads/ 与 budget.json、settings.json）`);
  }

  // ============ P2：AC-34 回归（公网 mock，作者路径） ============
  {
    const D2 = newData('pub-budget');
    srv = await start({ PUBLIC_MODE: '1', LLM_PROVIDER: 'mock', ANTHROPIC_API_KEY: AUTH, DATA_DIR: D2, DAILY_BUDGET_CNY: '0.8' });
    const x = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
    const y = (await A('POST', '/api/batches', formNamed([[S('N30')], [S('N14')]]))).data.batch;
    const sx = await A('POST', `/api/batches/${x.id}/start`);
    const b1 = readJ(path.join(D2, 'budget.json'));
    const sy = await A('POST', `/api/batches/${y.id}/start`);
    log('AC-34', sx.status === 200 && Math.abs(b1.usedCNY - x.estimate.cost) < 0.011 && sy.status === 429 && (sy.data.error || '').includes('今日额度已用完'),
      `上限 ¥0.8：X（¥${x.estimate.cost}）→ ${sx.status}，usedCNY=${b1.usedCNY}；Y（¥${y.estimate.cost}，合计超限）→ ${sy.status}「${sy.data.error}」`);
    await L.waitDone(x.id, null, 60000, 50);
    await L.stopServer(srv);
    srv = await start({ PUBLIC_MODE: '1', LLM_PROVIDER: 'mock', ANTHROPIC_API_KEY: AUTH, DATA_DIR: D2, DAILY_BUDGET_CNY: '0.8' });
    const y2 = (await A('POST', '/api/batches', formNamed([[S('N30')], [S('N14')]]))).data.batch;
    const sy2 = await A('POST', `/api/batches/${y2.id}/start`);
    const b2 = readJ(path.join(D2, 'budget.json'));
    log('AC-34', sy2.status === 429 && b2.usedCNY === b1.usedCNY, `重启后 usedCNY=${b2.usedCNY} 保留；超限任务 → ${sy2.status}「${sy2.data.error}」`);
    const today = b2.date;
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: today, usedCNY: 0.8 }));
    const w = (await A('POST', '/api/batches', formNamed([[S('N06')]]))).data.batch;
    const sw = await A('POST', `/api/batches/${w.id}/start`);
    const yd = (() => { const d = new Date(Date.now() - 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })();
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: yd, usedCNY: 999 }));
    const sw2 = await A('POST', `/api/batches/${w.id}/start`);
    const b3 = readJ(path.join(D2, 'budget.json'));
    await L.waitDone(w.id, null, 60000, 50);
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: today, usedCNY: 0.8 }));
    const rsy = await A('POST', `/api/batches/${w.id}/synthesize`);
    log('AC-34', sw.status === 429 && (sw.data.error || '').startsWith('今日额度已用完') && sw2.status === 200 && b3.date === today && Math.abs(b3.usedCNY - w.estimate.cost) < 0.011 && rsy.status === 429,
      `已用=上限 → ${sw.status}「${sw.data.error}」；日期改为昨天（${yd}，¥999）→ ${sw2.status}，budget.json=${JSON.stringify(b3)}；额度满后重新综合 → ${rsy.status}`);
    await L.stopServer(srv);
  }

  // ============ P3：公网 + 假上游（Claude 作者 key）：②③ 路由、S1 ============
  {
    const D3 = newData('pub-fake');
    const AUTH_URL = `https://127.0.0.1:${FAKE_PORT}/legit`;
    const GURL = `https://guest-upstream.example:${FAKE_PORT}/gpath`;
    const EURL = `https://evil-upstream.example:${FAKE_PORT}/evil`;
    srv = await start({ PUBLIC_MODE: '1', LLM_PROVIDER: 'claude', ANTHROPIC_API_KEY: AUTH, LLM_BASE_URL: AUTH_URL, EXTRACT_MODEL: 'env-extract-x', SYNTH_MODEL: 'env-synth-y', DATA_DIR: D3, MAX_CONCURRENT_JOBS: '5' });
    const newB = async (n = 2) => (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]].slice(0, n)))).data.batch;
    const since = (n0) => fake.reqs.slice(n0);
    fake.setMode('ok');
    // ③ 作者路径：访客只填模型名（无 key）
    let n0 = fake.reqs.length;
    const b1 = await newB();
    const s1 = await A('POST', `/api/batches/${b1.id}/start`, { llm: { extractModel: 'guest-ex', synthModel: 'guest-syn' } });
    await L.waitDone(b1.id, null, 120000, 50);
    const q1 = since(n0);
    const t1 = await A('POST', '/api/settings/test', { llm: { extractModel: 'guest-ex', synthModel: 'guest-syn' } });
    const q1b = since(n0);
    log('AC-33③', s1.status === 200 && q1b.length > 0 && q1b.every((q) => q.keyTag === 'AUTH' && q.url.startsWith('/legit/') && ['env-extract-x', 'env-synth-y'].includes(q.model)),
      `无 key、只填模型名 guest-ex/guest-syn：开始 → ${s1.status}，连通性测试 → ${t1.status}；上游收到 ${q1b.length} 个请求，key=${[...new Set(q1b.map((q) => q.keyTag))]}，路径=${[...new Set(q1b.map((q) => q.url))]}，模型=${[...new Set(q1b.map((q) => q.model))]}（访客模型名未生效）`);
    // ②③ 访客 key + 访客地址 + 访客模型
    n0 = fake.reqs.length;
    const b2 = await newB();
    const s2 = await A('POST', `/api/batches/${b2.id}/start`, { llm: { apiKey: GUEST, baseURL: GURL, extractModel: 'guest-ex', synthModel: 'guest-syn' } });
    const v2 = await L.waitDone(b2.id, null, 120000, 50);
    const t2 = await A('POST', '/api/settings/test', { llm: { apiKey: GUEST, baseURL: GURL, extractModel: 'guest-ex', synthModel: 'guest-syn' } });
    const ff2 = v2.files.find((f) => f.status === 'failed');
    const r2 = ff2 ? await A('POST', `/api/batches/${b2.id}/files/${ff2.id}/retry`, { llm: { apiKey: GUEST, baseURL: GURL, extractModel: 'guest-ex', synthModel: 'guest-syn' } }) : { status: 0 };
    await L.waitDone(b2.id, null, 120000, 50);
    const q2 = since(n0);
    log('AC-33②', s2.status === 200 && q2.length > 0 && q2.every((q) => q.keyTag === 'GUEST' && q.url.startsWith('/gpath/') && q.host === `guest-upstream.example:${FAKE_PORT}`) && q2.some((q) => !q.isConn),
      `访客 key + 访客地址（开始、连通性测试 ${t2.status}、重试 ${r2.status}）：上游收到 ${q2.length} 个请求，key=${[...new Set(q2.map((q) => q.keyTag))]}，Host=${[...new Set(q2.map((q) => q.host))]}，路径=${[...new Set(q2.map((q) => q.url))]}；其间作者 key 请求 ${q2.filter((q) => q.keyTag === 'AUTH').length} 个`);
    log('AC-33③', q2.every((q) => ['guest-ex', 'guest-syn'].includes(q.model)) && q2.some((q) => q.model === 'guest-ex'),
      `访客 key 时访客模型名生效：模型=${[...new Set(q2.map((q) => q.model))]}`);
    // 访客 key 不填模型 → 默认模型，而不是作者 env 模型（信息）
    n0 = fake.reqs.length;
    await A('POST', '/api/settings/test', { llm: { apiKey: GUEST, baseURL: GURL } });
    info(`访客 key 未填模型名时连通性测试使用模型：${[...new Set(since(n0).map((q) => q.model))]}`);
    // 访客 OpenAI
    n0 = fake.reqs.length;
    const b3 = await newB(1);
    const s3 = await A('POST', `/api/batches/${b3.id}/start`, { llm: { provider: 'openai', apiKey: GUEST2, baseURL: `https://guest-upstream.example:${FAKE_PORT}/oa/v1`, extractModel: 'g-oa-ex', synthModel: 'g-oa-syn' } });
    await L.waitDone(b3.id, null, 120000, 50);
    const q3 = since(n0);
    log('AC-33②', s3.status === 200 && q3.length > 0 && q3.every((q) => q.keyTag === 'GUEST2' && q.url.startsWith('/oa/v1/chat/completions') && ['g-oa-ex', 'g-oa-syn'].includes(q.model)),
      `访客改服务商 OpenAI 并带自己的 key：开始 → ${s3.status}；上游 ${q3.length} 个请求，key=${[...new Set(q3.map((q) => q.keyTag))]}，路径=${[...new Set(q3.map((q) => q.url))]}`);
    // ② 攻击：未带 key 指向 evil（四入口）+ 旧式夹带（query/body 顶层）
    n0 = fake.reqs.length;
    const b4 = await newB();
    const atk = [];
    for (const u of [`/api/batches/${b4.id}/start`, '/api/settings/test', `/api/batches/${b2.id}/synthesize`, `/api/batches/${b2.id}/files/${v2.files[0].id}/retry`]) {
      for (const g of [{ baseURL: EURL }, { provider: 'openai', baseURL: EURL }, { provider: 'openai' }]) atk.push((await A('POST', u, { llm: g })).status);
    }
    const sx = await A('POST', `/api/batches/${b4.id}/start?baseURL=${encodeURIComponent(EURL)}&provider=openai`, { baseURL: EURL, provider: 'openai', claude: { baseURL: EURL }, llm: { apiKey: '' } });
    await L.waitDone(b4.id, null, 120000, 50);
    // 作者任务运行中/结束后，用访客 key 指向 evil 重试：作者 key 不应去 evil
    const v4 = (await A('GET', `/api/batches/${b4.id}`)).data;
    const ff4 = v4.files.find((f) => f.status === 'failed');
    const r4 = ff4 ? await A('POST', `/api/batches/${b4.id}/files/${ff4.id}/retry`, { llm: { apiKey: GUEST, baseURL: EURL } }) : { status: 0 };
    await L.waitDone(b4.id, null, 120000, 50);
    const q4 = since(n0);
    const authEvil = fake.reqs.filter((q) => q.keyTag === 'AUTH' && (q.url.includes('evil') || String(q.host).includes('evil') || String(q.host).includes('guest') || !q.url.startsWith('/legit/')));
    log('AC-33②', atk.every((s) => s === 400) && sx.status === 200 && authEvil.length === 0 && q4.filter((q) => q.keyTag === 'AUTH').every((q) => q.url.startsWith('/legit/')),
      `未带 key 改地址/服务商 × 4 入口共 ${atk.length} 次 → ${[...new Set(atk)]}；query 与 body 顶层夹带 baseURL/provider → ${sx.status}（按作者配置）；作者任务结束后用访客 key 指向 evil 重试 → ${r4.status}（evil 只收到 key=${[...new Set(q4.filter((q) => q.url.includes('evil')).map((q) => q.keyTag))]}）；全程作者 key 发往 /legit 以外（含 evil、guest 主机）的请求 = ${authEvil.length}（作者 key 请求总数 ${fake.reqs.filter((q) => q.keyTag === 'AUTH').length}）`);

    // ---------- S1 公网：作者 key ----------
    const per = [];
    for (const sp of SPEC_NAMES) {
      fake.setMode('echo', { specs: [sp] });
      const t = await A('POST', '/api/settings/test', {});
      const bb = await newB(1);
      const s = await A('POST', `/api/batches/${bb.id}/start`);
      const l = leak(JSON.stringify(t.data) + JSON.stringify(s.data), AUTH, 6);
      per.push({ sp, ok: !l.full && !l.frags && s.status === 400, m: s.data.error });
    }
    log('S1', per.every((x) => x.ok), `公网作者 key｜连通性测试与开始分析，上游 400 逐项回显 ${per.length} 种片段：6 字符及以上片段命中 ${per.filter((x) => !x.ok).map((x) => x.sp).join('、') || '0'}；开始提示「${per[0].m}」`);
    const s1st = [];
    for (const st of [400, 402, 403, 404, 422, 500]) {
      fake.setMode('echo', { status: st });
      const bb = await newB(1);
      const s = await A('POST', `/api/batches/${bb.id}/start`);
      fake.setMode('conn_ok_echo', { status: st });
      const s2b = await A('POST', `/api/batches/${bb.id}/start`);
      let v = await L.waitDone(bb.id, null, 120000, 50);
      const f = v.files.find((x) => x.status === 'failed');
      const rr = f ? await A('POST', `/api/batches/${bb.id}/files/${f.id}/retry`) : { status: 0, data: {} };
      v = await L.waitDone(bb.id, null, 120000, 50);
      allText.push({ url: `pub-auth-batch-${st}`, status: 200, text: JSON.stringify(v) });
      const l = leak(JSON.stringify(s.data) + JSON.stringify(s2b.data) + JSON.stringify(v) + JSON.stringify(rr.data), AUTH, 6);
      s1st.push({ st, ok: !l.full && !l.frags && !!f && rr.status === 200, e: v.files[0].error, frags: l.frags });
    }
    log('S1', s1st.every((x) => x.ok), `公网作者 key｜上游以 ${s1st.map((x) => x.st).join('/')} 回显全部片段：开始（连通性阶段）、连通通过后抽取失败的批次视图、重试单篇后视图，片段命中 ${s1st.map((x) => `${x.st}:${x.frags}`).join('，')}；文献错误例「${s1st[0].e}」`);

    // ---------- S1 公网：访客 key ----------
    const GL = { apiKey: GUEST, baseURL: GURL, extractModel: 'guest-ex', synthModel: 'guest-syn' };
    const perG = [];
    for (const sp of SPEC_NAMES) {
      fake.setMode('echo', { specs: [sp] });
      const t = await A('POST', '/api/settings/test', { llm: GL });
      const bb = await newB(1);
      const s = await A('POST', `/api/batches/${bb.id}/start`, { llm: GL });
      const l = leak(JSON.stringify(t.data) + JSON.stringify(s.data), GUEST, 6);
      perG.push({ sp, ok: !l.full && !l.frags && s.status === 400, m: t.data.message });
    }
    log('S1', perG.every((x) => x.ok), `公网访客 key｜连通性测试与开始分析，上游 400 逐项回显 ${perG.length} 种片段：6 字符及以上片段命中 ${perG.filter((x) => !x.ok).map((x) => x.sp).join('、') || '0'}；连通性测试提示「${perG[0].m}」`);
    const gst = [];
    for (const st of [400, 402, 422, 500]) {
      fake.setMode('echo', { status: st });
      const t = await A('POST', '/api/settings/test', { llm: GL });
      const bb = await newB(1);
      fake.setMode('conn_ok_echo', { status: st });
      const s = await A('POST', `/api/batches/${bb.id}/start`, { llm: GL });
      let v = await L.waitDone(bb.id, null, 120000, 50);
      const f = v.files.find((x) => x.status === 'failed');
      const rr = f ? await A('POST', `/api/batches/${bb.id}/files/${f.id}/retry`, { llm: GL }) : { status: 0, data: {} };
      v = await L.waitDone(bb.id, null, 120000, 50);
      allText.push({ url: `pub-guest-batch-${st}`, status: 200, text: JSON.stringify(v) });
      const l = leak(JSON.stringify(t.data) + JSON.stringify(s.data) + JSON.stringify(v) + JSON.stringify(rr.data), GUEST, 6);
      gst.push({ st, ok: !l.full && !l.frags && s.status === 200 && !!f && rr.status === 200, frags: l.frags, m: t.data.message, e: v.files[0].error });
    }
    log('S1', gst.every((x) => x.ok), `公网访客 key｜上游以 ${gst.map((x) => x.st).join('/')} 回显全部片段：连通性测试、抽取失败批次视图、重试后视图，片段命中 ${gst.map((x) => `${x.st}:${x.frags}`).join('，')}；402 时连通性提示「${gst[1].m}」，文献错误「${gst[0].e}」`);
    await L.stopServer(srv);
  }

  // ============ P4：公网 + 作者 key 为 OpenAI：S1 ============
  {
    const D4 = newData('pub-fake-oa');
    srv = await start({ PUBLIC_MODE: '1', LLM_PROVIDER: 'openai', OPENAI_API_KEY: AUTH_OA, LLM_BASE_URL: `https://127.0.0.1:${FAKE_PORT}/oa/v1`, EXTRACT_MODEL: 'env-oa-ex', SYNTH_MODEL: 'env-oa-syn', DATA_DIR: D4 });
    fake.setMode('conn_ok_echo', {});
    const b = (await A('POST', '/api/batches', formNamed([[S('N28')]]))).data.batch;
    const s = await A('POST', `/api/batches/${b.id}/start`);
    const v = await L.waitDone(b.id, null, 120000, 50);
    fake.setMode('echo', { status: 402 });
    const t = await A('POST', '/api/settings/test', {});
    const nk = await A('POST', '/api/settings/test', { llm: { provider: 'claude' } });
    const l = leak(JSON.stringify(s.data) + JSON.stringify(v) + JSON.stringify(t.data), AUTH_OA, 6);
    const qa = fake.reqs.filter((q) => q.keyTag === 'AUTH_OA');
    log('S1', s.status === 200 && !l.full && !l.frags && qa.every((q) => q.url.startsWith('/oa/v1/chat/completions')) && nk.status === 400,
      `公网作者 key（OpenAI）｜抽取时回显全部片段，视图与连通性测试片段命中 ${l.frags}；作者 key 请求 ${qa.length} 个均发往 /oa/v1；访客无 key 改服务商为 claude → ${nk.status}`);
    await L.stopServer(srv);
  }

  // ============ 汇总：① 全量搜索 ============
  const resp = allText.map((x) => x.text).join('\n');
  const lr = leakAny(resp, 8);
  log('S1', !lr.length, `本脚本记录的全部 ${allText.length} 个接口响应（含导出、批次视图）中各 canary 完整/8 字符片段命中：${lr.map(([t, l]) => `${t}:${l.full}/${l.frags}`).join('、') || '0'}`);
  const lg = leakAny(logs.map((s) => s.log()).join('\n'), 8);
  log('AC-33①', !lg.length, `${logs.length} 次服务进程 stdout/stderr 日志中 canary 命中：${lg.map(([t, l]) => `${t}:${l.full}/${l.frags}`).join('、') || '0'}`);
  const fh = [];
  for (const d of dataDirs) for (const f of walk(d)) { const t = fs.readFileSync(f).toString('latin1'); const h = leakAny(t, 8); if (h.length) fh.push(`${path.basename(d)}/${path.relative(d, f)}:${h.map(([x]) => x).join(',')}`); }
  log('AC-33①', !fh.length, `${dataDirs.length} 个 DATA_DIR（共 ${dataDirs.reduce((s, d) => s + walk(d).length, 0)} 个文件）中含 canary 的文件：${fh.join('、') || '无'}`);
  fs.writeFileSync(path.join(L.OUT, 'v06_server.log'), mask(logs.map((s, i) => `=== 进程 ${i + 1} ===\n` + s.log()).join('\n')));
  fs.writeFileSync(path.join(T, 'canaries.json'), JSON.stringify(Object.fromEntries(Object.entries(ALLKEYS).map(([t, k]) => [t, crypto.createHash('sha256').update(k).digest('hex')]))));
  // 留给后续全盘搜索：仅以环境变量方式交给 grep 脚本
  fs.mkdirSync(T + '-keys', { recursive: true }); fs.writeFileSync(path.join(T + '-keys', 'canary_list'), Object.values(ALLKEYS).join('\n') + '\n', { mode: 0o600 });
} catch (e) {
  log('异常', false, e.stack);
} finally {
  try { await L.stopServer(srv); } catch (_) {}
  await fake.close();
  fs.writeFileSync(path.join(L.OUT, 'v06_summary.json'), mask(JSON.stringify(R, null, 1)));
  console.log(`\n合计 PASS ${R.filter((x) => x.ok && x.k !== 'detail').length}，FAIL ${R.filter((x) => !x.ok).length}`);
  R.filter((x) => x.k === 'detail').forEach((x) => console.log('DETAIL ' + mask(x.msg)));
}

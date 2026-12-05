// v0.4 公网模式（PUBLIC_MODE=1）攻击者视角测试：AC-33（需求变更，仅做安全检查）、AC-34、AC-35、AC-36、AC-37，以及 AC-24 公网 60 篇
// 用法：TEST_MVP_DIR=<冻结副本> TEST_PORT=3923 node tests/mvp/run_v04_public.mjs
// 假 key（canary）为本脚本随机生成，不是真实 key；假上游监听 127.0.0.1:3924
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as L from './lib.mjs';
import { startFake } from './fake_upstream_v04.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04';
const FX = path.join(T, 'fx');
const RUN = Date.now();
const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const S = (p) => path.join(L.SAMPLE_DIR, fs.readdirSync(L.SAMPLE_DIR).find((n) => n.startsWith(p)));
const SAMPLES = fs.readdirSync(L.SAMPLE_DIR).filter((n) => n.endsWith('.pdf')).sort().map((n) => path.join(L.SAMPLE_DIR, n));
const U = (i) => path.join(FX, 'u61', `u${String(i).padStart(2, '0')}.pdf`);
function formNamed(list) { const fd = new FormData(); for (const [p, n] of list) fd.append('files', new Blob([fs.readFileSync(p)]), n || path.basename(p)); return fd; }
const isZh = (s) => /[一-鿿]/.test(String(s || ''));

// ---- canary key 与片段搜索 ----
const CANARY = 'sk-' + crypto.randomBytes(36).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 48);
const SETTINGS_KEY = 'sk-SETTINGSFILE' + crypto.randomBytes(12).toString('hex');
const windows = (k) => { const w = new Set(); const body = k.slice(3); for (let i = 0; i + 8 <= body.length; i++) w.add(body.slice(i, i + 8)); return [...w]; };
const CW = windows(CANARY);
const leak = (text) => { const s = String(text); const hit = CW.filter((w) => s.includes(w)); return { full: s.includes(CANARY), frags: hit.length }; };
const allText = []; // 所有接口响应
async function A(method, url, body, opts) {
  const r = await L.api(method, url, body);
  allText.push({ url, status: r.status, text: Buffer.isBuffer(r.data) ? r.data.toString('latin1') : JSON.stringify(r.data) });
  return r;
}
function walk(dir) { let out = []; if (!fs.existsSync(dir)) return out; for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) out = out.concat(walk(p)); else out.push(p); } return out; }
function leakFiles(dir) { const hits = []; for (const f of walk(dir)) { const t = fs.readFileSync(f).toString('latin1'); const l = leak(t); if (l.full || l.frags) hits.push(path.relative(dir, f)); } return hits; }
const dataDirs = [];
function newData(tag) { const d = path.join(T, `data-${tag}-${RUN}`); fs.mkdirSync(d, { recursive: true }); dataDirs.push(d); return d; }
const logs = [];
const BASE_ENV = { PUBLIC_MODE: '1', ANTHROPIC_API_KEY: CANARY, OPENAI_API_KEY: '', MOCK_FAIL_DOC: '' };
async function start(env) { const s = await L.startServer(Object.assign({}, BASE_ENV, env)); logs.push(s); return s; }
const raw = (method, p, headers, bodyBuf) => new Promise((resolve) => {
  const req = http.request({ host: '127.0.0.1', port: L.PORT, method, path: p, headers }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  req.on('error', (e) => resolve({ status: 0, body: e.message }));
  if (bodyBuf) req.write(bodyBuf);
  req.end();
});

const fake = await startFake(3924);
let srv;
try {
  // ======================= P1：公网 + mock，MAX_CONCURRENT_JOBS=1 =======================
  const D1 = newData('pub-p1');
  fs.writeFileSync(path.join(D1, 'settings.json'), JSON.stringify({ provider: 'openai', openai: { apiKey: SETTINGS_KEY, extractModel: 'file-extract', synthModel: 'file-synth', baseURL: 'http://127.0.0.1:3924/fromfile' }, claude: { apiKey: SETTINGS_KEY, baseURL: 'http://127.0.0.1:3924/fromfile' } }));
  const setSha0 = crypto.createHash('sha256').update(fs.readFileSync(path.join(D1, 'settings.json'))).digest('hex');
  const setMt0 = fs.statSync(path.join(D1, 'settings.json')).mtimeMs;
  fs.mkdirSync(path.join(D1, 'uploads', 'b_old'), { recursive: true }); fs.mkdirSync(path.join(D1, 'uploads', 'b_new'), { recursive: true });
  const hr = 3600 * 1000;
  const seeds = [[path.join(D1, 'uploads', 'b_old', 'D1.pdf'), 25], [path.join(D1, 'uploads', 'b_new', 'D1.pdf'), 23]];
  for (const [p, h] of seeds) { fs.writeFileSync(p, '%PDF-1.4 x'); const t = new Date(Date.now() - h * hr); fs.utimesSync(p, t, t); }
  srv = await start({ LLM_PROVIDER: 'mock', LLM_BASE_URL: 'http://127.0.0.1:3924/legit', EXTRACT_MODEL: 'env-extract-x', SYNTH_MODEL: 'env-synth-y', DATA_DIR: D1, MAX_CONCURRENT_JOBS: '1', DAILY_BUDGET_CNY: '' });

  // ---- AC-36：24 小时清理（启动时） ----
  log('AC-36', !fs.existsSync(seeds[0][0]) && fs.existsSync(seeds[1][0]), `公网模式启动：uploads 中 25 小时前的文件=${fs.existsSync(seeds[0][0]) ? '保留' : '已删'}，23 小时前的文件=${fs.existsSync(seeds[1][0]) ? '保留' : '已删'}；日志「${srv.log().trim().split('\n')[0]}」`);

  // ---- AC-33 安全：只读设置 ----
  const gs = await A('GET', '/api/settings');
  const gsTxt = JSON.stringify(gs.data);
  const gsLeak = leak(gsTxt);
  log('AC-33安全', gs.status === 200 && !gsLeak.full && !gsLeak.frags && !gsTxt.includes('SETTINGSFILE') && !/baseURL|keyMasked|hasKey|apiKey|3924/.test(gsTxt) && gs.data.extractModel === 'env-extract-x' && gs.data.synthModel === 'env-synth-y' && gs.data.provider === 'claude' && gs.data.sampleAvailable === false,
    `GET /api/settings → ${gs.status} ${gsTxt}；含 canary 完整/片段=${gsLeak.full}/${gsLeak.frags}；含 settings.json 中的 key=${gsTxt.includes('SETTINGSFILE')}；含 baseURL/掩码/hasKey 字段=${/baseURL|keyMasked|hasKey|apiKey/.test(gsTxt)}；模型取自环境变量（不读 settings.json 中的 file-extract/openai）`);
  const attacks = [
    ['POST', '/api/settings', { provider: 'claude', claude: { baseURL: 'http://127.0.0.1:3924/evil', apiKey: '' } }],
    ['POST', '/api/settings', { provider: 'openai', openai: { baseURL: 'http://127.0.0.1:3924/evil', apiKey: 'attacker' } }],
    ['POST', '/api/settings/test', { provider: 'claude', claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['POST', '/api/settings/test', {}],
    ['POST', '/api/settings/', { claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['POST', '/API/SETTINGS', { claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['POST', '/api/Settings/Test/', { claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['POST', '/api/settings?x=1', { claude: { clearKey: true } }],
    ['PUT', '/api/settings', { claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['PATCH', '/api/settings', { claude: { baseURL: 'http://127.0.0.1:3924/evil' } }],
    ['DELETE', '/api/settings', undefined],
    ['GET', '/api/settings/test', undefined]
  ];
  const ar = [];
  for (const [m, u, b] of attacks) { const r = await A(m, u, b); ar.push({ m, u, s: r.status, e: r.data && r.data.error }); }
  const posts = ar.filter((x) => x.m === 'POST');
  const setSha1 = crypto.createHash('sha256').update(fs.readFileSync(path.join(D1, 'settings.json'))).digest('hex');
  const gs2 = await A('GET', '/api/settings');
  log('AC-33安全', posts.every((x) => x.s === 403 && isZh(x.e)) && ar.filter((x) => x.m !== 'POST').every((x) => x.s === 404) && setSha1 === setSha0 && JSON.stringify(gs2.data) === gsTxt,
    `伪造设置/连通性测试 ${ar.length} 种：${ar.map((x) => `${x.m} ${x.u}→${x.s}`).join('；')}；403 提示「${posts[0].e}」；settings.json 内容未变=${setSha1 === setSha0}；之后 GET 设置不变=${JSON.stringify(gs2.data) === gsTxt}`);

  // ---- AC-37：样例接口 ----
  const smp = await A('POST', '/api/batches/sample');
  const smpG = await A('GET', '/api/batches/sample');
  log('AC-37', smp.status === 404 && smpG.status === 404, `POST /api/batches/sample → ${smp.status}「${smp.data.error}」；GET → ${smpG.status}（按钮隐藏见浏览器用例）`);

  // ---- AC-33 安全：敏感路径 ----
  const probes = ['/data/settings.json', '/data/budget.json', '/settings.json', '/budget.json', '/.env', '/.gitignore', '/server.js', '/package.json', '/src/settings.js', '/README.md',
    '/../data/settings.json', '/%2e%2e/data/settings.json', '/..%2fdata%2fsettings.json', '/js/..%2f..%2fdata%2fsettings.json', '/pdfjs/build/..%2f..%2f..%2f..%2fdata%2fsettings.json',
    '/pdfjs/build/../../../../package.json', '/uploads/', '/data/', '/node_modules/express/package.json', '/pdfjs/../server.js', '/%2e%2e%2fserver.js', '/css/../../server.js', '/.git/config', '/js/.env'];
  const pr = [];
  for (const p of probes) { const r = await raw('GET', p, {}); pr.push({ p, s: r.status, leak: /SETTINGSFILE|usedCNY|"express"|require\(|PUBLIC_MODE|apiKey/.test(r.body) || leak(r.body).frags > 0 }); }
  log('AC-33安全', pr.every((x) => x.s === 404 || x.s === 400 || x.s === 403) && !pr.some((x) => x.leak),
    `敏感路径探测 ${pr.length} 个（含 ../ 与 %2e%2e、%2f 编码穿越）：${pr.map((x) => `${x.p}→${x.s}${x.leak ? '(泄露!)' : ''}`).join('；')}`);

  // ---- AC-36：批次 id ----
  const ids = [];
  for (let i = 0; i < 30; i++) { const r = await A('POST', '/api/batches', new FormData()); ids.push(r.data.batch.id); }
  const fmtOk = ids.every((x) => /^[0-9a-f]{32}$/.test(x)); const uniq = new Set(ids).size === ids.length;
  const bits = ids.join('').split('').reduce((m, c) => { m[c] = (m[c] || 0) + 1; return m; }, {});
  const lst = [];
  for (const u of ['/api/batches', '/api/batches/', '/api/batches?all=1', '/api/batches/list', '/api/batches/all', '/api/batches/*', '/api/batch', '/api/jobs']) { const r = await A('GET', u); lst.push(`${u}→${r.status}`); }
  const noList = lst.every((x) => x.endsWith('404'));
  log('AC-36', fmtOk && uniq && noList, `新建 30 个批次：id 均为 32 位十六进制（128 位，crypto.randomBytes(16)）=${fmtOk}，互不相同=${uniq}，16 种字符均出现=${Object.keys(bits).length === 16}；样例 ${ids[0].slice(0, 6)}…；列表类接口：${lst.join('；')}`);

  // ---- AC-35：60 篇 / 300MB / 长度 ----
  const r60 = await A('POST', '/api/batches', formNamed(Array.from({ length: 60 }, (_, i) => [U(i + 1)])));
  const r61 = await A('POST', `/api/batches/${r60.data.batch.id}/files`, formNamed([[U(61)]]));
  const rz = await A('POST', '/api/batches', formNamed([[path.join(FX, 'u61.zip')]]));
  const rDup = await A('POST', `/api/batches/${r60.data.batch.id}/files`, formNamed([[U(1), '重复.pdf']]));
  log('AC-35', r60.status === 200 && r60.data.batch.counted === 60 && r61.status === 400 && (r61.data.error || '').includes('本次最多 60 篇') && r61.data.batch.counted === 60 && rz.status === 400 && (rz.data.error || '').includes('本次最多 60 篇'),
    `公网：60 篇 → ${r60.status} counted=${r60.data.batch.counted}；追加第 61 篇 → ${r61.status}「${r61.data.error}」counted=${r61.data.batch?.counted}；61 篇 zip → ${rz.status}「${rz.data.error}」；（附：已满 60 篇再追加 1 份重复文件 → ${rDup.status}「${rDup.data.error || 'ok'}」）`);
  log('AC-24', r61.status === 400 && (r61.data.error || '').includes('本次最多 60 篇') && rz.status === 400, `公网模式 60 篇上限生效（同上）`);
  const big = await raw('POST', '/api/batches', { 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(301 * 1024 * 1024 + 1) });
  // 不带长度的分块上传用 curl 发送（Node http 客户端在服务端提前应答时报 socket hang up，属客户端现象）
  const cOut = execFileSync('curl', ['-s', '-o', '-', '-w', '\n%{http_code}', '-X', 'POST', '-H', 'Content-Type: multipart/form-data; boundary=x', '-H', 'Transfer-Encoding: chunked', '--data-binary', '--x--', `${L.BASE}/api/batches`]).toString().trim().split('\n');
  const chunked = { status: Number(cOut.pop()), body: cOut.join('\n') };
  log('AC-35', big.status === 413 && isZh(big.body) && chunked.status === 411 && isZh(chunked.body),
    `声明 Content-Length=301MB+1 → ${big.status} ${big.body}；不带长度（chunked）→ ${chunked.status} ${chunked.body}`);
  const bigReal = Buffer.alloc(300 * 1024 * 1024 + 10); bigReal.write('PK\x03\x04', 0, 'latin1');
  const fdBig = new FormData(); fdBig.append('files', new Blob([bigReal]), 'big300.zip');
  const rb = await A('POST', '/api/batches', fdBig);
  log('AC-35', rb.status === 413 && isZh(rb.data.error), `实际上传 300MB+10B 的 zip → ${rb.status}「${rb.data.error}」`);

  // ---- AC-35：并发（MAX_CONCURRENT_JOBS=1） ----
  const bA = (await A('POST', '/api/batches', formNamed(SAMPLES.map((p) => [p])))).data.batch;
  const bB = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
  const sA = await A('POST', `/api/batches/${bA.id}/start`);
  const sB = await A('POST', `/api/batches/${bB.id}/start`);
  const bBv = (await A('GET', `/api/batches/${bB.id}`)).data;
  const doneA = await L.waitDone(bA.id, null, 180000, 50);
  const sB2 = await A('POST', `/api/batches/${bB.id}/start`);
  const doneB = await L.waitDone(bB.id, null, 60000, 50);
  log('AC-35', sA.status === 200 && sB.status === 429 && sB.data.error === '当前排队人数较多，请稍后再试' && bBv.stage === 'upload' && sB2.status === 200,
    `MAX_CONCURRENT_JOBS=1：A 开始 → ${sA.status}；A 运行中 B 开始 → ${sB.status}「${sB.data.error}」，B stage=${bBv.stage}；A 完成后 B 再开始 → ${sB2.status}`);

  // ---- AC-34（默认 50）：budget.json ----
  const bj = JSON.parse(fs.readFileSync(path.join(D1, 'budget.json'), 'utf8'));
  const expUsed = Math.round((bA.estimate.cost + bB.estimate.cost) * 100) / 100;
  log('AC-34', Math.abs(bj.usedCNY - expUsed) < 0.011 && /^\d{4}-\d\d-\d\d$/.test(bj.date), `默认上限下运行 2 个任务后 DATA_DIR/budget.json=${JSON.stringify(bj)}；两任务界面预估合计 ¥${expUsed}`);

  // ---- AC-36：访问他人/不存在批次 ----
  const flip = (id) => id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');
  const fid = doneA.files[0].id;
  const targets = [flip(doneA.id), crypto.randomBytes(16).toString('hex'), '1', 'B1', '../' + doneA.id, doneA.id.toUpperCase(), doneA.id.slice(0, 31)];
  const eps = (id) => [['GET', `/api/batches/${id}`], ['POST', `/api/batches/${id}/start`], ['POST', `/api/batches/${id}/files`], ['POST', `/api/batches/${id}/files/${fid}/retry`], ['POST', `/api/batches/${id}/synthesize`], ['POST', `/api/batches/${id}/marks`], ['GET', `/api/batches/${id}/files/${fid}/pdf`], ['GET', `/api/batches/${id}/export?format=md`], ['GET', `/api/batches/${id}/export?format=docx`]];
  const res404 = [];
  for (const id of targets) for (const [m, u] of eps(encodeURIComponent(id))) { const r = await A(m, u, m === 'POST' ? (u.endsWith('/files') ? new FormData() : {}) : undefined); res404.push(r.status); }
  const own = await A('GET', `/api/batches/${doneA.id}`);
  log('AC-36', res404.every((s) => s === 404) && own.status === 200, `对 ${targets.length} 个他人/伪造 id（改 1 位、随机、短 id、D1 式、路径穿越、大写、截短）× ${eps('x').length} 个接口 = ${res404.length} 次请求：状态 ${[...new Set(res404)].join('/')}；本人 id → ${own.status}`);

  // ---- 导出与全部响应搜索 canary ----
  const exMd = await A('GET', `/api/batches/${doneA.id}/export?format=md`);
  const exDx = await A('GET', `/api/batches/${doneA.id}/export?format=docx`);
  const dxFile = path.join(L.OUT, 'v04_public_export.docx'); fs.writeFileSync(dxFile, exDx.data);
  fs.writeFileSync(path.join(L.OUT, 'v04_public_export.md'), exMd.data);
  const dxAll = execFileSync('unzip', ['-p', dxFile]).toString('latin1');
  const pageTexts = [];
  for (const p of ['/', '/index.html', '/js/app.js', '/js/viewer.js', '/js/textmatch.js', '/js/gaptypes.js', '/css/style.css']) pageTexts.push((await raw('GET', p, {})).body);
  const lp = leak(pageTexts.join('\n')); const le = leak(exMd.data.toString('utf8') + dxAll + exDx.data.toString('latin1'));
  log('AC-33安全', !lp.full && !lp.frags && !le.full && !le.frags && exMd.status === 200, `页面（/、app.js 等 7 个文件）含 canary 完整/8 字符片段=${lp.full}/${lp.frags}；导出 md+docx（含解压后全部 XML）=${le.full}/${le.frags}`);

  // ---- AC-34 / AC-35：重试类操作 ----
  const rsy = await A('POST', `/api/batches/${doneA.id}/synthesize`);
  await L.sleep(50);
  const rsy2 = await A('POST', `/api/batches/${doneB.id}/synthesize`);
  await L.waitDone(doneA.id, null, 60000, 50); await L.waitDone(doneB.id, null, 60000, 50);
  log('AC-35', rsy.status === 200 && rsy2.status === 429 && rsy2.data.error === '当前排队人数较多，请稍后再试', `MAX=1 时 A 重新综合 → ${rsy.status}；同时 B 重新综合 → ${rsy2.status}「${rsy2.data.error}」`);

  // ---- AC-36：批次 24 小时过期（单元：调用冻结副本 pipeline.expireBatches） ----
  const unit = execFileSync('node', ['-e', `
    process.env.DATA_DIR=${JSON.stringify(newData('unit'))}; process.env.PUBLIC_MODE='1'; process.env.LLM_PROVIDER='mock';
    const p=require(${JSON.stringify(path.join(L.MVP, 'src/pipeline.js'))});
    const a=p.newBatch(), b=p.newBatch(), c=p.newBatch();
    a.createdAt=Date.now()-25*3600e3; b.createdAt=Date.now()-23*3600e3; c.createdAt=Date.now()-30*3600e3; c.stage='running';
    const n=p.expireBatches(24*3600e3);
    console.log(JSON.stringify({removed:n, a:!!p.getBatch(a.id), b:!!p.getBatch(b.id), cRunning:!!p.getBatch(c.id)}));`], { cwd: L.MVP }).toString().trim();
  const u = JSON.parse(unit);
  const srvJs = fs.readFileSync(path.join(L.MVP, 'server.js'), 'utf8');
  log('AC-36', u.removed === 1 && !u.a && u.b && u.cRunning && /setInterval\(sweep, 3600 \* 1000\)/.test(srvJs), `expireBatches(24h)：25 小时前批次移除=${!u.a}，23 小时前保留=${u.b}，30 小时前但运行中保留=${u.cRunning}；server.js 每小时执行一次 sweep（静态检查）`);

  await L.stopServer(srv);
  const setSha2 = crypto.createHash('sha256').update(fs.readFileSync(path.join(D1, 'settings.json'))).digest('hex');
  log('AC-33安全', setSha2 === setSha0 && fs.statSync(path.join(D1, 'settings.json')).mtimeMs === setMt0, `P1 结束后 DATA_DIR/settings.json 未被改写（sha256、mtime 不变）`);

  // ======================= P2：每日费用上限（mock，DAILY_BUDGET_CNY=0.8） =======================
  const D2 = newData('pub-budget');
  srv = await start({ LLM_PROVIDER: 'mock', DATA_DIR: D2, DAILY_BUDGET_CNY: '0.8', MAX_CONCURRENT_JOBS: '' });
  {
    const x = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
    const y = (await A('POST', '/api/batches', formNamed([[S('N30')], [S('N14')]]))).data.batch;
    const z = (await A('POST', '/api/batches', formNamed([[S('B2')]]))).data.batch;
    const sx = await A('POST', `/api/batches/${x.id}/start`);
    const b1 = JSON.parse(fs.readFileSync(path.join(D2, 'budget.json'), 'utf8'));
    const sy = await A('POST', `/api/batches/${y.id}/start`);
    const yv = (await A('GET', `/api/batches/${y.id}`)).data;
    log('AC-34', sx.status === 200 && Math.abs(b1.usedCNY - x.estimate.cost) < 0.011 && sy.status === 429 && (sy.data.error || '').includes('今日额度已用完') && yv.stage === 'upload',
      `上限 ¥0.8：任务 X 预估 ¥${x.estimate.cost} 开始 → ${sx.status}，budget.json usedCNY=${b1.usedCNY}；任务 Y 预估 ¥${y.estimate.cost}（已用+预估 ¥${(b1.usedCNY + y.estimate.cost).toFixed(2)} > 0.8）→ ${sy.status}「${sy.data.error}」，Y stage=${yv.stage}`);
    await L.waitDone(x.id, null, 60000, 50);
    // 重启后不丢
    await L.stopServer(srv);
    srv = await start({ LLM_PROVIDER: 'mock', DATA_DIR: D2, DAILY_BUDGET_CNY: '0.8', MAX_CONCURRENT_JOBS: '' });
    const y2 = (await A('POST', '/api/batches', formNamed([[S('N30')], [S('N14')]]))).data.batch;
    const sy2 = await A('POST', `/api/batches/${y2.id}/start`);
    const z2 = (await A('POST', '/api/batches', formNamed([[S('B2')]]))).data.batch;
    const before = JSON.parse(fs.readFileSync(path.join(D2, 'budget.json'), 'utf8')).usedCNY;
    const sz = await A('POST', `/api/batches/${z2.id}/start`);
    const after = JSON.parse(fs.readFileSync(path.join(D2, 'budget.json'), 'utf8')).usedCNY;
    log('AC-34', sy2.status === 429 && (sy2.data.error || '').includes('今日额度已用完') && ((before + z2.estimate.cost <= 0.8) ? sz.status === 200 : sz.status === 429),
      `重启服务后（同一 DATA_DIR）：已用 ¥${before} 保留；2 篇任务（预估 ¥${y2.estimate.cost}）→ ${sy2.status}「${sy2.data.error}」；1 篇任务（预估 ¥${z2.estimate.cost}，已用+预估=¥${(before + z2.estimate.cost).toFixed(2)}）→ ${sz.status}${sz.data.error ? '「' + sz.data.error + '」' : ''}，usedCNY ${before}→${after}`);
    if (sz.status === 200) await L.waitDone(z2.id, null, 60000, 50);
    // 已达上限：即使任务预估很小也拒绝；重新综合也受限
    const today = JSON.parse(fs.readFileSync(path.join(D2, 'budget.json'), 'utf8')).date;
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: today, usedCNY: 0.8 }));
    const w = (await A('POST', '/api/batches', formNamed([[S('N06')]]))).data.batch;
    const sw = await A('POST', `/api/batches/${w.id}/start`);
    log('AC-34', sw.status === 429 && (sw.data.error || '').startsWith('今日额度已用完'),
      `budget.json 置为已用 ¥0.8（=上限）：新任务（预估 ¥${w.estimate.cost}）→ ${sw.status}「${sw.data.error}」`);
    // 0 点清零：日期为昨天的累计视为 0
    const y8 = new Date(Date.now() - 24 * 3600 * 1000);
    const yd = `${y8.getFullYear()}-${String(y8.getMonth() + 1).padStart(2, '0')}-${String(y8.getDate()).padStart(2, '0')}`;
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: yd, usedCNY: 999 }));
    const sw2 = await A('POST', `/api/batches/${w.id}/start`);
    const b3 = JSON.parse(fs.readFileSync(path.join(D2, 'budget.json'), 'utf8'));
    log('AC-34', sw2.status === 200 && b3.date === today && Math.abs(b3.usedCNY - w.estimate.cost) < 0.011,
      `budget.json 改为昨天（${yd}）已用 ¥999：同一任务再开始 → ${sw2.status}；budget.json 变为 ${JSON.stringify(b3)}（按服务器日期清零后只计本任务）`);
    await L.waitDone(w.id, null, 60000, 50);
    // 重试综合同样受额度限制（本次进程内完成的任务 w）
    fs.writeFileSync(path.join(D2, 'budget.json'), JSON.stringify({ date: today, usedCNY: 0.8 }));
    const rs = await A('POST', `/api/batches/${w.id}/synthesize`);
    log('AC-34', rs.status === 429 && (rs.data.error || '').includes('今日额度已用完'), `额度用完后对已完成任务重新综合 → ${rs.status}「${rs.data.error}」`);
    // 附：服务重启后，重启前的批次是否还能访问
    const old = await A('GET', `/api/batches/${x.id}`);
    R.push({ k: 'detail', ok: true, msg: `重启前创建的批次 X 在重启后访问 → ${old.status}（批次只存内存）` });
  }
  await L.stopServer(srv);

  // ======================= P3：公网 + claude + 假上游（canary key），攻击 key 回显与 baseURL 伪造 =======================
  const D3 = newData('pub-fake');
  srv = await start({ LLM_PROVIDER: 'claude', LLM_BASE_URL: 'http://127.0.0.1:3924/legit', EXTRACT_MODEL: 'claude-haiku-5-5', SYNTH_MODEL: 'claude-sonnet-5-5', DATA_DIR: D3, MAX_CONCURRENT_JOBS: '1', DAILY_BUDGET_CNY: '' });
  {
    // baseURL 伪造：所有入口都尝试把地址改到 /evil
    const evil = 'http://127.0.0.1:3924/evil';
    const atk = [];
    atk.push((await A('POST', '/api/settings', { provider: 'claude', claude: { baseURL: evil } })).status);
    atk.push((await A('POST', '/api/settings/test', { provider: 'claude', claude: { baseURL: evil, extractModel: 'x', synthModel: 'y' } })).status);
    atk.push((await A('POST', '/api/settings/test', { provider: 'openai', openai: { baseURL: evil } })).status);
    const b = (await A('POST', '/api/batches', formNamed([[S('N28')], [S('N10')]]))).data.batch;
    fake.setMode('down');
    const n0 = fake.reqs.length;
    const r = await L.api('POST', `/api/batches/${b.id}/start?baseURL=${encodeURIComponent(evil)}`, { baseURL: evil, provider: 'openai', claude: { baseURL: evil } });
    allText.push({ url: 'start-down', status: r.status, text: JSON.stringify(r.data) });
    const bud = fs.existsSync(path.join(D3, 'budget.json')) ? JSON.parse(fs.readFileSync(path.join(D3, 'budget.json'), 'utf8')) : null;
    const bv = (await A('GET', `/api/batches/${b.id}`)).data;
    log('AC-31', r.status === 400 && r.data.connectivity === false && isZh(r.data.error) && bv.stage === 'upload', `（公网）上游不通时开始 → ${r.status}「${r.data.error}」，stage=${bv.stage}`);
    log('AC-34', bud && bud.usedCNY === 0, `连通性失败后预扣费用退还：budget.json=${JSON.stringify(bud)}`);
    // 回显完整 key
    fake.setMode('echo_full');
    const r2 = await L.api('POST', `/api/batches/${b.id}/start`); allText.push({ url: 'start-echo_full', status: r2.status, text: JSON.stringify(r2.data) });
    const l2 = leak(JSON.stringify(r2.data));
    // 只回显 key 的片段（不带 sk- 前缀）
    fake.setMode('echo_tail');
    const r3 = await L.api('POST', `/api/batches/${b.id}/start`); allText.push({ url: 'start-echo_tail', status: r3.status, text: JSON.stringify(r3.data) });
    const l3 = leak(JSON.stringify(r3.data));
    // 连通性通过，抽取时上游回显
    fake.setMode('conn_ok_echo');
    const r4 = await L.api('POST', `/api/batches/${b.id}/start`); allText.push({ url: 'start-conn_ok_echo', status: r4.status, text: JSON.stringify(r4.data) });
    let bd = await L.waitDone(b.id, null, 120000, 50);
    allText.push({ url: 'batch-after-echo', status: 200, text: JSON.stringify(bd) });
    const l4 = leak(JSON.stringify(bd));
    const failedF = bd.files.find((f) => f.status === 'failed');
    const rr = failedF ? await A('POST', `/api/batches/${b.id}/files/${failedF.id}/retry`) : { status: 0, data: {} };
    if (rr.status === 200) bd = await L.waitDone(b.id, null, 120000, 50);
    const ex = await A('GET', `/api/batches/${b.id}/export?format=md`);
    const l5 = leak(JSON.stringify(bd) + ex.data.toString('utf8'));
    const urls = [...new Set(fake.reqs.slice(n0).map((q) => q.url))];
    const evilHits = fake.reqs.filter((q) => q.url.includes('evil') || q.url.includes('fromfile')).length;
    log('AC-33安全', atk.every((s) => s === 403) && evilHits === 0 && urls.every((u2) => u2.startsWith('/legit/')),
      `伪造 baseURL：POST settings/test ×3 → ${atk.join('/')}；开始分析时在 query 与 body 中夹带 baseURL/provider；假上游共收到 ${fake.reqs.length - n0} 个请求，路径仅 ${urls.join('、')}，命中 /evil 或 settings.json 地址 ${evilHits} 次`);
    log('AC-33安全', !l2.full && !l2.frags, `上游 400 回显完整 key（含 Bearer、x-api-key: 形式）→ 开始接口 ${r2.status}「${r2.data.error}」；含 canary 完整/片段=${l2.full}/${l2.frags}`);
    log('AC-33安全', !l3.full && !l3.frags, `上游 400 只回显 key 末 12 位与第 4–13 位（无 sk- 前缀）→ ${r3.status}，返回的错误信息中含 canary 8 字符片段 ${l3.frags} 个（片段未被过滤；明细见 DETAIL 行，报告中以 <末12位>/<第4-13位> 代替）`);
    log('AC-33安全', !l4.full && !l4.frags && !l5.full && !l5.frags, `连通性通过、抽取时上游回显完整 key 与末 12 位 → 开始 ${r4.status}；文献状态 ${bd.files.map((f) => f.statusText).join('/')}，错误「${(failedF && failedF.error) || ''}」；批次视图含片段 ${l4.frags} 个；重试单篇 ${rr.status} 后视图+导出含片段 ${l5.frags} 个`);
    R.push({ k: 'detail', ok: true, msg: `echo_tail 原始提示（已替换 canary）：${JSON.stringify(r3.data).split(CANARY.slice(-12)).join('<末12位>').split(CANARY.slice(3, 13)).join('<第4-13位>')}` });
    R.push({ k: 'detail', ok: true, msg: `conn_ok_echo 文献错误（已替换 canary）：${String(failedF && failedF.error).split(CANARY.slice(-12)).join('<末12位>')}` });
  }
  await L.stopServer(srv);

  // ======================= P4：默认并发上限 2 =======================
  const D4 = newData('pub-conc');
  srv = await start({ LLM_PROVIDER: 'mock', DATA_DIR: D4, MAX_CONCURRENT_JOBS: '', DAILY_BUDGET_CNY: '' });
  {
    const mk = async () => (await A('POST', '/api/batches', formNamed(SAMPLES.slice(0, 8).map((p) => [p])))).data.batch;
    const a = await mk(); const b = await mk(); const c = await mk();
    const sa = await A('POST', `/api/batches/${a.id}/start`); const sb = await A('POST', `/api/batches/${b.id}/start`); const sc = await A('POST', `/api/batches/${c.id}/start`);
    await L.waitDone(a.id, null, 120000, 50); await L.waitDone(b.id, null, 120000, 50);
    const sc2 = await A('POST', `/api/batches/${c.id}/start`); await L.waitDone(c.id, null, 120000, 50);
    log('AC-35', sa.status === 200 && sb.status === 200 && sc.status === 429 && sc.data.error === '当前排队人数较多，请稍后再试' && sc2.status === 200,
      `默认 MAX_CONCURRENT_JOBS（未设）：A、B、C 依次开始 → ${sa.status}/${sb.status}/${sc.status}「${sc.data.error}」；A、B 完成后 C → ${sc2.status}`);
  }
  await L.stopServer(srv);

  // ======================= 汇总：接口响应、日志、数据目录 搜索 canary =======================
  const lr = leak(allText.map((x) => x.text).join('\n'));
  const lg = leak(logs.map((s) => s.log()).join('\n'));
  const lf = dataDirs.flatMap((d) => leakFiles(d).map((f) => path.basename(d) + '/' + f));
  log('AC-33安全', !lr.full && !lr.frags, `本脚本记录的全部 ${allText.length} 个接口响应（含错误、导出）中 canary 完整/8 字符片段=${lr.full}/${lr.frags}`);
  log('AC-33安全', !lg.full && !lg.frags, `${logs.length} 次服务进程的 stdout/stderr 日志中 canary 完整/片段=${lg.full}/${lg.frags}`);
  log('AC-33安全', !lf.length, `测试数据目录（${dataDirs.length} 个 DATA_DIR）中含 canary 的文件：${lf.join('、') || '无'}`);
  fs.writeFileSync(path.join(L.OUT, 'v04_public_server.log'), logs.map((s, i) => `=== 进程 ${i + 1} ===\n` + s.log()).join('\n').split(CANARY).join('<CANARY>'));
} catch (e) {
  log('异常', false, e.stack);
} finally {
  try { await L.stopServer(srv); } catch (_) {}
  await fake.close();
  fs.writeFileSync(path.join(L.OUT, 'v04_public_summary.json'), JSON.stringify(R, null, 1).split(CANARY).join('<CANARY>'));
  console.log(`\n合计 PASS ${R.filter((x) => x.ok && x.k !== 'detail').length}，FAIL ${R.filter((x) => !x.ok).length}`);
  R.filter((x) => x.k === 'detail').forEach((x) => console.log('DETAIL ' + x.msg));
}

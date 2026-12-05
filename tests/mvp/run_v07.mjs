// v0.7 测试：AC-05 / AC-38（OCR 可选）+ 浏览器回归（AC-04、14、17、20、21、22、33、35，AC-24 多批下的 AC-12/14/17）
// 用法：TEST_MVP_DIR=<冻结副本> TEST_PORT=3930 node tests/mvp/run_v07.mjs
// 不做真实模型调用：LLM_PROVIDER=mock；swift 用假脚本替代并由进程垫片记录所有子进程。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as L from './lib.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v07';
const RUN = Date.now();
const HERE = path.join(L.ROOT, 'tests', 'mvp');
const SHIM = path.join(HERE, 'proc_shim_v07.cjs');
const FAKE_DIR = path.join(HERE, 'fake_swift_v07');
const CTRL = path.join(T, `swift_ctrl_${RUN}`);
const SWIFT_LOG = path.join(T, `fake_swift_${RUN}.log`);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CDP_PORT = 9350;
const SCANNED = path.join(L.FIX, 'scanned_noText.pdf');
const BIG = path.join(L.FIX, 'big_31mb.pdf');
const NOTPDF = path.join(L.FIX, 'not_pdf.txt');
const SAMPLES = fs.readdirSync(L.SAMPLE_DIR).filter((n) => n.endsWith('.pdf')).sort().map((n) => path.join(L.SAMPLE_DIR, n));
const AIDIR = path.join(L.ROOT, 'ziliao', 'AI就业文献PDF');
const U25 = fs.readdirSync(AIDIR).filter((n) => n.endsWith('.pdf')).sort().slice(0, 25).map((n) => path.join(AIDIR, n));
const resolve = L.pathResolver(Object.fromEntries(U25.map((p) => [path.basename(p), p])));
const LOCAL_KEY = 'sk-ant-LOCALV07' + crypto.randomBytes(16).toString('hex');
const AUTHOR_KEY = 'sk-ant-AUTHV07' + crypto.randomBytes(16).toString('hex');
const GUEST_KEY = 'sk-ant-GUESTV07' + crypto.randomBytes(16).toString('hex');
const frag = (s, k) => { for (let i = 3; i + 8 <= k.length; i++) if (String(s).includes(k.slice(i, i + 8))) return true; return false; };

const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const ctrl = (m) => fs.writeFileSync(CTRL, m);

let shimLog = '';
function procs() { // 被测进程创建的子进程记录
  if (!fs.existsSync(shimLog)) return [];
  return fs.readFileSync(shimLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const swiftProcs = () => procs().filter((p) => /(^|\/)swift$/.test(p.file) || p.args.some((a) => a.endsWith('scan.swift')));
const fakeSwiftLines = () => (fs.existsSync(SWIFT_LOG) ? fs.readFileSync(SWIFT_LOG, 'utf8').split('\n').filter(Boolean) : []);
// 进程监控：每 150ms 查一次系统中带 scan.swift 的进程（含真 swift）
let psHits = []; let psTimer = null;
function psStart() { psHits = []; psTimer = setInterval(() => { try { const o = execFileSync('pgrep', ['-fl', 'scan.swift']).toString().trim(); if (o) psHits.push(o); } catch (_) {} }, 150); }
function psStop() { clearInterval(psTimer); return psHits.slice(); }

let srv = null;
async function start(name, env) {
  if (srv) await L.stopServer(srv);
  shimLog = path.join(T, `proc_${name}_${RUN}.jsonl`);
  const DD = path.join(T, `data-${name}-${RUN}`);
  srv = await L.startServer(Object.assign({
    DATA_DIR: DD, LLM_PROVIDER: 'mock', MOCK_FAIL_DOC: '', PUBLIC_MODE: '', OCR_ENABLED: '', MAX_CONCURRENT_JOBS: '',
    ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', LLM_BASE_URL: '', OCR_TIMEOUT_TEST_MS: '',
    NODE_OPTIONS: `--require ${SHIM}`, PROC_SHIM_LOG: shimLog, FAKE_SWIFT_LOG: SWIFT_LOG, FAKE_SWIFT_CTRL: CTRL,
    PATH: FAKE_DIR + ':' + process.env.PATH
  }, env));
  srv.dataDir = DD;
  return srv;
}
const up = async (paths, bid) => (await L.api('POST', bid ? `/api/batches/${bid}/files` : '/api/batches', L.form(paths)));
const fileOf = (b, base) => b.files.find((f) => f.name === base);

// ---------------- Chrome / CDP ----------------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-v07-chrome-'));
const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--window-size=1600,1000', 'about:blank'], { stdio: 'ignore' });
const consoleMsgs = [];
let ws; let msgId = 0; const pending = new Map();
function cdp(method, params = {}) { const id = ++msgId; ws.send(JSON.stringify({ id, method, params })); return new Promise((res, rej) => pending.set(id, { res, rej })); }
async function ev(expr) {
  const r = await cdp('Runtime.evaluate', { expression: `(async()=>{${expr}})()`, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error('页面执行出错：' + JSON.stringify(r.exceptionDetails).slice(0, 500));
  return r.result.value;
}
async function waitFor(expr, ms = 30000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(`return !!(${expr});`)) return true; await L.sleep(100); } return false; }
async function open(hash) {
  await cdp('Page.navigate', { url: 'about:blank' }); await L.sleep(200);
  await cdp('Page.navigate', { url: L.BASE + '/' + (hash || '#upload') }); await L.sleep(300);
  await waitFor(`document.readyState==='complete' && window.PdfViewer && window.TextMatch`);
  await L.sleep(500);
  await ev(`performance.setResourceTimingBufferSize(100000); return 1;`);
}
// 真实文件选择：CDP DOM.setFileInputFiles 把本地文件放进 <input type=file>，触发页面 change 事件
async function chooseFiles(paths) {
  const doc = await cdp('DOM.getDocument', { depth: 1 });
  const q = await cdp('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file-input' });
  await cdp('DOM.setFileInputFiles', { nodeId: q.nodeId, files: paths });
}
const waitUploadIdle = (ms = 180000) => waitFor(`!document.getElementById('upload-msg').innerText.includes('正在') && document.getElementById('upload-msg').innerText.length>0`, ms);
const uiOf = (sel) => `const c=document.querySelector(${JSON.stringify(sel)}).cloneNode(true); c.querySelectorAll('.ev,.cell-sum,.kv,h3,#file-table tbody td:first-child,#status-table tbody td:first-child,.theme-docs li,.theme-row .name,.estimate').forEach(e=>e.remove()); document.body.appendChild(c); c.style.display='block'; c.classList.remove('hidden'); const t=c.innerText; c.remove(); return t;`;
const uiText = {};

async function ac12(tag, seed0) {
  await ev(`document.querySelector('.tab[data-tab=evidence]').click(); return 1;`);
  const evList = await ev(`return [...document.querySelectorAll('#tab-evidence .ev')].map((b,i)=>({i, name:b.dataset.name, page:+b.dataset.page, quote:b.dataset.quote}));`);
  let seed = seed0; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const picks = []; const used = new Set();
  while (picks.length < 10 && used.size < evList.length) { const i = Math.floor(rnd() * evList.length); if (!used.has(i)) { used.add(i); picks.push(evList[i]); } }
  const a = [];
  for (const p of picks) {
    await ev(`document.querySelectorAll('#tab-evidence .ev')[${p.i}].scrollIntoView(); document.querySelectorAll('#tab-evidence .ev')[${p.i}].click(); return 1;`);
    await L.sleep(300);
    await waitFor(`/^(已高亮|原句跨页|本页未能|打开 PDF 失败)/.test(document.getElementById('pdf-quote').innerText) && document.getElementById('pdf-quote').innerText.includes(${JSON.stringify(p.quote.slice(0, 10))})`, 30000);
    const st = await ev(`return {title:document.getElementById('pdf-title').innerText, page:document.getElementById('pdf-page').innerText, q:document.getElementById('pdf-quote').innerText, hl:[...document.querySelectorAll('#pdf-page-box mark.ev-hl')].map(m=>m.textContent).join(''), panel:!document.getElementById('pdf-panel').classList.contains('hidden')};`);
    const ind = L.locate(await L.indepDoc(resolve(p.name)), p.quote);
    const shownPage = Number((st.page.match(/第 (\d+) /) || [])[1]);
    const hlOk = L.norm(st.hl) === L.norm(p.quote);
    a.push({ ok: st.panel && st.title === p.name && ind.found && shownPage === ind.page && hlOk && st.q.startsWith('已高亮'), doc: p.name.slice(0, 3), indepPage: ind.page, shownPage, hlOk, st: st.q.slice(0, 4) });
  }
  await ev(`document.getElementById('pdf-close').click(); return 1;`);
  const n = a.filter((x) => x.ok).length;
  log(tag, n === 10 && a.length === 10, `证据按钮共 ${evList.length} 个，随机点击 10 条（种子 ${seed0}）：${n}/10 正确（侧栏文献名一致、显示页码=独立解析页码、<mark> 高亮文本规范化后=原句、提示「已高亮」）；明细 ${JSON.stringify(a)}`);
}
async function ac14(tag, b) {
  await ev(`document.querySelector('.tab[data-tab=themes]').click(); return 1;`);
  const rows = await ev(`return [...document.querySelectorAll('#tab-themes .theme-row')].map(r=>({name:r.dataset.theme, n:Number((r.innerText.match(/(\\d+) 篇/)||[])[1])}));`);
  const nameOf = Object.fromEntries(b.files.map((f) => [f.id, f.name]));
  const res = [];
  for (const idx of [0, rows.length - 1, Math.floor(rows.length / 2)]) {
    if (!rows[idx] || res.some((x) => x.name === rows[idx].name)) continue;
    await ev(`document.querySelectorAll('#tab-themes .theme-row')[${idx}].click(); return 1;`);
    await L.sleep(200);
    const listed = await ev(`const d=document.querySelector('#tab-themes .theme-docs'); return d ? [...d.querySelectorAll('li')].map(l=>l.innerText) : [];`);
    const head = await ev(`const d=document.querySelector('#tab-themes .theme-docs b'); return d ? d.innerText : '';`);
    const th = b.results.themes.find((t) => t.name === rows[idx].name);
    const expect = th ? th.doc_ids.map((id) => nameOf[id]).sort() : [];
    res.push({ name: rows[idx].name, shownN: rows[idx].n, listedN: listed.length, ok: !!th && rows[idx].n === th.doc_ids.length && JSON.stringify(listed.slice().sort()) === JSON.stringify(expect), head });
    await ev(`document.querySelectorAll('#tab-themes .theme-row')[${idx}].click(); return 1;`); // 再点一次收起
    await L.sleep(150);
  }
  log(tag, rows.length > 0 && res.length > 0 && res.every((x) => x.ok), `主题 ${rows.length} 个（后端 themes=${b.results.themes.length}）；点击 ${res.length} 个主题：${res.map((x) => `「${x.name}」条上显示 ${x.shownN} 篇，列出 ${x.listedN} 篇，与后端 doc_ids 一致=${x.ok}`).join('；')}`);
}

try {
  for (let i = 0; i < 50; i++) { try { const l = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); const pg = l.find((t) => t.type === 'page'); ws = new WebSocket(pg.webSocketDebuggerUrl); break; } catch (_) { await L.sleep(200); } }
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
    if (d.method === 'Runtime.consoleAPICalled') consoleMsgs.push(d.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    if (d.method === 'Runtime.exceptionThrown') consoleMsgs.push('EXC ' + JSON.stringify(d.params.exceptionDetails).slice(0, 300));
    if (d.method === 'Log.entryAdded') consoleMsgs.push('LOG ' + d.params.entry.text);
  });
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Log.enable'); await cdp('DOM.enable');
  ctrl('ok');

  // ======================= A. 默认（不设 OCR_ENABLED），本机模式 =======================
  await start('A-default', {});
  psStart();
  const sA = (await L.api('GET', '/api/settings')).data;
  log('AC-38②', sA.ocrAvailable === false, `默认启动 GET /api/settings → ocrAvailable=${sA.ocrAvailable}`);
  const tUp = Date.now();
  const rA = await up([SCANNED, SAMPLES[0], SAMPLES[1]]);
  const upMs = Date.now() - tUp;
  const bA = rA.data.batch; const scA = fileOf(bA, 'scanned_noText.pdf');
  log('AC-05', rA.status === 200 && scA.status === 'unparseable' && !scA.parseable && scA.statusText === '无法解析（已跳过）' && scA.ocrCandidate === false,
    `上传扫描版+2 篇样例（${upMs}ms）→ 扫描版 status=${scA.status}，parseable=${scA.parseable}，说明「${scA.error}」，ocrCandidate=${scA.ocrCandidate}`);
  const stA = await L.api('POST', `/api/batches/${bA.id}/start`, { ocr: true }); // 即使请求里强行带 ocr:true
  const dA = await L.waitDone(bA.id);
  const scA2 = fileOf(dA, 'scanned_noText.pdf');
  const others = dA.files.filter((f) => f.name !== 'scanned_noText.pdf');
  log('AC-05', stA.status === 200 && scA2.status === 'unparseable' && others.every((f) => f.status === 'done') && dA.results && dA.results.evidence.length > 0 && !dA.results.evidence.some((e) => e.docName === 'scanned_noText.pdf'),
    `开始分析（请求体强行带 ocr:true）→ ${stA.status}；完成后扫描版仍为「${scA2.statusText}」，其它 ${others.length} 篇：${others.map((f) => f.statusText).join('、')}；综合证据 ${dA.results.evidence.length} 条，无扫描版证据`);
  // 浏览器：默认不显示 OCR 选项
  await open('#upload');
  const optA = await ev(`const o=document.getElementById('ocr-option'); return {hidden:o.classList.contains('hidden'), visible:o.offsetParent!==null};`);
  await chooseFiles([SCANNED, SAMPLES[2]]);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===2`, 60000);
  const rowA = await ev(`return [...document.querySelectorAll('#file-table tbody tr')].map(tr=>tr.innerText.replace(/\\s+/g,' '));`);
  log('AC-38②', optA.hidden && !optA.visible, `默认启动时上传页 OCR 复选框 hidden=${optA.hidden}、可见=${optA.visible}；页面上传扫描版后清单：${JSON.stringify(rowA)}`);
  await L.sleep(500);
  const psA = psStop();
  const spA = swiftProcs(); const allA = procs();
  log('AC-38②', spA.length === 0 && fakeSwiftLines().length === 0 && psA.length === 0,
    `默认模式下 API 上传+分析、页面上传全过程：进程垫片记录被测进程创建子进程共 ${allA.length} 个（${[...new Set(allA.map((p) => p.file))].join(',') || '无'}），其中 swift ${spA.length} 个；PATH 最前的假 swift 被调用 ${fakeSwiftLines().length} 次；pgrep 每 150ms 监控 scan.swift 进程命中 ${psA.length} 次`);

  // ======================= B. OCR_ENABLED=1，本机模式（超时缩短为 4 秒，只为模拟；原值照记） =======================
  await start('B-ocr', { OCR_ENABLED: '1', OCR_TIMEOUT_TEST_MS: '4000' });
  const sB = (await L.api('GET', '/api/settings')).data;
  log('AC-38①', sB.ocrAvailable === true, `OCR_ENABLED=1（macOS）启动 → GET /api/settings ocrAvailable=${sB.ocrAvailable}`);
  ctrl('ok_slow:2');
  const t0 = Date.now();
  const rB = await up([SCANNED, SAMPLES[0], SAMPLES[1]]);
  const upMsB = Date.now() - t0;
  const bB = rB.data.batch; const scB = fileOf(bB, 'scanned_noText.pdf');
  log('AC-38④', swiftProcs().length === 0 && scB.status === 'unparseable' && scB.ocrCandidate === true && upMsB < 2000,
    `开启后上传扫描版+2 篇（${upMsB}ms 返回）：上传请求内 swift 调用 ${swiftProcs().length} 次；扫描版 status=${scB.status}，ocrCandidate=${scB.ocrCandidate}`);
  // B1 不勾选
  await L.api('POST', `/api/batches/${bB.id}/start`, {});
  const dB1 = await L.waitDone(bB.id);
  log('AC-38③', swiftProcs().length === 0 && fileOf(dB1, 'scanned_noText.pdf').status === 'unparseable',
    `开关打开但未勾选（start 不带 ocr）→ 完成后扫描版「${fileOf(dB1, 'scanned_noText.pdf').statusText}」，swift 调用 ${swiftProcs().length} 次`);
  // B2 勾选：任务内 OCR
  const bB2 = (await up([SCANNED, SAMPLES[0], SAMPLES[1]])).data.batch;
  const ts = Date.now();
  const stB2 = await L.api('POST', `/api/batches/${bB2.id}/start`, { ocr: true });
  const startMs = Date.now() - ts;
  const seen = []; let othersDoneWhileOcr = false;
  const dB2 = await L.waitDone(bB2.id, (v) => {
    const s = fileOf(v, 'scanned_noText.pdf');
    const k = `${s.status}/${s.statusText}`; if (seen[seen.length - 1] !== k) seen.push(k);
    if (s.status === 'ocr' && v.files.filter((f) => f.name !== 'scanned_noText.pdf').every((f) => f.status === 'done')) othersDoneWhileOcr = true;
  }, 60000, 100);
  const sp = swiftProcs(); const scB2 = fileOf(dB2, 'scanned_noText.pdf');
  log('AC-38③④', stB2.status === 200 && startMs < 1500 && seen.includes('ocr/OCR 识别中（较慢）') && scB2.status === 'done' && sp.length === 1 && sp[0].args[0].endsWith('scan.swift') && sp[0].timeout === 300000,
    `勾选（start 带 ocr:true）→ start 在 ${startMs}ms 返回 ${stB2.status}（OCR 不在请求内同步执行）；扫描版状态序列 ${seen.join(' → ')}；OCR 期间其它 2 篇已完成=${othersDoneWhileOcr}；完成后扫描版「${scB2.statusText}」（通过校验原句 ${scB2.verified} 条）；swift 调用 ${sp.length} 次：execFile(${sp[0] && sp[0].file}, [${sp[0] && sp[0].args.map((a) => path.basename(a)).join(', ')}])，原始 timeout=${sp[0] && sp[0].timeout}ms`);
  // B3 超时
  ctrl('hang');
  const bB3 = (await up([SCANNED, SAMPLES[0], SAMPLES[1]])).data.batch;
  const tt = Date.now();
  await L.api('POST', `/api/batches/${bB3.id}/start`, { ocr: true });
  const dB3 = await L.waitDone(bB3.id, null, 60000, 200);
  const sp3 = swiftProcs();
  const scB3 = fileOf(dB3, 'scanned_noText.pdf');
  let hangLeft = ''; try { hangLeft = execFileSync('pgrep', ['-fl', 'sleep 600']).toString().trim(); } catch (_) {}
  log('AC-38④', scB3.status === 'unparseable' && scB3.statusText === '无法解析（OCR 超时）' && dB3.files.filter((f) => f.name !== 'scanned_noText.pdf').every((f) => f.status === 'done') && dB3.results && sp3.length === 2 && sp3[1].timeout === 300000 && !hangLeft,
    `假 swift 一直不返回（垫片把 300000ms 缩为 4000ms）→ ${Date.now() - tt}ms 后任务完成；扫描版「${scB3.statusText}」，说明「${scB3.error}」；其它 2 篇：${dB3.files.filter((f) => f.name !== 'scanned_noText.pdf').map((f) => f.statusText).join('、')}；有综合结果=${!!dB3.results}；被测代码传入的原始 timeout=${sp3[1] && sp3[1].timeout}ms；超时后残留的假 swift 进程：${hangLeft || '无'}`);

  // 浏览器（B 服务器）：复选框、默认不勾选、处理页状态文字
  ctrl('ok_slow:3');
  await open('#upload');
  const optB = await ev(`const o=document.getElementById('ocr-option'); return {visible:o.offsetParent!==null, text:o.innerText.trim(), checked:document.getElementById('ocr-check').checked, type:document.getElementById('ocr-check').type};`);
  log('AC-38③', optB.visible && optB.text === '对扫描版 PDF 启用 OCR（很慢：每篇可能需要数分钟）' && optB.checked === false && optB.type === 'checkbox',
    `OCR_ENABLED=1 时上传页复选框可见=${optB.visible}，文字「${optB.text}」，默认勾选=${optB.checked}`);
  await chooseFiles([SCANNED, SAMPLES[3]]);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===2`, 60000);
  const estB0 = await ev(`return document.getElementById('estimate-box').innerText;`);
  await ev(`document.getElementById('ocr-check').click(); return 1;`);
  const estB1 = await ev(`return document.getElementById('estimate-box').innerText;`);
  uiText.uploadOcr = await ev(uiOf('#view-upload'));
  const nSw0 = swiftProcs().length;
  await ev(`window.confirm=()=>true; document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`location.hash==='#process'`, 30000);
  let ocrCell = '';
  const tq = Date.now();
  while (Date.now() - tq < 15000) {
    const c = await ev(`const tr=[...document.querySelectorAll('#status-table tbody tr')].find(r=>r.children[0].innerText.includes('scanned_noText')); return tr ? tr.children[1].innerText : '';`);
    if (c === 'OCR 识别中（较慢）') { ocrCell = c; break; }
    await L.sleep(100);
  }
  uiText.processOcr = await ev(uiOf('#view-process'));
  await waitFor(`!document.getElementById('btn-goto-results').classList.contains('hidden')`, 60000);
  const finalCell = await ev(`const tr=[...document.querySelectorAll('#status-table tbody tr')].find(r=>r.children[0].innerText.includes('scanned_noText')); return tr ? tr.children[1].innerText : '';`);
  log('AC-38③', ocrCell === 'OCR 识别中（较慢）' && swiftProcs().length === nSw0 + 1,
    `勾选前提示「${estB0}」；勾选后提示「${estB1}」；点开始 → 处理页扫描版状态格显示「${ocrCell}」，结束后为「${finalCell}」；本次 swift 调用 ${swiftProcs().length - nSw0} 次`);

  // ======================= C. 公网 + OCR_ENABLED=1：OCR 计入并发（默认 MAX=2；再测 MAX=1） =======================
  await start('C-pub-ocr', { PUBLIC_MODE: '1', OCR_ENABLED: '1', ANTHROPIC_API_KEY: AUTHOR_KEY });
  const sC = (await L.api('GET', '/api/settings')).data;
  log('AC-38⑤', sC.ocrAvailable === true && sC.publicMode === true, `公网模式且作者设置 OCR_ENABLED=1 → ocrAvailable=${sC.ocrAvailable}（作者明确设置时才提供）`);
  ctrl('ok_slow:8');
  const X = (await up([SCANNED])).data.batch; const Y = (await up([SCANNED])).data.batch; const Z = (await up([SAMPLES[4]])).data.batch;
  const sx = await L.api('POST', `/api/batches/${X.id}/start`, { llm: {}, ocr: true });
  const sy = await L.api('POST', `/api/batches/${Y.id}/start`, { llm: {}, ocr: true });
  await L.sleep(500);
  const vx = (await L.api('GET', `/api/batches/${X.id}`)).data; const vy = (await L.api('GET', `/api/batches/${Y.id}`)).data;
  const sz = await L.api('POST', `/api/batches/${Z.id}/start`, { llm: {} });
  // 浏览器：同时页面上传一篇并点开始，看页面提示（AC-35 页面）
  await open('#upload');
  await chooseFiles([SAMPLES[5]]);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===1 && !document.getElementById('btn-start').disabled`, 60000);
  await ev(`window.confirm=()=>true; document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`document.getElementById('upload-msg').className.includes('error')`, 20000);
  const busyMsg = await ev(`return document.getElementById('upload-msg').innerText;`);
  const busyHash = await ev(`return location.hash;`);
  log('AC-38④/AC-35', sx.status === 200 && sy.status === 200 && vx.files[0].status === 'ocr' && vy.files[0].status === 'ocr' && sz.status === 429 && sz.data.error === '当前排队人数较多，请稍后再试' && busyMsg === '当前排队人数较多，请稍后再试' && busyHash === '#upload',
    `默认 MAX_CONCURRENT_JOBS=2：两个只含扫描版的任务 X、Y 勾选 OCR 开始 → ${sx.status}/${sy.status}，0.5 秒后状态 ${vx.files[0].statusText}/${vy.files[0].statusText}（只在做 OCR）；第三个任务 Z（API）→ ${sz.status}「${sz.data.error}」；浏览器页面上传 1 篇点「开始分析」→ 页面提示「${busyMsg}」，停留 ${busyHash}`);
  await L.waitDone(X.id, null, 60000, 200); await L.waitDone(Y.id, null, 60000, 200);
  const sz2 = await L.api('POST', `/api/batches/${Z.id}/start`, { llm: {} });
  const dZ = await L.waitDone(Z.id, null, 60000, 200);
  log('AC-35', sz2.status === 200 && dZ.stage === 'done', `X、Y 的 OCR 结束后（${(await L.api('GET', `/api/batches/${X.id}`)).data.files[0].statusText}），Z 再开始 → ${sz2.status}，完成 stage=${dZ.stage}`);
  await start('C2-pub-ocr-max1', { PUBLIC_MODE: '1', OCR_ENABLED: '1', ANTHROPIC_API_KEY: AUTHOR_KEY, MAX_CONCURRENT_JOBS: '1' });
  ctrl('ok_slow:5');
  const X1 = (await up([SCANNED])).data.batch; const Z1 = (await up([SAMPLES[4]])).data.batch;
  const sx1 = await L.api('POST', `/api/batches/${X1.id}/start`, { llm: {}, ocr: true });
  await L.sleep(300);
  const sz1 = await L.api('POST', `/api/batches/${Z1.id}/start`, { llm: {} });
  const sx1b = await L.api('POST', `/api/batches/${(await up([SCANNED])).data.batch.id}/start`, { llm: {}, ocr: true });
  await L.waitDone(X1.id, null, 60000, 200);
  const sz1b = await L.api('POST', `/api/batches/${Z1.id}/start`, { llm: {} });
  await L.waitDone(Z1.id, null, 60000, 200);
  log('AC-38④/AC-35', sx1.status === 200 && sz1.status === 429 && sx1b.status === 429 && sz1b.status === 200,
    `MAX_CONCURRENT_JOBS=1：OCR 任务开始 ${sx1.status}；OCR 进行中，另一个普通任务 → ${sz1.status}「${sz1.data.error}」，另一个 OCR 任务 → ${sx1b.status}；OCR 结束后普通任务 → ${sz1b.status}`);

  // ======================= D. 公网，不设 OCR_ENABLED：不可用；AC-33 设置页 =======================
  await start('D-pub', { PUBLIC_MODE: '1', ANTHROPIC_API_KEY: AUTHOR_KEY });
  const nSwD = swiftProcs().length; ctrl('ok');
  const sD = (await L.api('GET', '/api/settings')).data;
  const bD = (await up([SCANNED, SAMPLES[0], SAMPLES[1]])).data.batch;
  const stD = await L.api('POST', `/api/batches/${bD.id}/start`, { llm: {}, ocr: true });
  const dD = await L.waitDone(bD.id, null, 60000, 200);
  await open('#upload');
  const optD = await ev(`const o=document.getElementById('ocr-option'); return {hidden:o.classList.contains('hidden'), visible:o.offsetParent!==null};`);
  log('AC-38⑤', sD.ocrAvailable === false && stD.status === 200 && fileOf(dD, 'scanned_noText.pdf').status === 'unparseable' && swiftProcs().length === nSwD && optD.hidden && !optD.visible,
    `公网模式、不设 OCR_ENABLED → ocrAvailable=${sD.ocrAvailable}；页面复选框可见=${optD.visible}；start 强行带 ocr:true → ${stD.status}，扫描版「${fileOf(dD, 'scanned_noText.pdf').statusText}」，swift 调用 ${swiftProcs().length - nSwD} 次`);
  uiText.uploadPublic = await ev(uiOf('#view-upload'));
  // AC-33 页面
  await open('#settings');
  await waitFor(`document.getElementById('key-state').innerText.length>0`);
  const ps = await ev(`const vis=(e)=>e.offsetParent!==null; const f=document.getElementById('settings-form');
    return {notice: vis(document.getElementById('public-notice')) ? document.getElementById('public-notice').innerText : '', formVisible: vis(f),
      localOnly:[...document.querySelectorAll('#view-settings .local-only')].filter(vis).length, provider:[...f.provider.options].map(o=>o.value+':'+o.text), keyState:document.getElementById('key-state').innerText,
      ls: localStorage.getItem('gap-guest-llm')};`);
  uiText.settingsPublic = await ev(uiOf('#view-settings')) + '\n' + (await ev(`return [...document.querySelectorAll('#view-settings input[placeholder]')].map(i=>i.placeholder).join(' ');`));
  // 填访客配置并保存：记录保存期间页面发出的请求
  await ev(`window.__req=[]; const of=window.fetch; window.fetch=(...a)=>{window.__req.push([String(a[0]), a[1]&&a[1].method||'GET', a[1]&&a[1].body?String(a[1].body):'']); return of(...a);}; return 1;`);
  await ev(`const f=document.getElementById('settings-form'); f.provider.value='claude'; f.apiKey.value=${JSON.stringify(GUEST_KEY)}; f.extractModel.value='guest-ex'; f.synthModel.value='guest-syn'; f.requestSubmit(); return 1;`);
  await L.sleep(500);
  const saved = await ev(`return {ls: localStorage.getItem('gap-guest-llm'), msg: document.getElementById('settings-msg').innerText, req: window.__req, keyState: document.getElementById('key-state').innerText};`);
  await open('#settings');
  await waitFor(`document.getElementById('key-state').innerText.length>0`);
  const after = await ev(`const f=document.getElementById('settings-form'); return {keyVal: f.apiKey.value===${JSON.stringify(GUEST_KEY)}, prov: f.provider.value, ex: f.extractModel.value, keyState: document.getElementById('key-state').innerText, ls: localStorage.getItem('gap-guest-llm')};`);
  const lsObj = JSON.parse(saved.ls || '{}');
  const ddFiles = fs.existsSync(srv.dataDir) ? execFileSync('find', [srv.dataDir, '-type', 'f']).toString().trim().split('\n').filter(Boolean) : [];
  const ddHit = ddFiles.filter((f) => frag(fs.readFileSync(f, 'latin1'), GUEST_KEY));
  // 开始分析时请求体是否带上访客配置（只看请求体，不发送：拦截 /start 并返回伪造错误）
  await open('#upload');
  await chooseFiles([SAMPLES[6]]);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===1 && !document.getElementById('btn-start').disabled`, 60000);
  await ev(`window.__start=null; const of=window.fetch; window.fetch=(u,o)=>{ if(String(u).endsWith('/start')){ window.__start=o&&o.body; return Promise.resolve(new Response(JSON.stringify({error:'测试拦截'}),{status:400,headers:{'content-type':'application/json'}})); } return of(u,o); }; window.confirm=()=>true; document.getElementById('btn-start').click(); return 1;`);
  await L.sleep(800);
  const startBody = JSON.parse((await ev(`return window.__start;`)) || '{}');
  const domD = await ev(`return document.documentElement.outerHTML;`);
  log('AC-33页面', ps.notice.startsWith('默认使用作者提供的模型服务；也可以填写你自己的 key，只保存在你的浏览器中') && ps.formVisible && ps.localOnly === 0 && lsObj.apiKey === GUEST_KEY && saved.req.length === 0 && after.keyVal && after.prov === 'claude' && after.ex === 'guest-ex' && ddHit.length === 0 && startBody.llm && startBody.llm.apiKey === GUEST_KEY && !frag(domD, AUTHOR_KEY),
    `公网设置页可见文案「${ps.notice}」；表单可见=${ps.formVisible}；本机说明可见 ${ps.localOnly} 条；服务商选项 ${ps.provider.join(',')}；初始 key 状态「${ps.keyState}」，localStorage=${ps.ls}。填写访客 key、模型后点保存 → 提示「${saved.msg}」，key 状态「${saved.keyState}」，localStorage['gap-guest-llm'] 含访客 key=${lsObj.apiKey === GUEST_KEY}（模型 ${lsObj.extractModel}/${lsObj.synthModel}）；保存期间页面发出请求 ${saved.req.length} 个；重新载入页面后表单回填 key=${after.keyVal}、服务商 ${after.prov}、抽取模型 ${after.ex}；服务器 DATA_DIR ${ddFiles.length} 个文件含访客 key 片段 ${ddHit.length} 个；点「开始分析」时请求体 llm.apiKey=访客 key：${startBody.llm && startBody.llm.apiKey === GUEST_KEY}（本请求被测试拦截，未发出）；页面 DOM 含作者 key 片段=${frag(domD, AUTHOR_KEY)}`);
  await ev(`localStorage.removeItem('gap-guest-llm'); return 1;`);

  // ======================= E. 本机模式主回归（不开 OCR） =======================
  await start('E-local', {});
  await L.api('POST', '/api/settings', { provider: 'claude', claude: { apiKey: LOCAL_KEY, baseURL: 'http://127.0.0.1:3931/none' } }); // 连通性测试指向本机未监听端口，不发外部请求
  await open('#upload');
  // AC-04：直接选择 31MB PDF（真实文件）+ txt + 1 篇正常 PDF
  await chooseFiles([BIG, NOTPDF, SAMPLES[0]]);
  await waitUploadIdle();
  const msg04 = await ev(`return document.getElementById('upload-msg').innerText;`);
  const rows04 = await ev(`return [...document.querySelectorAll('#file-table tbody tr')].map(tr=>tr.children[0].innerText);`);
  const api04 = await L.api('POST', '/api/batches', L.form([BIG]));
  const api04b = await L.api('POST', '/api/batches', L.form([NOTPDF]));
  log('AC-04', /big_31mb\.pdf：超过 30MB，已拒绝/.test(msg04) && /not_pdf\.txt：不是 PDF/.test(msg04) && rows04.length === 1 && (api04.status >= 400 ? /30MB/.test(JSON.stringify(api04.data)) : ((api04.data.rejected || []).some((x) => x.name === 'big_31mb.pdf' && /30MB/.test(x.error)) && api04.data.batch.files.length === 0)) && ((api04b.data.rejected || []).some((x) => /不是 PDF/.test(x.error)) || api04b.status >= 400) && !(api04b.data.batch && api04b.data.batch.files.length),
    `页面文件选择框直接选 fixtures/big_31mb.pdf（${fs.statSync(BIG).size} 字节）、not_pdf.txt、1 篇样例 → 提示「${msg04.replace(/\n/g, ' / ')}」，清单只有 ${rows04.length} 行（${rows04.join(',')}）；绕过页面直接 POST 31MB 文件到 /api/batches → ${api04.status}，rejected=${JSON.stringify(api04.data.rejected || api04.data.error)}，入批 ${api04.data.batch ? api04.data.batch.files.length : 0} 篇；直接 POST txt → ${api04b.status}，rejected=${JSON.stringify(api04b.data.rejected || api04b.data.error)}，入批 ${api04b.data.batch ? api04b.data.batch.files.length : 0} 篇`);
  uiText.upload = await ev(uiOf('#view-upload')) + '\n' + (await ev(uiOf('header'))) + '\n' + msg04;
  // AC-20 样例
  await ev(`document.getElementById('btn-clear').click(); return 1;`);
  const sb = await ev(`const b=document.getElementById('btn-sample'); return {t:b.innerText, vis:b.offsetParent!==null};`);
  await ev(`document.getElementById('btn-sample').click(); return 1;`);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===10 && document.getElementById('upload-msg').className.includes('ok')`, 120000);
  const sMsg = await ev(`return document.getElementById('upload-msg').innerText;`);
  const sRows = await ev(`return [...document.querySelectorAll('#file-table tbody tr')].map(tr=>tr.children[0].innerText + '|' + tr.children[3].innerText.split('\\n')[0]);`);
  log('AC-20', sb.t === '用样例文献试一下' && sb.vis && sRows.length === 10 && sRows.every((r) => r.endsWith('|可解析')) && SAMPLES.every((p) => sRows.some((r) => r.startsWith(path.basename(p) + '|'))),
    `本机模式首页按钮「${sb.t}」可见=${sb.vis}；点击后清单 ${sRows.length} 行、全部「可解析」且与 ziliao/样例PDF 的 10 个文件一一对应；提示「${sMsg}」`);
  uiText.upload += '\n' + sMsg + '\n' + (await ev(`return document.getElementById('estimate-box').innerText.replace(/claude-[a-z0-9-]+/g,'');`));
  await ev(`window.confirm=()=>true; document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`location.hash==='#process'`, 30000);
  await waitFor(`!document.getElementById('btn-goto-results').classList.contains('hidden')`, 120000);
  uiText.process = await ev(uiOf('#view-process'));
  await ev(`document.getElementById('btn-goto-results').click(); return 1;`);
  await waitFor(`!document.getElementById('results-body').classList.contains('hidden')`);
  uiText.topics = await ev(uiOf('#view-results'));
  await ev(`document.querySelector('.tab[data-tab=gaps]').click(); return 1;`);
  const legend = await ev(`return [...document.querySelectorAll('#tab-gaps .gap-legend dt')].slice(1).map((d)=>d.innerText + '：' + (d.nextElementSibling?d.nextElementSibling.innerText:''));`);
  const groups = await ev(`return [...document.querySelectorAll('#tab-gaps .gap-group')].map(g=>g.querySelector('h2').innerText + ' / ' + g.querySelector('.plain').innerText);`);
  const legendVisible = await ev(`const l=document.querySelector('#tab-gaps .gap-legend'); return !!l && l.offsetParent!==null;`);
  uiText.gaps = await ev(uiOf('#tab-gaps'));
  const GT = ['理论视角', '研究方法', '数据与测度', '研究情境（地区、行业、人群）', '结论矛盾', '研究对象空白', '管理实践问题'];
  log('AC-21', legendVisible && legend.length === 7 && GT.every((n, i) => legend[i].startsWith(n + '：') && legend[i].length > n.length + 8) && groups.length === 7,
    `10 篇样例结果页「缺口」标签：白话解释 ${legend.length} 条（可见=${legendVisible}）：${legend.join(' | ')}；7 类分组 ${groups.length} 个，每组标题下也有同一句解释`);
  await ev(`document.querySelector('.tab[data-tab=evidence]').click(); return 1;`);
  uiText.evidence = await ev(uiOf('#tab-evidence'));
  // 用 API 找到这个样例批次：页面 fetch 了 /api/batches/<id>；从 performance 记录取
  const sid = await ev(`const e=performance.getEntriesByType('resource').map(x=>x.name).filter(n=>/\\/api\\/batches\\/[^/]+$/.test(n)).pop(); return e ? e.split('/').pop() : '';`);
  const bS = (await L.api('GET', `/api/batches/${sid}`)).data;
  await ac14('AC-14', bS);
  uiText.themes = await ev(uiOf('#tab-themes'));

  // AC-17 本机设置页
  await open('#settings');
  await waitFor(`document.getElementById('key-state').innerText.length>0`);
  const st17 = await ev(`const f=document.getElementById('settings-form'); const vis=(e)=>e.offsetParent!==null; const lab=(n)=>f[n].closest('label').childNodes[0].textContent.trim();
    return {prov:[...f.provider.options].map(o=>o.value+':'+o.text), ex:{vis:vis(f.extractModel), label:lab('extractModel'), v:f.extractModel.value}, sy:{vis:vis(f.synthModel), label:lab('synthModel'), v:f.synthModel.value},
      keyType:f.apiKey.type, keyVal:f.apiKey.value, base:vis(f.baseURL), test:vis(document.getElementById('btn-test')), keyState:document.getElementById('key-state').innerText,
      local:[...document.querySelectorAll('#view-settings .local-only')].filter(vis).map(e=>e.innerText), pubNotice: vis(document.getElementById('public-notice'))};`);
  uiText.settings = await ev(uiOf('#view-settings')) + '\n' + (await ev(`return [...document.querySelectorAll('#view-settings input[placeholder]')].map(i=>i.placeholder).join(' ') + '\\n' + document.title;`));
  // 切到 OpenAI 再切回，并做一次连通性测试（mock 模式，不发外部请求）
  await ev(`const f=document.getElementById('settings-form'); f.provider.value='openai'; f.provider.dispatchEvent(new Event('change')); return 1;`);
  const oa = await ev(`const f=document.getElementById('settings-form'); return {ex:f.extractModel.value, sy:f.synthModel.value, ks:document.getElementById('key-state').innerText};`);
  await ev(`const f=document.getElementById('settings-form'); f.provider.value='claude'; f.provider.dispatchEvent(new Event('change')); document.getElementById('btn-test').click(); return 1;`);
  await waitFor(`!document.getElementById('settings-msg').innerText.includes('正在')`, 20000);
  const testMsg = await ev(`return document.getElementById('settings-msg').innerText;`);
  const dom17 = await ev(`return document.documentElement.outerHTML;`);
  const con17 = consoleMsgs.some((m) => frag(m, LOCAL_KEY));
  log('AC-17', st17.prov.length === 2 && st17.ex.vis && st17.sy.vis && /抽取模型/.test(st17.ex.label) && /综合模型/.test(st17.sy.label) && st17.keyType === 'password' && st17.keyVal === '' && st17.base && st17.test && /\*{4}/.test(st17.keyState) && !st17.pubNotice && !frag(dom17, LOCAL_KEY) && !con17,
    `本机设置页：服务商 ${st17.prov.join(',')}；两个模型输入框可见：「${st17.ex.label}」=${st17.ex.v}、「${st17.sy.label}」=${st17.sy.v}；切到 OpenAI 时为 ${oa.ex || '(空)'}/${oa.sy || '(空)'}、key「${oa.ks}」；key 输入框 type=${st17.keyType}、值为空=${st17.keyVal === ''}；API 地址框、测试按钮可见=${st17.base}/${st17.test}；已保存 key 显示「${st17.keyState}」；本机说明 ${st17.local.length} 条；点测试连通性 →「${testMsg}」；DOM（${dom17.length} 字符）含 key 片段=${frag(dom17, LOCAL_KEY)}；控制台 ${consoleMsgs.length} 条含 key 片段=${con17}`);

  // ======================= AC-24 多批：25 篇 =======================
  await open('#upload');
  await chooseFiles(U25);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===25 && !document.getElementById('upload-msg').innerText.includes('正在')`, 300000);
  const est25 = await ev(`return document.getElementById('estimate-box').innerText;`);
  const ok25 = await ev(`return [...document.querySelectorAll('#file-table tbody tr')].filter(tr=>tr.children[3].innerText.startsWith('可解析')).length;`);
  await ev(`window.confirm=()=>true; document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`location.hash==='#process'`, 30000);
  const stages = new Set(); const t25 = Date.now();
  while (Date.now() - t25 < 300000) {
    const s = await ev(`return {s:document.getElementById('stage-text').innerText, done:!document.getElementById('btn-goto-results').classList.contains('hidden'), tags:[...document.querySelectorAll('#status-table tbody tr td:first-child .muted')].map(x=>x.innerText)};`);
    stages.add(s.s); if (s.done) break; await L.sleep(100);
  }
  const tags25 = await ev(`return [...document.querySelectorAll('#status-table tbody tr td:first-child .muted')].map(x=>x.innerText);`);
  const bid25 = await ev(`const e=performance.getEntriesByType('resource').map(x=>x.name).filter(n=>/\\/api\\/batches\\/[^/]+$/.test(n)).pop(); return e ? e.split('/').pop() : '';`);
  const b25 = (await L.api('GET', `/api/batches/${bid25}`)).data;
  log('AC-24多批', ok25 === 25 && /将分 3 批抽取/.test(est25) && [...stages].some((s) => /第 \d\/3 批/.test(s)) && b25.chunk.total === 3 && b25.stage === 'done' && b25.files.filter((f) => f.status === 'done').length === 25,
    `页面一次选择 25 篇（ziliao/AI就业文献PDF 按名排序前 25 篇）：可解析 ${ok25}；上传页「${est25.split('。')[0]}」；处理页出现的阶段文字：${[...stages].filter(Boolean).join(' / ')}；批次标签 ${[...new Set(tags25)].join('、')}；完成 ${b25.files.filter((f) => f.status === 'done').length}/25，chunk=${JSON.stringify(b25.chunk)}；综合证据 ${b25.results.evidence.length} 条，缺口 ${b25.results.gaps.length}，选题 ${b25.results.topics.length}`);
  await ev(`document.getElementById('btn-goto-results').click(); return 1;`);
  await waitFor(`!document.getElementById('results-body').classList.contains('hidden')`);
  const docsInEv = new Set(b25.results.evidence.map((e) => e.docName)).size;
  await ac12('AC-24多批·AC-12', 20261205);
  await ac14('AC-24多批·AC-14', b25);
  const dom25 = await ev(`return document.documentElement.outerHTML;`);
  const md = (await L.api('GET', `/api/batches/${bid25}/export?format=md`)).data.toString('utf8');
  const docx = (await L.api('GET', `/api/batches/${bid25}/export?format=docx`)).data;
  const docxT = (() => { const p = path.join(T, `v07_export25_${RUN}.docx`); fs.writeFileSync(p, docx); return L.docxText(p); })();
  const view25 = JSON.stringify(b25);
  const srvLog = srv.log();
  log('AC-24多批·AC-17', !frag(dom25, LOCAL_KEY) && !consoleMsgs.some((m) => frag(m, LOCAL_KEY)) && !frag(md, LOCAL_KEY) && !frag(docxT, LOCAL_KEY) && !frag(docx.toString('latin1'), LOCAL_KEY) && !frag(view25, LOCAL_KEY) && !frag(srvLog, LOCAL_KEY),
    `25 篇多批结果（证据覆盖 ${docsInEv} 篇文献）：结果页 DOM 含本机 key 片段=${frag(dom25, LOCAL_KEY)}；控制台 ${consoleMsgs.length} 条含片段=${consoleMsgs.some((m) => frag(m, LOCAL_KEY))}；导出 md（${md.length} 字符）=${frag(md, LOCAL_KEY)}、docx 文本/原始字节=${frag(docxT, LOCAL_KEY)}/${frag(docx.toString('latin1'), LOCAL_KEY)}；批次接口=${frag(view25, LOCAL_KEY)}；服务日志=${frag(srvLog, LOCAL_KEY)}`);
  await L.api('POST', '/api/settings', { claude: { clearKey: true }, openai: { clearKey: true } });

  // ======================= AC-22 界面文字 =======================
  const ALLOW = new Set(['AI', 'PDF', 'pdf', 'zip', 'ZIP', 'MB', 'KB', 'key', 'OCR', 'API', 'token', 'Claude', 'Anthropic', 'OpenAI', 'Word', 'Markdown', 'https', 'MVP', 'data', 'settings', 'json']);
  const words = {};
  for (const [part, t0x] of Object.entries(uiText)) {
    const t = t0x.replace(/[\w\-，。、：（）_.一-鿿 ]*\.(pdf|txt)/g, '').replace(/sk-\*{4}[0-9A-Za-z]{4}/g, '').replace(/「[^」]*」/g, '').replace(/《[^》]*》/g, '').replace(/claude-[a-z0-9-]+|gpt-[a-z0-9.-]+/g, '');
    for (const w of t.match(/[A-Za-z][A-Za-z\-]*/g) || []) { words[w] = words[w] || { n: 0, parts: new Set() }; words[w].n++; words[w].parts.add(part); }
  }
  const allowed = Object.keys(words).filter((w) => ALLOW.has(w));
  const other = Object.keys(words).filter((w) => !ALLOW.has(w));
  log('AC-22', other.length === 0,
    `采集界面：${Object.keys(uiText).join('、')}（已排除文件名、原句、摘要、模型名和 key 掩码）。允许的词：${allowed.map((w) => `${w}×${words[w].n}`).join('、')}。其余英文单词：${other.length ? other.map((w) => `${w}×${words[w].n}（${[...words[w].parts].join('/')}）`).join('、') : '无'}`);
  fs.writeFileSync(path.join(L.OUT, 'v07_ui_text.txt'), Object.entries(uiText).map(([k, v]) => `### ${k}\n${v}`).join('\n\n'));
} catch (e) {
  log('异常', false, e.stack);
} finally {
  try { ws && ws.close(); } catch (_) {}
  chrome.kill('SIGTERM');
  try { await L.stopServer(srv); } catch (_) {}
  try { psStop(); } catch (_) {}
  R.push({ k: 'console', ok: true, msg: JSON.stringify(consoleMsgs.slice(0, 40)) });
  const out = JSON.stringify(R, null, 1).split(LOCAL_KEY).join('<LOCALKEY>').split(AUTHOR_KEY).join('<AUTHORKEY>').split(GUEST_KEY).join('<GUESTKEY>');
  fs.writeFileSync(path.join(L.OUT, 'v07_summary.json'), out);
  console.log(`\n合计 PASS ${R.filter((x) => x.ok && x.k !== 'console').length}，FAIL ${R.filter((x) => !x.ok).length}`);
}

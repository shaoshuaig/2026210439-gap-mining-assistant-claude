// v0.4 浏览器端检查（本机 Chrome 无头 + CDP）：AC-26/27/28/30/31/32 页面、AC-12 回归、公网模式设置页与样例按钮（AC-33 页面、AC-37）
// 用法：TEST_MVP_DIR=<冻结副本> TEST_PORT=3923 node tests/mvp/run_v04_browser.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import * as L from './lib.mjs';
import { startFake } from './fake_upstream_v04.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04';
const RUN = Date.now();
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const CDP_PORT = 9341;
const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const SAMPLES = fs.readdirSync(L.SAMPLE_DIR).filter((n) => n.endsWith('.pdf')).sort().map((n) => path.join(L.SAMPLE_DIR, n));
const CANARY = 'sk-' + crypto.randomBytes(36).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 48);
const LOCAL_KEY = 'sk-LOCALFAKE' + crypto.randomBytes(16).toString('hex');
const frag = (s, k) => { for (let i = 3; i + 8 <= k.length; i++) if (s.includes(k.slice(i, i + 8))) return true; return false; };

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'mvp-v04-chrome-'));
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
  await cdp('Page.navigate', { url: 'about:blank' }); // 先离开，保证每次都是整页重新加载（仅改 hash 不会重载）
  await L.sleep(200);
  await cdp('Page.navigate', { url: L.BASE + '/' + (hash || '#upload') });
  await L.sleep(300);
  await waitFor(`document.readyState==='complete' && window.PdfViewer && window.TextMatch`);
  await L.sleep(300);
  await hookFetch();
}
const drop = (filesExpr) => ev(`const files=${filesExpr}; const dt=new DataTransfer(); for(const f of await files) dt.items.add(f);
  document.getElementById('dropzone').dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true})); return true;`);
// 用一个辅助批次提供 PDF 字节，页面里构造 File 后拖入（模拟用户拖拽上传）
async function dropSamples(paths) {
  const h = (await L.api('POST', '/api/batches', L.form(paths))).data.batch;
  const list = h.files.map((f) => `[${JSON.stringify(f.id)},${JSON.stringify(f.name)}]`).join(',');
  await drop(`Promise.all([${list}].map(async ([id,n])=>new File([await (await fetch('/api/batches/${h.id}/files/'+id+'/pdf')).blob()], n, {type:'application/pdf'})))`);
  await waitFor(`document.querySelectorAll('#file-table tbody tr').length===${paths.length} && !document.getElementById('upload-msg').innerText.includes('正在')`, 120000);
}
const installConfirm = (ret) => ev(`window.__confirms=[]; window.confirm=(m)=>{window.__confirms.push(m); return ${ret};}; return 1;`);
// 记录页面自身 api() 收到的批次 id（包装 window.fetch，只读响应副本）
const hookFetch = () => ev(`if(!window.__hooked){window.__hooked=1; window.__ids=[]; const of=window.fetch; window.fetch=async(...a)=>{const r=await of(...a); try{ if(String(a[0]).startsWith('/api/batches') && !String(a[0]).includes('/pdf')){ const j=await r.clone().json(); const id=(j&&j.batch&&j.batch.id)||(j&&j.files&&j.id); if(id) window.__ids.push(id);} }catch(_){} return r;};} return 1;`);
const curBatchId = async () => ev(`return window.__ids[window.__ids.length-1];`);

const fake = await startFake(3924);
let srv;
try {
  for (let i = 0; i < 50; i++) { try { const ver = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); const page = ver.find((t) => t.type === 'page'); ws = new WebSocket(page.webSocketDebuggerUrl); break; } catch (_) { await L.sleep(200); } }
  await new Promise((r) => ws.addEventListener('open', r));
  ws.addEventListener('message', (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
    if (d.method === 'Runtime.consoleAPICalled') consoleMsgs.push(d.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
    if (d.method === 'Runtime.exceptionThrown') consoleMsgs.push('EXC ' + JSON.stringify(d.params.exceptionDetails).slice(0, 300));
    if (d.method === 'Log.entryAdded') consoleMsgs.push('LOG ' + d.params.entry.text);
  });
  await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Log.enable');

  // ======================= Part L：本机模式 + 假上游（高价模型使预估 > ¥10） =======================
  const DL = path.join(T, `data-br-local-${RUN}`);
  srv = await L.startServer({ LLM_PROVIDER: '', PUBLIC_MODE: '', DATA_DIR: DL });
  await L.api('POST', '/api/settings', { provider: 'claude', claude: { apiKey: LOCAL_KEY, baseURL: 'http://127.0.0.1:3924/legit', extractModel: 'claude-opus-5-5', synthModel: 'claude-opus-5-5' } });
  await open('#upload');
  const U25 = Array.from({ length: 25 }, (_, i) => path.join(T, 'fx', 'u61', `u${String(i + 1).padStart(2, '0')}.pdf`));
  await dropSamples(U25);
  const est = await ev(`return document.getElementById('estimate-box').innerText;`);
  const cost = Number((est.match(/约 ¥([\d.]+)/) || [])[1]);
  // AC-26 取消
  fake.setMode('ok'); const n0 = fake.reqs.length;
  await installConfirm(false);
  await ev(`document.getElementById('btn-start').click(); return 1;`);
  await L.sleep(800);
  const conf = await ev(`return window.__confirms;`);
  const msgCancel = await ev(`return document.getElementById('upload-msg').innerText;`);
  const bidL = await curBatchId();
  const stL = (await L.api('GET', `/api/batches/${bidL}`)).data;
  log('AC-26', cost > 10 && conf.length === 1 && /25 篇/.test(conf[0]) && conf[0].includes(`¥${cost.toFixed(2)}`) && stL.stage === 'upload' && fake.reqs.length === n0,
    `抽取/综合均设 claude-opus-5-5，25 篇（内容互不相同）预估「${est.slice(est.indexOf('预估'), est.indexOf('（'))}」(¥${cost})；点开始 → 弹出确认框 ${conf.length} 次：「${conf[0]}」；点取消 → 提示「${msgCancel}」，批次 stage=${stL.stage}，上游收到请求 ${fake.reqs.length - n0} 个（未开始，也未测连通性）`);
  // AC-31 连通性不通
  fake.setMode('down'); const n1 = fake.reqs.length;
  await installConfirm(true);
  await ev(`document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`document.getElementById('upload-msg').className.includes('error')`, 60000);
  const msgDown = await ev(`return document.getElementById('upload-msg').innerText;`);
  const stL2 = (await L.api('GET', `/api/batches/${bidL}`)).data;
  const hash2 = await ev(`return location.hash;`);
  log('AC-31', /连通性测试未通过，未开始分析/.test(msgDown) && /[一-鿿]/.test(msgDown) && stL2.stage === 'upload' && hash2 === '#upload' && fake.reqs.slice(n1).every((q) => q.isConn),
    `确认后上游不通 → 页面提示「${msgDown}」；stage=${stL2.stage}，页面停留 ${hash2}；上游只收到连通性请求 ${fake.reqs.length - n1} 个（max_tokens≤16），未发抽取请求`);
  // AC-26 确认后开始
  fake.setMode('ok');
  await ev(`document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`location.hash==='#process'`, 60000);
  const stL3 = (await L.api('GET', `/api/batches/${bidL}`)).data;
  const conf2 = await ev(`return window.__confirms.length;`);
  log('AC-26', stL3.stage !== 'upload' && conf2 >= 1, `确认框点「确定」→ 连通性通过后开始分析，页面跳到 #process，批次 stage=${stL3.stage}（假上游拒绝抽取，文献会失败，不影响本项）`);
  // AC-32 设置页说明（本机模式）
  await open('#settings');
  await waitFor(`document.getElementById('key-state').innerText.length>0`);
  const localNote = await ev(`return [...document.querySelectorAll('#view-settings .local-only')].filter(e=>e.offsetParent!==null).map(e=>e.innerText);`);
  log('AC-32', localNote.some((t) => t.includes('同学使用时，须使用自己的 API key，并自行确认是否接受所用的中转站')), `本机模式设置页可见说明：${localNote.join(' / ')}`);
  await L.stopServer(srv);

  // ======================= Part M：本机 mock（含失败篇，用于重试触发重新综合） =======================
  const DM = path.join(T, `data-br-mock-${RUN}`);
  srv = await L.startServer({ LLM_PROVIDER: 'mock', MOCK_FAIL_DOC: 'N06', PUBLIC_MODE: '', DATA_DIR: DM });
  await open('#upload');
  // AC-31：清单中只有无法解析的文件
  await dropSamples([path.join(T, 'fx', 'broken.pdf')]); // 以 %PDF- 开头但内容损坏，服务端判为无法解析
  const rowFake = await ev(`return document.querySelector('#file-table tbody tr').innerText.replace(/\\n/g,' ');`);
  const estFake = await ev(`return document.getElementById('estimate-box').innerText;`);
  const bidF = await curBatchId();
  await installConfirm(true);
  await ev(`document.getElementById('btn-start').click(); return 1;`);
  await L.sleep(500);
  const msgNoDocs = await ev(`return document.getElementById('upload-msg').innerText;`);
  const stF = (await L.api('GET', `/api/batches/${bidF}`)).data;
  log('AC-31', msgNoDocs === '没有可分析的文献' && stF.stage === 'upload' && estFake.includes('没有可分析的文献'), `清单只有 1 个无法解析文件（${rowFake}）：清单下方显示「${estFake}」；点开始 → 提示「${msgNoDocs}」，stage=${stF.stage}`);
  await ev(`document.getElementById('btn-clear').click(); return 1;`);
  await dropSamples(SAMPLES);
  await installConfirm(true);
  await ev(`document.getElementById('btn-start').click(); return 1;`);
  await waitFor(`location.hash==='#process'`, 30000);
  const confM = await ev(`return window.__confirms.length;`);
  const estM = await ev(`return document.getElementById('cost-box').innerText;`);
  log('AC-26', confM === 0, `预估 ≤ ¥10 时（${estM.split('\n')[0].slice(0, 30)}…）点开始不弹确认框（弹出 ${confM} 次），直接开始`);
  await waitFor(`!document.getElementById('btn-goto-results').classList.contains('hidden')`, 120000);
  const bidM = await curBatchId();
  let bm = (await L.api('GET', `/api/batches/${bidM}`)).data;
  const vProc = await ev(`return document.getElementById('verify-box').innerText;`);
  const expV = (v) => `模型给出 ${v.given} 条原句，校验通过 ${v.passed} 条（${v.rate}%）`;
  log('AC-27', vProc === '校验通过率：' + expV(bm.verify), `处理页显示「${vProc}」；后端 verify=${JSON.stringify(bm.verify)}（失败篇 ${bm.files.filter((f) => f.status === 'failed').map((f) => f.name.slice(0, 3)).join('/')} 不计入）`);
  await ev(`document.getElementById('btn-goto-results').click(); return 1;`);
  await waitFor(`!document.getElementById('results-body').classList.contains('hidden')`);
  const vRes = await ev(`return document.getElementById('results-verify').innerText;`);
  log('AC-27', vRes === '校验通过率：' + expV(bm.verify), `结果页显示「${vRes}」，与后端一致`);
  // AC-28
  const cand = await ev(`const tc=[...document.querySelectorAll('#tab-topics > .card')]; const gc=[...document.querySelectorAll('#tab-gaps .gap-group .card')]; const rc=[...document.querySelectorAll('#tab-topics .related-gap .card')];
    const has=(c)=>[...c.children].some(x=>x.classList.contains('candidate') && x.textContent.trim()==='候选，需要导师或查新确认');
    return {topics:tc.length, topicsOk:tc.filter(has).length, gaps:gc.length, gapsOk:gc.filter(has).length, related:rc.length, relatedOk:rc.filter(has).length};`);
  await ev(`document.querySelector('.tab[data-tab=gaps]').click(); return 1;`);
  const visCand = await ev(`const c=document.querySelector('#tab-gaps .gap-group .card .candidate'); return c && c.offsetParent!==null ? c.innerText : '';`);
  log('AC-28', cand.topics > 0 && cand.topics === cand.topicsOk && cand.gaps > 0 && cand.gaps === cand.gapsOk && cand.related === cand.relatedOk, `选题卡片 ${cand.topicsOk}/${cand.topics}、缺口卡片 ${cand.gapsOk}/${cand.gaps}、选题内展开的关联缺口卡片 ${cand.relatedOk}/${cand.related} 带「候选，需要导师或查新确认」；缺口标签中可见文字「${visCand}」`);
  // AC-12 回归：随机 10 条证据
  await ev(`document.querySelector('.tab[data-tab=evidence]').click(); return 1;`);
  const evList = await ev(`return [...document.querySelectorAll('#tab-evidence .ev')].map((b,i)=>({i, file:b.dataset.file, name:b.dataset.name, page:+b.dataset.page, quote:b.dataset.quote}));`);
  let seed = 20261205; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const picks = []; const used = new Set();
  while (picks.length < 10 && used.size < evList.length) { const i = Math.floor(rnd() * evList.length); if (!used.has(i)) { used.add(i); picks.push(evList[i]); } }
  const a12 = [];
  for (const p of picks) {
    await ev(`document.querySelectorAll('#tab-evidence .ev')[${p.i}].click(); return 1;`);
    await L.sleep(300);
    await waitFor(`/^(已高亮|原句跨页|本页未能|打开 PDF 失败)/.test(document.getElementById('pdf-quote').innerText) && document.getElementById('pdf-quote').innerText.includes(${JSON.stringify(p.quote.slice(0, 10))})`, 30000);
    const st = await ev(`return {title:document.getElementById('pdf-title').innerText, page:document.getElementById('pdf-page').innerText, q:document.getElementById('pdf-quote').innerText, hl:[...document.querySelectorAll('#pdf-page-box mark.ev-hl')].map(m=>m.textContent).join(''), panel:!document.getElementById('pdf-panel').classList.contains('hidden')};`);
    const ind = L.locate(await L.indepDoc(L.pathResolver()(p.name)), p.quote);
    const shownPage = Number((st.page.match(/第 (\d+) /) || [])[1]);
    const hlOk = L.norm(st.hl) === L.norm(p.quote);
    a12.push({ ok: st.panel && st.title === p.name && shownPage === ind.page && hlOk && st.q.startsWith('已高亮'), doc: p.name.slice(0, 3), indepPage: ind.page, shownPage, hlOk });
  }
  log('AC-12', a12.filter((x) => x.ok).length === 10, `Chrome 无头随机点击 10 条证据：${a12.filter((x) => x.ok).length}/10 正确（文献名一致、页码=独立解析页码、<mark> 高亮文本规范化后=原句）；${JSON.stringify(a12)}`);
  await ev(`document.getElementById('pdf-close').click(); return 1;`);
  // AC-30 页面：标记 → 处理页重试失败篇（触发重新综合）→ 结果页提示
  await ev(`document.querySelector('.tab[data-tab=gaps]').click(); return 1;`);
  await ev(`document.querySelector('#tab-gaps .gap-group .card [data-mark=doubt]').click(); return 1;`);
  await L.sleep(500);
  const marked = (await L.api('GET', `/api/batches/${bidM}`)).data.marks;
  await ev(`location.hash='#process'; return 1;`);
  await waitFor(`document.querySelector('[data-retry]')`, 10000);
  await ev(`document.querySelector('[data-retry]').click(); return 1;`);
  await L.sleep(300);
  await waitFor(`!document.getElementById('btn-goto-results').classList.contains('hidden') && document.querySelectorAll('[data-retry]').length===0`, 60000);
  await L.sleep(1500);
  bm = (await L.api('GET', `/api/batches/${bidM}`)).data;
  await ev(`location.hash='#results'; return 1;`);
  await L.sleep(500);
  const notice = await ev(`const n=document.getElementById('results-notice'); return n.classList.contains('hidden') ? '' : n.innerText;`);
  const muted = await ev(`return [...document.querySelectorAll('#tab-gaps .marks .muted')].map(x=>x.innerText);`);
  log('AC-30', Object.keys(marked).length === 1 && Object.keys(bm.marks).length === 0 && /已重新综合/.test(notice) && muted.every((t) => t.includes('未标记')),
    `页面标存疑（接口 marks=${JSON.stringify(marked)}）→ 处理页「重试这一篇」后重新综合（synthCount=${bm.synthCount}）→ 结果页提示「${notice}」；缺口卡片标记状态均为「未标记」=${muted.every((t) => t.includes('未标记'))}`);
  await L.stopServer(srv);

  // ======================= Part P：公网模式页面 =======================
  const DP = path.join(T, `data-br-public-${RUN}`);
  srv = await L.startServer({ PUBLIC_MODE: '1', LLM_PROVIDER: 'mock', ANTHROPIC_API_KEY: CANARY, LLM_BASE_URL: 'http://127.0.0.1:3924/legit', DATA_DIR: DP });
  await open('#settings');
  await L.sleep(800);
  const ps = await ev(`const v=document.getElementById('view-settings'); const vis=(e)=>e.offsetParent!==null;
    return {notice: vis(document.getElementById('public-notice')) ? document.getElementById('public-notice').innerText : '',
      editable: [...v.querySelectorAll('input,select,textarea,button')].filter(vis).length,
      formVisible: vis(document.getElementById('settings-form')), localOnly: [...v.querySelectorAll('.local-only')].filter(vis).length, text: v.innerText};`);
  log('AC-33页面', ps.notice === '本站由作者绑定模型服务，访问者无需填写 key' && ps.editable === 0 && !ps.formVisible && ps.localOnly === 0,
    `（AC-33 需求变更暂停判定，此处只记录现状）公网设置页可见文字「${ps.text.replace(/\n/g, ' / ')}」；可见可编辑控件 ${ps.editable} 个；表单可见=${ps.formVisible}；本机说明可见 ${ps.localOnly} 条`);
  await open('#upload');
  await L.sleep(800);
  const sb = await ev(`const b=document.getElementById('btn-sample'); return {hidden: b.classList.contains('hidden'), visible: b.offsetParent!==null};`);
  log('AC-37', sb.hidden && !sb.visible, `公网模式上传页「用样例文献试一下」按钮 class 含 hidden=${sb.hidden}，可见=${sb.visible}`);
  for (const h of ['#process', '#results', '#settings', '#upload']) { await ev(`location.hash='${h}'; return 1;`); await L.sleep(300); }
  const dom = await ev(`return document.documentElement.outerHTML;`);
  const res = await ev(`return performance.getEntriesByType('resource').map(e=>e.name);`);
  log('AC-33安全', !dom.includes(CANARY) && !frag(dom, CANARY) && !consoleMsgs.some((m) => frag(m, CANARY)), `公网页面遍历四个视图后 DOM 含 canary 片段=${frag(dom, CANARY)}；控制台 ${consoleMsgs.length} 条消息含片段=${consoleMsgs.some((m) => frag(m, CANARY))}；页面请求的资源 ${res.length} 个`);
  await L.stopServer(srv);
  const lg = srv.log();
  log('AC-33安全', !frag(lg, CANARY), `公网页面测试期间服务日志含 canary 片段=${frag(lg, CANARY)}`);
} catch (e) {
  log('异常', false, e.stack);
} finally {
  try { ws && ws.close(); } catch (_) {}
  chrome.kill('SIGTERM');
  try { await L.stopServer(srv); } catch (_) {}
  await fake.close();
  R.push({ k: 'console', ok: true, msg: JSON.stringify(consoleMsgs.slice(0, 30)) });
  fs.writeFileSync(path.join(L.OUT, 'v04_browser_summary.json'), JSON.stringify(R, null, 1).split(CANARY).join('<CANARY>').split(LOCAL_KEY).join('<LOCALKEY>'));
  console.log(`\n合计 PASS ${R.filter((x) => x.ok && x.k !== 'console').length}，FAIL ${R.filter((x) => !x.ok).length}`);
}

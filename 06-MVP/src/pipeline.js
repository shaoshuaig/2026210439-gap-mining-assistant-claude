// 批次、逐篇抽取、原句校验、跨篇综合、进度与费用
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const recognize = require('./scan.cjs');
const { parsePdf } = require('./pdf');
const llm = require('./llm');
const prompts = require('./prompts');
const { indexDoc, verifyQuote } = require('./verify');
const pricing = require('./pricing');
const { keys: GAP_KEYS } = require('../public/js/gaptypes.js');
const settingsStore = require('./settings');

const CHUNK_SIZE = 10; // 每批 10 篇自动分批抽取
const MAX_SIZE = 30 * 1024 * 1024;
const CONCURRENCY = 4;
const UPLOAD_DIR = path.join(settingsStore.DATA_DIR, 'uploads');
// OCR 可选（AC-38）：只有服务器设置 OCR_ENABLED=1 且运行在 macOS 上才可用，默认关闭
const OCR_AVAILABLE = process.env.OCR_ENABLED === '1' && process.platform === 'darwin';

const batches = new Map();

const STATUS_TEXT = {
  ready: '待开始', unparseable: '无法解析（已跳过）', queued: '排队', parsing: '解析中',
  extracting: '抽取中', done: '完成', failed: '失败', duplicate: '重复，已跳过', ocr: 'OCR 识别中（较慢）'
};
const STATUS_OCR_TIMEOUT = '无法解析（OCR 超时）';
const MSG_NO_DOCS = '没有可分析的文献';
const UPLOAD_MAX_AGE = 7 * 24 * 3600 * 1000; // 启动时清理超过 7 天的上传文件（AC-32）
const PUBLIC_MAX_FILES = 60; // 公网模式下单任务最多 60 篇（AC-35）
const MSG_TOO_MANY = '本次最多 60 篇';

function newBatch() {
  const id = crypto.randomBytes(16).toString('hex'); // 128 位随机值，不可猜测（AC-36）
  const b = {
    id, createdAt: Date.now(), files: [], stage: 'upload', // upload | running | synthesizing | done
    usage: { input: 0, output: 0, cost: 0 }, estimate: null, results: null, synthError: '',
    marks: {}, docsVersion: 0, synthVersion: -1, synthRunning: false, isSample: false, nextFile: 1,
    synthCount: 0, marksNotice: '', // 第 2 次及以后的综合会清空标记并给出提示（AC-30）
    chunk: { index: 0, total: 0 } // 当前抽取到第 index/total 批
  };
  batches.set(id, b);
  return b;
}

function getBatch(id) { return batches.get(id) || null; }

function isPdfBuffer(buf) {
  return buf && buf.length >= 5 && buf.slice(0, 5).toString('latin1') === '%PDF-';
}

function hashOf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// 不计重复文献的篇数（AC-29）
function countedFiles(b) { return b.files.filter((f) => f.status !== 'duplicate'); }

// 同一任务中内容哈希相同的已有文献（AC-29）
function findDuplicate(b, hash) { return b.files.find((x) => x.hash === hash && x.status !== 'duplicate') || null; }

// 加入一个文件（buffer 为上传内容；或 srcPath 为样例文献路径，只读不复制）
async function addFile(b, { name, buffer, srcPath, size }) {
  const id = 'D' + b.nextFile++;
  const f = { id, name, size, path: srcPath || '', status: 'ready', error: '', parse: null, card: null, dropped: 0, verified: 0, chunk: 0, hash: '' };
  const buf = buffer || fs.readFileSync(srcPath);
  f.hash = hashOf(buf);
  const dup = findDuplicate(b, f.hash);
  if (dup) {
    // 内容完全相同：标为「重复，已跳过」，不保存、不解析、不计篇数、不参与分析
    f.status = 'duplicate'; f.path = ''; f.error = `与「${dup.name}」内容相同`;
    b.files.push(f);
    return f;
  }
  if (!srcPath) {
    const dir = path.join(UPLOAD_DIR, b.id);
    fs.mkdirSync(dir, { recursive: true });
    f.path = path.join(dir, id + '.pdf');
    fs.writeFileSync(f.path, buf);
  }
  f.parse = await parsePdf(buf);
  // 上传时不做 OCR（AC-05、AC-38）：没有文字层的文献标为「无法解析」；只有用户开启 OCR 后，才在「开始分析」后的任务内识别
  f.noText = !!f.parse.noText;
  if (!f.parse.ok) { f.status = 'unparseable'; f.error = f.parse.reason; }
  else f.index = indexDoc(f.parse.pages);
  b.files.push(f);
  b.estimate = estimate(b);
  return f;
}

// 本任务使用的模型配置：公网模式下为 b.llm（作者或访客配置，只在内存中，任务结束即清除，AC-33）；
// 本机模式下 b.llm 为空，沿用当前设置
function cfgOf(b) { return b.llm || llm.activeConfig(); }
function keysOf(b) { return [b.llm && b.llm.apiKey]; }

function validFiles(b) { return b.files.filter((f) => f.parse && f.parse.ok); }
// 开启 OCR 时可识别的文献：没有文字层、尚未识别（AC-38 ③）
function ocrFiles(b) { return OCR_AVAILABLE ? b.files.filter((f) => f.noText && f.status === 'unparseable' && !f.ocrDone) : []; }

// 预估费用（清单 C2）：抽取按抽取模型、综合按综合模型分别计价（AC-25）
function estimate(b) {
  const cfg = cfgOf(b);
  const extractModel = cfg.extractModel;
  const synthModel = cfg.synthModel;
  let exIn = 0; let exOut = 0;
  const vf = validFiles(b);
  const sysTokens = pricing.estimateTokens(prompts.EXTRACT_SYSTEM);
  for (const f of vf) {
    if (f.extractInputTokens == null) {
      const text = prompts.buildExtractUser({ name: f.name, pages: f.parse.pages });
      f.extractInputTokens = sysTokens + pricing.estimateTokens(text);
    }
    exIn += f.extractInputTokens;
    exOut += 2000;
  }
  let syIn = 0; let syOut = 0;
  if (vf.length) {
    // 综合输入：每篇约 12 条证据、每条约 80 token，受 MAX_SYNTH_CHARS 上限约束
    syIn = pricing.estimateTokens(prompts.SYNTH_SYSTEM) + Math.min(vf.length * 1000, prompts.MAX_SYNTH_CHARS);
    syOut = 6000;
  }
  const input = exIn + syIn;
  const output = exOut + syOut;
  const extractCost = pricing.costCNY(extractModel, exIn, exOut);
  const synthCost = pricing.costCNY(synthModel, syIn, syOut);
  const cost = Math.round((extractCost + synthCost) * 100) / 100;
  return { model: synthModel, extractModel, synthModel, input, output, cost, extractCost, synthCost };
}

function addUsage(b, usage, model) {
  b.usage.input += usage.input || 0;
  b.usage.output += usage.output || 0;
  b.usage.cost = Math.round((b.usage.cost + pricing.costCNY(model, usage.input || 0, usage.output || 0, usage.cachedInput || 0)) * 100) / 100;
}

// ---------- 逐篇抽取 ----------
function validateExtract(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return '不是 JSON 对象';
  for (const f of prompts.FIELDS) {
    if (!Array.isArray(d[f.key])) return `缺少字段 ${f.key}`;
    for (const it of d[f.key]) {
      if (!it || typeof it.quote !== 'string' || typeof it.summary !== 'string') return `字段 ${f.key} 的条目缺少 quote 或 summary`;
    }
  }
  if (d.topics != null && !Array.isArray(d.topics)) return 'topics 不是数组';
  return null;
}

async function extractOne(b, f) {
  f.status = 'parsing'; f.error = '';
  await new Promise((r) => setImmediate(r)); // 解析结果在上传时已得到，这里只是状态切换
  f.status = 'extracting';
  try {
    const doc = { name: f.name, pages: f.parse.pages, lang: f.parse.lang };
    const user = prompts.buildExtractUser(doc); // 只含关键部分；下面的原句校验仍对全文（f.index）进行
    const r = await llm.callJSON({
      kind: 'extract', system: prompts.EXTRACT_SYSTEM, user, validate: validateExtract,
      mockInput: { doc, batchId: b.id, user }
    }, (u, m) => addUsage(b, u, m), b.llm || undefined);
    // 原句校验：只保留能在原文中找到的原句，页码以实际位置为准
    const card = { topics: [], fields: {} };
    let dropped = 0; let kept = 0;
    for (const fd of prompts.FIELDS) {
      card.fields[fd.key] = [];
      for (const it of r.data[fd.key]) {
        const v = verifyQuote(f.index, it.quote);
        if (!v.ok) { dropped++; continue; }
        const isEn = !/[一-鿿]/.test(it.quote);
        card.fields[fd.key].push({
          summary: String(it.summary).trim(), quote: String(it.quote).trim(), page: v.page,
          quote_zh: isEn ? String(it.quote_zh || '').trim() : ''
        });
        kept++;
      }
    }
    card.topics = (r.data.topics || []).filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()).slice(0, 3);
    f.card = card; f.dropped = dropped; f.verified = kept;
    f.status = 'done';
  } catch (e) {
    f.status = 'failed';
    f.error = settingsStore.scrub(e && e.message ? e.message : String(e), null, keysOf(b));
  }
}

// 在任务内对单篇做 OCR（AC-38 ④）：单篇超时 5 分钟，失败或超时只影响这一篇
async function ocrOne(b, f) {
  f.status = 'ocr'; f.error = '';
  try {
    const dir = path.join(UPLOAD_DIR, b.id);
    fs.mkdirSync(dir, { recursive: true });
    const searchable = path.join(dir, f.id + '.ocr.pdf');
    let reason = 'OCR 后仍未取得足够正文';
    if (await recognize(f.path, searchable)) {
      const parsed = await parsePdf(await fs.promises.readFile(searchable));
      if (parsed.ok && parsed.numPages === f.parse.numPages) {
        f.path = searchable; f.parse = parsed; f.index = indexDoc(parsed.pages);
        return true;
      }
    }
    f.status = 'unparseable'; f.error = reason;
  } catch (err) {
    f.status = 'unparseable';
    if (err && err.timeout) { f.ocrTimeout = true; f.error = 'OCR 超过 5 分钟，已跳过'; }
    else f.error = err && err.message ? err.message : 'OCR 失败';
  } finally { f.ocrDone = true; f.needOcr = false; }
  return false;
}

async function processOne(b, f) {
  if (f.needOcr && !(await ocrOne(b, f))) return;
  await extractOne(b, f);
}

async function runPool(items, worker, n) {
  let i = 0;
  const runners = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const it = items[i++]; await worker(it); }
  });
  await Promise.all(runners);
}

// 开始前的同步检查（不含连通性测试）；返回错误信息或 null
// cfgIn：公网模式下本任务的配置（作者或访客），缺省时用 cfgOf(b)
// ocr：用户在上传页勾选了「对扫描版 PDF 启用 OCR」（AC-38），服务器不可用时忽略
function checkStart(b, cfgIn, ocr) {
  if (!validFiles(b).length && !(ocr && ocrFiles(b).length)) return MSG_NO_DOCS; // AC-31
  if (b.stage !== 'upload') return '这一批已经开始分析了';
  const cfg = cfgIn || cfgOf(b);
  if (!llm.isMock() && cfg.provider !== 'mock' && !cfg.apiKey) return '还没有填写 API key，请先到设置页填写';
  return null;
}

function startBatch(b, cfgIn, ocr) {
  const err = checkStart(b, cfgIn, ocr);
  if (err) return { error: err };
  if (cfgIn) b.llm = cfgIn;
  const toOcr = new Set(ocr ? ocrFiles(b) : []);
  toOcr.forEach((f) => { f.needOcr = true; });
  const vf = b.files.filter((f) => (f.parse && f.parse.ok) || toOcr.has(f)); // 按上传顺序分批；OCR 也在任务内执行，计入并发
  b.stage = 'running';
  b.estimate = estimate(b);
  vf.forEach((f, i) => { f.status = 'queued'; f.error = ''; f.chunk = Math.floor(i / CHUNK_SIZE) + 1; });
  const chunks = [];
  for (let i = 0; i < vf.length; i += CHUNK_SIZE) chunks.push(vf.slice(i, i + CHUNK_SIZE));
  b.chunk = { index: 0, total: chunks.length };
  (async () => {
    // 逐批抽取（每批 10 篇，批内并发），全部完成后合并证据做一次跨篇综合
    for (let k = 0; k < chunks.length; k++) {
      b.chunk.index = k + 1;
      await runPool(chunks[k], (f) => processOne(b, f), CONCURRENCY);
    }
    b.docsVersion++;
    await maybeSynthesize(b);
  })().catch((e) => { b.synthError = settingsStore.scrub(e.message, null, keysOf(b)); b.stage = 'done'; b.llm = null; });
  return { ok: true };
}

async function retryFile(b, fid, cfgIn) {
  const f = b.files.find((x) => x.id === fid);
  if (!f) return { error: '找不到这篇文献' };
  if (f.status !== 'failed') return { error: '只有失败的文献可以重试' };
  if (cfgIn) b.llm = cfgIn;
  f.status = 'queued';
  if (b.stage === 'done') b.stage = 'running';
  (async () => {
    await extractOne(b, f);
    b.docsVersion++;
    await maybeSynthesize(b);
  })().catch(() => {});
  return { ok: true };
}

// ---------- 跨篇综合 ----------
function allSettled(b) {
  if (b.files.some((f) => f.needOcr)) return false; // 还有待 OCR 或 OCR 中的文献
  return validFiles(b).every((f) => f.status === 'done' || f.status === 'failed');
}

async function maybeSynthesize(b) {
  if (!allSettled(b) || b.synthRunning) return;
  if (b.synthVersion === b.docsVersion && b.results) { b.stage = 'done'; b.llm = null; return; }
  b.synthRunning = true;
  try {
    while (b.synthVersion !== b.docsVersion) {
      const v = b.docsVersion;
      await synthesize(b);
      b.synthVersion = v;
    }
  } finally {
    b.synthRunning = false;
    b.stage = allSettled(b) ? 'done' : 'running';
    if (b.stage === 'done') b.llm = null; // 任务结束即从内存清除本任务的配置（含访客 key）
  }
}

function collectEvidence(b) {
  const evidence = [];
  const docs = [];
  for (const f of b.files) {
    if (f.status !== 'done' || !f.card) continue;
    docs.push({ id: f.id, name: f.name, topics: f.card.topics });
    for (const fd of prompts.FIELDS) {
      for (const it of f.card.fields[fd.key]) {
        const e = Object.assign({}, it, { id: 'E' + (evidence.length + 1), docId: f.id, docName: f.name, field: fd.key, fieldName: fd.name });
        it.id = e.id; // 证据表中的条目与证据编号对应
        evidence.push(e);
      }
    }
  }
  return { docs, evidence };
}

function validateSynth(d) {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return '不是 JSON 对象';
  if (!Array.isArray(d.gaps)) return '缺少 gaps 数组';
  if (!Array.isArray(d.topics)) return '缺少 topics 数组';
  if (d.themes != null && !Array.isArray(d.themes)) return 'themes 不是数组';
  return null;
}

// 服务端过滤（清单 O1、O2、Q2）：丢弃不存在的证据编号；证据不足 2 篇不同文献的缺口整条丢弃；
// 选题只保留关联到有效缺口的；有效缺口为 0 时不出选题
function filterSynth(raw, docs, evidence) {
  const evById = new Map(evidence.map((e) => [e.id, e]));
  const gaps = [];
  const gapIdMap = new Map();
  for (const g of raw.gaps || []) {
    if (!g || !GAP_KEYS.includes(g.type)) continue;
    const ids = [...new Set((Array.isArray(g.evidence_ids) ? g.evidence_ids : []).map(String))].filter((id) => evById.has(id));
    const docSet = new Set(ids.map((id) => evById.get(id).docId));
    if (docSet.size < 2) continue;
    const id = 'G' + (gaps.length + 1);
    if (g.id != null) gapIdMap.set(String(g.id), id);
    gaps.push({ id, type: g.type, title: String(g.title || '').trim(), description: String(g.description || '').trim(), evidence_ids: ids });
  }
  const topics = [];
  if (gaps.length) {
    for (const t of raw.topics || []) {
      if (!t || topics.length >= 5) continue;
      const gids = [...new Set((Array.isArray(t.gap_ids) ? t.gap_ids : []).map((x) => gapIdMap.get(String(x))).filter(Boolean))];
      const fieldsOk = ['title', 'research_question', 'method', 'data', 'novelty'].every((k) => typeof t[k] === 'string' && t[k].trim());
      if (!gids.length || !fieldsOk) continue;
      topics.push({ id: 'T' + (topics.length + 1), title: t.title.trim(), research_question: t.research_question.trim(), method: t.method.trim(), data: t.data.trim(), novelty: t.novelty.trim(), gap_ids: gids });
    }
  }
  const docIds = new Set(docs.map((d) => d.id));
  const themes = [];
  for (const th of raw.themes || []) {
    if (!th || typeof th.name !== 'string' || !th.name.trim()) continue;
    const ids = [...new Set((Array.isArray(th.doc_ids) ? th.doc_ids : []).map(String))].filter((id) => docIds.has(id));
    if (ids.length) themes.push({ name: th.name.trim(), doc_ids: ids });
  }
  return { gaps, topics, themes };
}

async function synthesize(b) {
  b.stage = 'synthesizing';
  b.synthError = '';
  const { docs, evidence } = collectEvidence(b);
  const base = { evidence, docCount: docs.length, gaps: [], topics: [], themes: [], notice: '' };
  // 重新综合时清空原有标记，并提示用户（AC-30）
  b.synthCount++;
  const hadMarks = Object.keys(b.marks).length;
  b.marks = {};
  b.marksNotice = b.synthCount > 1
    ? `已重新综合，原有的「采纳 / 存疑」标记已全部清空${hadMarks ? `（共 ${hadMarks} 条）` : ''}，请重新标记。`
    : '';
  if (docs.length === 0) {
    b.results = Object.assign(base, { notice: 'no_docs' });
    return;
  }
  if (docs.length < 2 || new Set(evidence.map((e) => e.docId)).size < 2) {
    // 单篇无法证实跨篇缺口：不调用模型生成缺口和选题，只给主题
    const themeMap = new Map();
    docs.forEach((d) => d.topics.forEach((t) => { if (!themeMap.has(t)) themeMap.set(t, []); themeMap.get(t).push(d.id); }));
    b.results = Object.assign(base, { notice: 'single_doc', themes: [...themeMap.entries()].map(([name, doc_ids]) => ({ name, doc_ids })) });
    return;
  }
  try {
    const input = prompts.prepareSynthesis(docs, evidence);
    const user = input.user;
    const r = await llm.callJSON({
      kind: 'synth', system: prompts.SYNTH_SYSTEM, user, validate: validateSynth,
      mockInput: input
    }, (u, m) => addUsage(b, u, m), b.llm || undefined);
    const out = filterSynth(r.data, input.docs, input.evidence);
    b.results = Object.assign(base, out, { notice: out.gaps.length ? '' : 'no_gaps' });
  } catch (e) {
    b.synthError = settingsStore.scrub(e && e.message ? e.message : String(e), null, keysOf(b));
    b.results = Object.assign(base, { notice: 'synth_failed' });
  }
}

async function retrySynth(b, cfgIn) {
  if (!allSettled(b) || b.synthRunning) return { error: '文献还没有全部处理完' };
  if (cfgIn) b.llm = cfgIn;
  b.docsVersion++;
  maybeSynthesize(b).catch(() => {});
  return { ok: true };
}

function setMark(b, id, mark) {
  if (!b.results) return { error: '还没有结果' };
  const exists = b.results.gaps.some((g) => g.id === id) || b.results.topics.some((t) => t.id === id);
  if (!exists) return { error: '找不到这一条' };
  if (mark === 'adopt' || mark === 'doubt') b.marks[id] = mark; else delete b.marks[id];
  b.marksNotice = '';
  return { ok: true };
}

// 校验通过率（AC-27）：已完成抽取的文献中，模型给出的原句数与通过原句校验的条数
function verifyStats(b) {
  let passed = 0; let dropped = 0;
  for (const f of b.files) {
    if (f.status !== 'done') continue;
    passed += f.verified || 0; dropped += f.dropped || 0;
  }
  const given = passed + dropped;
  return { given, passed, rate: given ? Math.round((passed / given) * 1000) / 10 : 0 };
}

// 服务启动时删除 data/uploads 中超过 7 天的文件，并移除因此变空的批次目录（AC-32）
// maxAge 缺省为 7 天；公网模式下传入 24 小时（AC-36）
function cleanupUploads(now, maxAge) {
  const t = now || Date.now();
  const UPLOAD_MAX_AGE_MS = maxAge || UPLOAD_MAX_AGE;
  let removed = 0;
  let entries = [];
  try { entries = fs.readdirSync(UPLOAD_DIR, { withFileTypes: true }); } catch (_) { return 0; }
  for (const ent of entries) {
    const p = path.join(UPLOAD_DIR, ent.name);
    try {
      if (ent.isDirectory()) {
        for (const name of fs.readdirSync(p)) {
          const fp = path.join(p, name);
          const st = fs.statSync(fp);
          if (st.isFile() && t - st.mtimeMs > UPLOAD_MAX_AGE_MS) { fs.unlinkSync(fp); removed++; }
        }
        if (!fs.readdirSync(p).length) fs.rmdirSync(p);
      } else if (ent.isFile() && t - fs.statSync(p).mtimeMs > UPLOAD_MAX_AGE_MS) { fs.unlinkSync(p); removed++; }
    } catch (_) { /* 单个文件清理失败不影响启动 */ }
  }
  return removed;
}

// 公网模式：批次创建超过 maxAge 且未在运行时从内存移除，之后访问返回 404（AC-36）
function expireBatches(maxAge, now) {
  const t = now || Date.now();
  let n = 0;
  for (const [id, b] of batches) {
    if (t - b.createdAt > maxAge && !isActive(b)) { batches.delete(id); n++; }
  }
  return n;
}

// 正在运行的分析任务（抽取或综合中）
function isActive(b) { return b.stage === 'running' || b.stage === 'synthesizing' || b.synthRunning; }
function activeCount() { let n = 0; for (const b of batches.values()) if (isActive(b)) n++; return n; }

function progress(b) {
  const vf = validFiles(b);
  if (b.stage === 'upload' || !vf.length) return 0;
  const settled = vf.filter((f) => f.status === 'done' || f.status === 'failed').length;
  let p = (settled / vf.length) * 80;
  if (b.stage === 'done') p = 100;
  return Math.round(p);
}

// 返回给前端的批次视图（不含文件路径、全文等）
function view(b) {
  return {
    id: b.id, stage: b.stage, isSample: b.isSample, progress: progress(b),
    chunk: b.chunk, maxFiles: settingsStore.isPublic() ? PUBLIC_MAX_FILES : null, chunkSize: CHUNK_SIZE,
    estimate: b.estimate, usage: b.usage, synthError: b.synthError,
    counted: countedFiles(b).length, validCount: validFiles(b).length, verify: verifyStats(b),
    marksNotice: b.marksNotice, synthCount: b.synthCount,
    files: b.files.map((f) => ({
      id: f.id, name: f.name, size: f.size, parseable: !!(f.parse && f.parse.ok),
      numPages: f.parse ? f.parse.numPages : 0, lang: f.parse ? f.parse.lang : '',
      status: f.status, statusText: f.status === 'unparseable' && f.ocrTimeout ? STATUS_OCR_TIMEOUT : STATUS_TEXT[f.status], error: f.error,
      ocrCandidate: OCR_AVAILABLE && !!(f.noText && f.status === 'unparseable' && !f.ocrDone),
      verified: f.verified, dropped: f.dropped, card: f.card, chunk: f.chunk
    })),
    results: b.results, marks: b.marks
  };
}

module.exports = {
  MAX_SIZE, CHUNK_SIZE, MSG_NO_DOCS, newBatch, getBatch, addFile, isPdfBuffer, startBatch, checkStart,
  retryFile, retrySynth, setMark, view, filterSynth, STATUS_TEXT, hashOf, findDuplicate, countedFiles, verifyStats, cleanupUploads,
  expireBatches, isActive, activeCount, PUBLIC_MAX_FILES, MSG_TOO_MANY, OCR_AVAILABLE
};

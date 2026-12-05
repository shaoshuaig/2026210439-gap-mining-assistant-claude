// AI 缺口挖掘助手 MVP 服务端。只绑定 127.0.0.1，默认端口 3000，可用环境变量 PORT 覆盖
// PUBLIC_MODE=1 开启公网模式（AC-33~37）：服务器设置只读、作者 key 只来自环境变量、访客可在浏览器自填配置（随请求发送，只在内存中使用）、
// 每日费用上限、并发上限、24 小时清理、样例不可用
const path = require('path');
const fs = require('fs');
const express = require('express');
const multer = require('multer');
const settingsStore = require('./src/settings');
const llm = require('./src/llm');
const pipeline = require('./src/pipeline');
const { PDFJS_DIR } = require('./src/pdf');
const exporter = require('./src/export');
const zip = require('./src/zip');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '127.0.0.1';
const SAMPLE_DIR = path.resolve(__dirname, '..', 'ziliao', '样例PDF');
const PUBLIC = settingsStore.isPublic();
const DAILY_BUDGET_CNY = Number(process.env.DAILY_BUDGET_CNY) > 0 ? Number(process.env.DAILY_BUDGET_CNY) : 50;
const MAX_CONCURRENT_JOBS = Number(process.env.MAX_CONCURRENT_JOBS) >= 1 ? Math.floor(Number(process.env.MAX_CONCURRENT_JOBS)) : 2;
const PUBLIC_UPLOAD_MAX_AGE_MS = 24 * 3600 * 1000;
const MSG_PUBLIC_READONLY = '公网模式下不能修改服务器设置；如需使用自己的 key，请在设置页填写（只保存在你的浏览器中）';
const MSG_BUSY = '当前排队人数较多，请稍后再试';
const MSG_BUDGET = '今日额度已用完';
const BUDGET_FILE = path.join(settingsStore.DATA_DIR, 'budget.json');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
// 请求体不是合法 JSON 时直接返回 400，不回显、不打印错误（错误信息可能含请求体片段，即访客 key，AC-33）
app.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err.type === 'entity.too.large' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: '请求格式不正确' });
  }
  next(err);
});
app.use(express.static(path.join(__dirname, 'public'), { dotfiles: 'ignore' }));
// 浏览器端 pdf.js 从 node_modules 提供，不走 CDN
app.use('/pdfjs/build', express.static(path.join(PDFJS_DIR, 'build')));
app.use('/pdfjs/web', express.static(path.join(PDFJS_DIR, 'web')));
app.use('/pdfjs/cmaps', express.static(path.join(PDFJS_DIR, 'cmaps')));
app.use('/pdfjs/standard_fonts', express.static(path.join(PDFJS_DIR, 'standard_fonts')));
app.use('/pdfjs/wasm', express.static(path.join(PDFJS_DIR, 'wasm')));

// ---------- 设置 ----------
app.get('/api/settings', (req, res) => {
  const v = settingsStore.publicView(settingsStore.load());
  v.publicMode = PUBLIC;
  v.sampleAvailable = !PUBLIC; // 公网模式下样例不可用，按钮隐藏（AC-37）
  v.ocrAvailable = pipeline.OCR_AVAILABLE; // OCR 只在 OCR_ENABLED=1 且 macOS 时可用（AC-38）
  res.json(v);
});

// 公网模式下服务器级设置不可修改（AC-33 ⑤）
app.post('/api/settings', (req, res, next) => {
  if (PUBLIC) return res.status(403).json({ error: MSG_PUBLIC_READONLY });
  next();
});

// 公网模式：从请求体 llm 字段取访客配置（来自访客浏览器 localStorage），合成本次使用的配置（AC-33）
// 返回 { cfg } 或 { error }；本机模式返回 { cfg: undefined }，沿用 data/settings.json
// 访客填写了 API 地址时，先校验 https 并做 DNS 解析，命中本机或内网地址则拒绝（防 SSRF）
async function llmFor(req) {
  if (!PUBLIC) return { cfg: undefined };
  const g = settingsStore.resolveGuest(req.body && req.body.llm);
  if (g.error) return g;
  const ue = await settingsStore.checkGuestURL(g.cfg);
  return ue ? { error: ue } : g;
}
const MSG_DEFAULT_DOWN = '作者提供的默认模型服务暂时不可用，请稍后再试，或在设置页填写你自己的 key';

// 公网模式的连通性测试：访客配置照常测试并返回（已 scrub）的结果；默认配置只返回可用或不可用，不暴露作者配置的细节
app.post('/api/settings/test', async (req, res, next) => {
  if (!PUBLIC) return next();
  const g = await llmFor(req);
  if (g.error) return res.status(400).json({ error: g.error });
  const cfg = g.cfg;
  if (!cfg.guest) {
    if (llm.isMock()) return res.json({ ok: true, message: '作者提供的默认模型服务可用' });
    const t = await llm.testConnection(cfg);
    return res.json(t.ok ? { ok: true, message: '作者提供的默认模型服务可用' } : { ok: false, message: MSG_DEFAULT_DOWN });
  }
  if (llm.isMock()) return res.json({ ok: true, message: '已连通（模拟模型模式，未发送真实请求）' });
  const t = await llm.testConnection(cfg);
  res.json({ ok: t.ok, message: settingsStore.scrub(t.message, null, [cfg.apiKey]) });
});

app.post('/api/settings', (req, res) => {
  const next = settingsStore.merge(settingsStore.load(), req.body || {});
  settingsStore.save(next);
  res.json(settingsStore.publicView(next));
});

app.post('/api/settings/test', async (req, res) => {
  // 用表单当前值测试（key 留空或为掩码时用已保存的 key），不保存
  const merged = settingsStore.merge(settingsStore.load(), req.body || {});
  const provider = merged.provider;
  const r = await llm.testConnection(Object.assign({ provider }, merged[provider]));
  res.json(r);
});

// ---------- 上传 ----------
// 上传层按 zip 上限（300MB）放行，单个 PDF 的 30MB 限制在 addUploaded 中逐个检查
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: zip.MAX_ZIP_SIZE, files: 60 }
});

// 公网模式：请求体必须声明长度且不超过 zip 上限（另加 1MB 表单开销），否则直接拒绝，防止磁盘或内存被打满
const MAX_UPLOAD_BODY = zip.MAX_ZIP_SIZE + 1024 * 1024;
function uploadHandler(req, res, next) {
  if (PUBLIC) {
    const len = Number(req.headers['content-length']);
    if (!Number.isFinite(len) || len <= 0) return res.status(411).json({ error: '上传请求缺少长度信息，已拒绝' });
    if (len > MAX_UPLOAD_BODY) return res.status(413).json({ error: '上传内容过大：单次请求不能超过 300MB，已拒绝' });
  }
  upload.array('files')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: `${pipeline.MSG_TOO_MANY}：本次请求超过 60 个文件，已全部拒绝` });
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '文件过大：单个 PDF 不能超过 30MB，zip 不能超过 300MB，已拒绝' });
    return res.status(400).json({ error: '上传失败：' + err.message });
  });
}

// multer 按 latin1 解码文件名，这里转回 UTF-8
function fixName(n) {
  try { const s = Buffer.from(n, 'latin1').toString('utf8'); return s.includes('�') ? n : s; } catch (_) { return n; }
}

const importingBatches = new Set();
async function addUploaded(b, files) {
  if (importingBatches.has(b.id)) return { error: '正在导入其他文件，请稍后重试' };
  importingBatches.add(b.id);
  try { return await importFiles(b, files); }
  finally { importingBatches.delete(b.id); }
}

async function importFiles(b, files) {
  const rejected = [];
  const valid = [];
  for (const f of files || []) {
    const name = f.decodedName || fixName(f.originalname);
    if (/\.zip$/i.test(name)) {
      // zip：解出其中全部 PDF（AC-23）；zip 整体损坏或超限时整包拒绝，不影响服务
      if (!zip.isZipBuffer(f.buffer)) { rejected.push({ name, error: 'zip 文件已损坏或不是 zip 格式，无法解压' }); continue; }
      let r;
      try { r = zip.extractPdfs(f.buffer, { maxPdfSize: pipeline.MAX_SIZE, isPdf: pipeline.isPdfBuffer }); }
      catch (e) { rejected.push({ name, error: e instanceof zip.ZipError ? e.message : 'zip 文件已损坏，无法解压' }); continue; }
      r.rejected.forEach((x) => rejected.push({ name: `${name} / ${x.name}`, error: x.error }));
      if (!r.pdfs.length) rejected.push({ name, error: 'zip 中没有可用的 PDF 文件' });
      r.pdfs.forEach((p) => valid.push({ name: p.name, buffer: p.buffer, size: p.size }));
      continue;
    }
    if (!/\.pdf$/i.test(name) || !pipeline.isPdfBuffer(f.buffer)) { rejected.push({ name, error: '不是 PDF 文件，已拒绝' }); continue; }
    if (f.size > pipeline.MAX_SIZE) { rejected.push({ name, error: '超过 30MB，已拒绝' }); continue; }
    valid.push({ name, buffer: f.buffer, size: f.size });
  }
  // 单任务最多 60 篇（AC-24，本机与公网模式都生效；AC-35）
  if (pipeline.countedFiles(b).length + valid.length > pipeline.PUBLIC_MAX_FILES) {
    return { error: `${pipeline.MSG_TOO_MANY}：这一批已有 ${pipeline.countedFiles(b).length} 篇，本次又提交 ${valid.length} 篇，已全部拒绝`, rejected };
  }
  for (const v of valid) await pipeline.addFile(b, v);
  return { rejected };
}

app.use('/api/uploads', require('./src/chunk-upload')({
  maxZip: zip.MAX_ZIP_SIZE,
  maxPdf: pipeline.MAX_SIZE,
  async importFile(id, name, buffer) {
    const b = id ? pipeline.getBatch(id) : pipeline.newBatch();
    if (!b || b.stage !== 'upload') return { error: '任务不存在或已开始分析，请重新选择文件' };
    const r = await addUploaded(b, [{ decodedName: name, buffer, size: buffer.length }]);
    return { ...r, batch: pipeline.view(b) };
  }
}));

// 新建一批（可同时上传文件）
app.post('/api/batches', uploadHandler, async (req, res) => {
  const b = pipeline.newBatch();
  const r = await addUploaded(b, req.files);
  if (r.error) return res.status(400).json({ error: r.error, rejected: r.rejected, batch: pipeline.view(b) });
  res.json({ batch: pipeline.view(b), rejected: r.rejected });
});

// 向已有批次追加文件
app.post('/api/batches/:id/files', uploadHandler, async (req, res) => {
  const b = pipeline.getBatch(req.params.id);
  if (!b) return res.status(404).json({ error: '找不到这一批' });
  if (b.stage !== 'upload') return res.status(400).json({ error: '这一批已经开始分析，不能再添加文件' });
  const r = await addUploaded(b, req.files);
  if (r.error) return res.status(400).json({ error: r.error, rejected: r.rejected, batch: pipeline.view(b) });
  res.json({ batch: pipeline.view(b), rejected: r.rejected });
});

// 用样例文献试一下：直接读取 ../ziliao/样例PDF（只读，不复制）
app.post('/api/batches/sample', async (req, res) => {
  if (PUBLIC) return res.status(404).json({ error: '公网模式下不提供样例文献' }); // AC-37
  let names = [];
  try { names = fs.readdirSync(SAMPLE_DIR).filter((n) => /\.pdf$/i.test(n)).sort(); } catch (_) {}
  if (!names.length) return res.status(404).json({ error: '没有找到样例文献（应位于 ziliao/样例PDF/）' });
  const b = pipeline.newBatch();
  b.isSample = true;
  for (const n of names) {
    const p = path.join(SAMPLE_DIR, n);
    await pipeline.addFile(b, { name: n, srcPath: p, size: fs.statSync(p).size });
  }
  res.json({ batch: pipeline.view(b), rejected: [] });
});

function withBatch(req, res) {
  const b = pipeline.getBatch(req.params.id);
  if (!b) { res.status(404).json({ error: '找不到这一批' }); return null; }
  return b;
}

// ---------- 每日费用上限与并发上限（公网模式，AC-34、AC-35） ----------
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function loadBudget() {
  let b = null;
  try { b = JSON.parse(fs.readFileSync(BUDGET_FILE, 'utf8')); } catch (_) { b = null; }
  const used = b && Number(b.usedCNY);
  if (!b || b.date !== today() || !Number.isFinite(used) || used < 0) return { date: today(), usedCNY: 0 }; // 服务器时间每天 0 点清零
  return { date: b.date, usedCNY: used };
}
function saveBudget(b) {
  fs.mkdirSync(settingsStore.DATA_DIR, { recursive: true });
  const tmp = BUDGET_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(b, null, 2), 'utf8');
  fs.renameSync(tmp, BUDGET_FILE);
}
// 检查并预扣：已用达到上限，或「已用 + 本次预估」超过上限时拒绝；返回错误信息或 null
function reserveBudget(cost) {
  const b = loadBudget();
  const c = Math.max(0, Number(cost) || 0);
  if (b.usedCNY >= DAILY_BUDGET_CNY) return `${MSG_BUDGET}（每日上限 ¥${DAILY_BUDGET_CNY}），请明天再试`;
  if (b.usedCNY + c > DAILY_BUDGET_CNY) {
    return `${MSG_BUDGET}：今日剩余约 ¥${(DAILY_BUDGET_CNY - b.usedCNY).toFixed(2)}，本次预估 ¥${c.toFixed(2)}，请减少篇数或明天再试`;
  }
  b.usedCNY = Math.round((b.usedCNY + c) * 100) / 100;
  saveBudget(b);
  return null;
}
function refundBudget(cost) {
  const b = loadBudget();
  b.usedCNY = Math.max(0, Math.round((b.usedCNY - (Number(cost) || 0)) * 100) / 100);
  saveBudget(b);
}
let pendingStarts = 0; // 正在做连通性测试、尚未真正开始的任务，也占并发名额
function busy() { return pipeline.activeCount() + pendingStarts >= MAX_CONCURRENT_JOBS; }
// 重试类操作（重试单篇、重试综合）在公网模式下同样受并发和额度限制；返回错误信息或 null
// 使用访客 key 时只受并发限制，不计入也不受每日费用上限限制（AC-33 ④）
function guardRetry(b, cost, guest) {
  if (!PUBLIC) return null;
  if (!pipeline.isActive(b) && busy()) return MSG_BUSY;
  if (guest) return null;
  return reserveBudget(cost);
}
// 重试类操作使用的配置：任务仍在运行时沿用本任务已有配置，避免中途换 key；否则用本次请求的配置
function retryCfg(b, cfg) { return pipeline.isActive(b) && b.llm ? b.llm : cfg; }

app.get('/api/batches/:id', (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/start', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  if (importingBatches.has(b.id)) return res.status(409).json({ error: '文件正在导入，请稍候' });
  // 先做同步检查（含「没有可分析的文献」），再测连通性，不通则不开始（AC-31）
  const g = await llmFor(req);
  if (g.error) return res.status(400).json({ error: g.error });
  const cfg = g.cfg; // 本机模式为 undefined
  const ocr = !!(req.body && req.body.ocr === true) && pipeline.OCR_AVAILABLE; // 用户勾选了 OCR（AC-38）
  const err = pipeline.checkStart(b, cfg, ocr);
  if (err) return res.status(400).json({ error: err });
  let reserved = 0;
  if (PUBLIC) {
    if (busy()) return res.status(429).json({ error: MSG_BUSY });
    if (!cfg.guest) { // 访客 key 的任务不计入每日费用上限（AC-33 ④）
      const cost = b.estimate ? b.estimate.cost : 0;
      const be = reserveBudget(cost);
      if (be) return res.status(429).json({ error: be });
      reserved = cost;
    }
  }
  pendingStarts++;
  let r;
  try {
    const tcfg = cfg || llm.activeConfig();
    if (!llm.isMock() && tcfg.provider !== 'mock') {
      const t = await llm.testConnection(tcfg);
      if (!t.ok) {
        if (reserved) refundBudget(reserved);
        const detail = PUBLIC && !cfg.guest ? MSG_DEFAULT_DOWN : t.message; // 默认配置不暴露细节
        return res.status(400).json({ error: `连通性测试未通过，未开始分析：${detail}`, connectivity: false });
      }
    }
    r = pipeline.startBatch(b, cfg, ocr);
  } finally { pendingStarts--; }
  if (r.error) { if (reserved) refundBudget(reserved); return res.status(400).json({ error: r.error }); }
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/files/:fid/retry', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  const g = await llmFor(req);
  if (g.error) return res.status(400).json({ error: g.error });
  const cfg = PUBLIC ? retryCfg(b, g.cfg) : undefined;
  const rf = b.files.find((x) => x.id === req.params.fid);
  let cost = 0;
  if (PUBLIC && rf && rf.status === 'failed') {
    // 按界面估算：抽取费用按有效篇数平均到单篇，另加一次重新综合
    const est = b.estimate || {};
    const n = b.files.filter((x) => x.parse && x.parse.ok).length || 1;
    cost = cfg.guest ? 0 : Math.round(((est.extractCost || 0) / n + (est.synthCost || 0)) * 100) / 100;
    const ge = guardRetry(b, cost, cfg.guest);
    if (ge) return res.status(429).json({ error: ge });
  }
  const r = await pipeline.retryFile(b, req.params.fid, cfg);
  if (r.error && cost) refundBudget(cost); // retryFile 是 async，须 await 后再看 r.error（缺陷 D1）
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/synthesize', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  const g = await llmFor(req);
  if (g.error) return res.status(400).json({ error: g.error });
  const cfg = PUBLIC ? retryCfg(b, g.cfg) : undefined;
  let cost = 0;
  if (PUBLIC && b.stage === 'done' && !b.synthRunning) {
    cost = cfg.guest ? 0 : (b.estimate && b.estimate.synthCost) || 0;
    const ge = guardRetry(b, cost, cfg.guest);
    if (ge) return res.status(429).json({ error: ge });
  }
  pipeline.retrySynth(b, cfg).then((r) => {
    if (r.error) { if (cost) refundBudget(cost); return res.status(400).json({ error: r.error }); }
    res.json(pipeline.view(b));
  });
});

app.post('/api/batches/:id/marks', (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  const { id, mark } = req.body || {};
  const r = pipeline.setMark(b, String(id || ''), mark);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ marks: b.marks });
});

// PDF 原文（供侧栏阅读器使用）
app.get('/api/batches/:id/files/:fid/pdf', (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  const f = b.files.find((x) => x.id === req.params.fid);
  if (!f || !f.path) return res.status(404).json({ error: '找不到这篇文献' }); // 重复文献不保存原文
  res.type('application/pdf');
  const rs = fs.createReadStream(f.path);
  rs.on('error', () => { if (!res.headersSent) res.status(404).json({ error: '找不到这篇文献' }); else res.destroy(); });
  rs.pipe(res);
});

app.get('/api/batches/:id/export', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  if (!b.results) return res.status(400).json({ error: '还没有结果，无法导出' });
  const fmt = req.query.format === 'docx' ? 'docx' : 'md';
  const base = '文献缺口与选题报告';
  if (fmt === 'md') {
    res.set('Content-Type', 'text/markdown; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="report.md"; filename*=UTF-8''${encodeURIComponent(base + '.md')}`);
    return res.send(exporter.toMarkdown(b));
  }
  const buf = await exporter.toDocx(b);
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.set('Content-Disposition', `attachment; filename="report.docx"; filename*=UTF-8''${encodeURIComponent(base + '.docx')}`);
  res.send(buf);
});

app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

// 启动时删除 data/uploads 中超过 7 天的文件（AC-32）；公网模式下为 24 小时，并每小时清理一次（AC-36）
if (PUBLIC) {
  const sweep = () => {
    pipeline.expireBatches(PUBLIC_UPLOAD_MAX_AGE_MS);
    const n = pipeline.cleanupUploads(Date.now(), PUBLIC_UPLOAD_MAX_AGE_MS);
    if (n) console.log(`已删除 data/uploads 中超过 24 小时的文件 ${n} 个`);
  };
  sweep();
  setInterval(sweep, 3600 * 1000).unref();
} else {
  const cleaned = pipeline.cleanupUploads();
  if (cleaned) console.log(`已删除 data/uploads 中超过 7 天的文件 ${cleaned} 个`);
}

app.listen(PORT, HOST, () => {
  let mode = llm.isMock() ? '（模拟模型模式 LLM_PROVIDER=mock）' : '';
  if (PUBLIC) mode += `（公网模式：每日费用上限 ¥${DAILY_BUDGET_CNY}，最多同时 ${MAX_CONCURRENT_JOBS} 个任务）`;
  console.log(`AI 缺口挖掘助手已启动：http://localhost:${PORT} ${mode}`);
});

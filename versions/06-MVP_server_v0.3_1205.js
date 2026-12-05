// AI 缺口挖掘助手 MVP 服务端。只绑定 127.0.0.1，默认端口 3000，可用环境变量 PORT 覆盖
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

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));
// 浏览器端 pdf.js 从 node_modules 提供，不走 CDN
app.use('/pdfjs/build', express.static(path.join(PDFJS_DIR, 'build')));
app.use('/pdfjs/web', express.static(path.join(PDFJS_DIR, 'web')));
app.use('/pdfjs/cmaps', express.static(path.join(PDFJS_DIR, 'cmaps')));
app.use('/pdfjs/standard_fonts', express.static(path.join(PDFJS_DIR, 'standard_fonts')));
app.use('/pdfjs/wasm', express.static(path.join(PDFJS_DIR, 'wasm')));

// ---------- 设置 ----------
app.get('/api/settings', (req, res) => {
  res.json(settingsStore.publicView(settingsStore.load()));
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

function uploadHandler(req, res, next) {
  upload.array('files')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: "单次上传请求最多 60 个文件，可提交整包 ZIP" });
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: '文件过大：单个 PDF 不能超过 30MB，zip 不能超过 300MB，已拒绝' });
    return res.status(400).json({ error: '上传失败：' + err.message });
  });
}

// multer 按 latin1 解码文件名，这里转回 UTF-8
function fixName(n) {
  try { const s = Buffer.from(n, 'latin1').toString('utf8'); return s.includes('�') ? n : s; } catch (_) { return n; }
}

async function addUploaded(b, files) {
  const rejected = [];
  const valid = [];
  for (const f of files || []) {
    const name = fixName(f.originalname);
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
  for (const v of valid) await pipeline.addFile(b, v);
  return { rejected };
}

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

app.get('/api/batches/:id', (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/start', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  // 先做同步检查（含「没有可分析的文献」），再测连通性，不通则不开始（AC-31）
  const err = pipeline.checkStart(b);
  if (err) return res.status(400).json({ error: err });
  const cfg = llm.activeConfig();
  if (cfg.provider !== 'mock') {
    const t = await llm.testConnection(cfg);
    if (!t.ok) return res.status(400).json({ error: `连通性测试未通过，未开始分析：${t.message}`, connectivity: false });
  }
  const r = pipeline.startBatch(b);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/files/:fid/retry', async (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  const r = await pipeline.retryFile(b, req.params.fid); // retryFile 是 async，须 await 后再看 r.error（缺陷 D1）
  if (r.error) return res.status(400).json({ error: r.error });
  res.json(pipeline.view(b));
});

app.post('/api/batches/:id/synthesize', (req, res) => {
  const b = withBatch(req, res); if (!b) return;
  pipeline.retrySynth(b).then((r) => {
    if (r.error) return res.status(400).json({ error: r.error });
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
  fs.createReadStream(f.path).pipe(res);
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

// 启动时删除 data/uploads 中超过 7 天的文件（AC-32）
const cleaned = pipeline.cleanupUploads();
if (cleaned) console.log(`已删除 data/uploads 中超过 7 天的文件 ${cleaned} 个`);

app.listen(PORT, HOST, () => {
  const mode = llm.isMock() ? '（模拟模型模式 LLM_PROVIDER=mock）' : '';
  console.log(`AI 缺口挖掘助手已启动：http://localhost:${PORT} ${mode}`);
});

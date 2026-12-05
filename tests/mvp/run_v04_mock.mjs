// v0.4 本机模式（不设 PUBLIC_MODE）mock 测试：AC-27/29/30/31/32 接口级，AC-24 本机 60 篇上限，回归 AC-09/10/11/16
// 用法：TEST_MVP_DIR=<冻结副本> TEST_PORT=3923 node tests/mvp/run_v04_mock.mjs
import fs from 'node:fs';
import path from 'node:path';
import * as L from './lib.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04';
const FX = path.join(T, 'fx');
const DATA = path.join(T, 'data-local-mock-' + Date.now());
const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const FAKE = '本研究通过对全国三千家建筑企业的问卷调查证明';
const S = (p) => path.join(L.SAMPLE_DIR, fs.readdirSync(L.SAMPLE_DIR).find((n) => n.startsWith(p)));
const SAMPLES = fs.readdirSync(L.SAMPLE_DIR).filter((n) => n.endsWith('.pdf')).sort().map((n) => path.join(L.SAMPLE_DIR, n));
function formNamed(list) { const fd = new FormData(); for (const [p, n] of list) fd.append('files', new Blob([fs.readFileSync(p)]), n || path.basename(p)); return fd; }

// ---- AC-32 预置：data/uploads 中 8 天前、6 天前的文件 ----
const UP = path.join(DATA, 'uploads');
fs.mkdirSync(path.join(UP, 'oldbatch'), { recursive: true });
fs.mkdirSync(path.join(UP, 'newbatch'), { recursive: true });
const day = 24 * 3600 * 1000;
const seed = [[path.join(UP, 'oldbatch', 'D1.pdf'), 8], [path.join(UP, 'newbatch', 'D1.pdf'), 6], [path.join(UP, 'loose_old.pdf'), 8], [path.join(UP, 'newbatch', 'D2.pdf'), 7.5]];
for (const [p, d] of seed) { fs.writeFileSync(p, '%PDF-1.4 test'); const t = new Date(Date.now() - d * day); fs.utimesSync(p, t, t); }

const srv = await L.startServer({ LLM_PROVIDER: 'mock', MOCK_FAIL_DOC: '', DATA_DIR: DATA, PUBLIC_MODE: '' });
try {
  // ================= AC-32 =================
  {
    const exist = seed.map(([p, d]) => `${path.relative(UP, p)}(${d}天)=${fs.existsSync(p) ? '保留' : '已删'}`);
    const ok = !fs.existsSync(seed[0][0]) && fs.existsSync(seed[1][0]) && !fs.existsSync(seed[2][0]) && !fs.existsSync(seed[3][0]) && !fs.existsSync(path.join(UP, 'oldbatch'));
    log('AC-32', ok, `启动前在 DATA_DIR/uploads 放 4 个文件 → 启动后：${exist.join('；')}；空目录 oldbatch 已移除=${!fs.existsSync(path.join(UP, 'oldbatch'))}；启动日志：${srv.log().trim().split('\n').join(' / ')}`);
    const html = (await L.api('GET', '/')).data.toString('utf8');
    log('AC-32', html.includes('同学使用时，须使用自己的 API key，并自行确认是否接受所用的中转站'), '设置页 HTML 含说明「同学使用时，须使用自己的 API key，并自行确认是否接受所用的中转站（代理地址）。」（本机模式可见，页面显示另见浏览器用例）');
  }

  // ================= AC-29 =================
  let dupBatch;
  {
    const r = await L.api('POST', '/api/batches', formNamed([[S('N28'), 'A_原件.pdf'], [S('N28'), 'B_同内容改名.pdf'], [S('N10'), 'C_N10.pdf']]));
    const b = r.data.batch;
    const st = b.files.map((f) => `${f.name}:${f.statusText}${f.error ? '(' + f.error + ')' : ''}`);
    const r2 = await L.api('POST', `/api/batches/${b.id}/files`, formNamed([[S('N28'), 'D_再次追加同内容.pdf'], [S('N10'), 'E_N10再传.pdf']]));
    const b2 = r2.data.batch;
    const dups = b2.files.filter((f) => f.status === 'duplicate');
    const pdfDup = await fetch(`${L.BASE}/api/batches/${b.id}/files/${dups[0].id}/pdf`);
    log('AC-29', b.files[1].status === 'duplicate' && b.files[1].statusText === '重复，已跳过' && b.counted === 2 && b2.counted === 2 && dups.length === 3 && b2.validCount === 2 && pdfDup.status === 404,
      `同一请求上传 N28 两份（改名）+N10 → ${st.join('；')}；counted=${b.counted}；再追加 N28、N10 各一份 → 重复 ${dups.length} 份，counted=${b2.counted}，validCount=${b2.validCount}；重复文献 PDF 接口 → ${pdfDup.status}`);
    const est1 = b.estimate.cost; const est2 = b2.estimate.cost;
    await L.api('POST', `/api/batches/${b.id}/start`);
    dupBatch = await L.waitDone(b.id, null, 120000, 50);
    const dupIds = new Set(dups.map((f) => f.id));
    const evDocs = new Set(dupBatch.results.evidence.map((e) => e.docId));
    const themeDocs = new Set(dupBatch.results.themes.flatMap((t) => t.doc_ids));
    const dupStatusAfter = dupBatch.files.filter((f) => dupIds.has(f.id)).map((f) => f.status);
    log('AC-29', dupBatch.results.docCount === 2 && ![...evDocs].some((d) => dupIds.has(d)) && ![...themeDocs].some((d) => dupIds.has(d)) && dupStatusAfter.every((s) => s === 'duplicate') && est1 === est2,
      `分析后：docCount=${dupBatch.results.docCount}；证据来自 ${[...evDocs].join('/')}（重复项 ${[...dupIds].join('/')} 不在其中）；主题文献 ${[...themeDocs].join('/')}；重复项状态保持 ${dupStatusAfter.join('/')}；预估费用追加重复前后 ¥${est1} / ¥${est2}（不变）`);
    const other = await L.api('POST', '/api/batches', formNamed([[S('N28'), '另一任务_N28.pdf']]));
    log('AC-29', other.data.batch.files[0].status === 'ready' && other.data.batch.files[0].parseable, `另一个任务上传同内容 N28 → 状态「${other.data.batch.files[0].statusText}」（判重只在同一任务内）`);
  }

  // ================= AC-27（后端统计一致性） =================
  const stat = (b) => {
    const done = b.files.filter((f) => f.status === 'done');
    const passed = done.reduce((s, f) => s + f.verified, 0); const dropped = done.reduce((s, f) => s + f.dropped, 0);
    const cardQuotes = done.reduce((s, f) => s + Object.values(f.card.fields).flat().length, 0);
    const given = passed + dropped;
    return { passed, dropped, given, cardQuotes, rate: given ? Math.round((passed / given) * 1000) / 10 : 0 };
  };
  {
    const s = stat(dupBatch); const v = dupBatch.verify;
    log('AC-27', v.given === s.given && v.passed === s.passed && v.passed === s.cardQuotes && v.rate === s.rate && s.dropped >= 2,
      `接口 verify=${JSON.stringify(v)}；逐篇 verified 合计 ${s.passed}、dropped 合计 ${s.dropped}（mock 每篇混入 1 条假原句）、证据卡片原句数 ${s.cardQuotes}；独立计算 rate=${s.rate}%`);
  }

  // ================= 10 篇样例（上传方式）：AC-11/16/09/10/27/30 =================
  let main;
  {
    const r = await L.api('POST', '/api/batches', formNamed(SAMPLES.map((p) => [p])));
    const st = await L.api('POST', `/api/batches/${r.data.batch.id}/start`);
    main = await L.waitDone(r.data.batch.id, null, 180000, 50);
    const s = stat(main); const v = main.verify;
    log('AC-27', st.status === 200 && v.given === s.given && v.passed === s.passed && v.passed === s.cardQuotes && v.rate === s.rate,
      `10 篇样例：接口 verify=${JSON.stringify(v)}；逐篇合计 passed=${s.passed}/dropped=${s.dropped}；卡片原句 ${s.cardQuotes}；独立计算 ${s.rate}%`);
    const issues = L.checkGapsTopics(main);
    log('AC-09', !issues.length && main.results.gaps.length > 0 && !JSON.stringify(main.results).includes('不合格'), `回归：缺口 ${main.results.gaps.length} 条，类型 ${[...new Set(main.results.gaps.map((g) => g.type))].join('/')}，每条 ≥2 篇；mock 混入的 2 条不合格缺口已过滤；问题：${issues.join('；') || '无'}`);
    log('AC-10', !issues.length && main.results.topics.length >= 3 && main.results.topics.length <= 5, `回归：选题 ${main.results.topics.length} 个，字段齐全、关联有效缺口`);
    const shown = L.shownQuotes(main);
    const c = await L.checkQuotes(shown, L.pathResolver());
    log('AC-11', c.total > 0 && !c.bad.length && !JSON.stringify(main).includes(FAKE), `回归：接口展示原句 ${c.total} 条，独立解析（tests/mvp/lib.mjs 自写规范化，不调用 06-MVP 校验代码）逐字找到且页码一致 ${c.ok}；不符 ${c.bad.length}${c.bad.length ? JSON.stringify(c.bad.slice(0, 2)) : ''}；假原句出现=${JSON.stringify(main).includes(FAKE)}`);
    for (const fmt of ['md', 'docx']) {
      const rr = await L.api('GET', `/api/batches/${main.id}/export?format=${fmt}`);
      const file = path.join(L.OUT, `v04_mock_export10.${fmt}`);
      fs.writeFileSync(file, fmt === 'md' ? rr.data.toString('utf8') : rr.data);
      const text = fmt === 'md' ? rr.data.toString('utf8') : L.docxText(file);
      const qs = L.exportQuotes(text);
      const cq = await L.checkQuotes(qs, L.pathResolver());
      const done = main.files.filter((f) => f.status === 'done');
      const expected = main.results.gaps.reduce((s2, g) => s2 + g.evidence_ids.length, 0) + done.reduce((s2, f) => s2 + Object.values(f.card.fields).flat().length, 0);
      const secs = ['候选选题', '研究缺口', '逐篇证据表'].every((x) => text.includes(x));
      log('AC-11', qs.length > 0 && !cq.bad.length && !text.includes(FAKE), `回归：${fmt} 导出原句 ${qs.length} 条，独立核对通过 ${cq.ok}，不符 ${cq.bad.length}；含假原句=${text.includes(FAKE)}`);
      log('AC-16', rr.status === 200 && secs && qs.length === expected && main.results.topics.every((t) => text.includes(t.title)) && main.results.gaps.every((g) => text.includes(g.title)),
        `回归：${fmt} → HTTP ${rr.status}，${(fmt === 'md' ? rr.data.length : rr.data.length)} 字节；三部分齐全=${secs}；原句行 ${qs.length}/应有 ${expected}，每行含原句+《文献名》+第 N 页；全部缺口与选题标题在内`);
    }
  }

  // ================= AC-30 =================
  {
    const g = main.results.gaps; const t = main.results.topics;
    const gD = g[1]; const tRef = t.find((x) => x.gap_ids.includes(gD.id)); const gA = g[0];
    const m1 = await L.api('POST', `/api/batches/${main.id}/marks`, { id: gD.id, mark: 'doubt' });
    const m2 = await L.api('POST', `/api/batches/${main.id}/marks`, { id: gA.id, mark: 'adopt' });
    const md = (await L.api('GET', `/api/batches/${main.id}/export?format=md`)).data.toString('utf8');
    const dxFile = path.join(L.OUT, 'v04_mock_doubt10.docx');
    fs.writeFileSync(dxFile, (await L.api('GET', `/api/batches/${main.id}/export?format=docx`)).data);
    fs.writeFileSync(path.join(L.OUT, 'v04_mock_doubt10.md'), md);
    const dx = L.docxText(dxFile);
    const check = (txt, isMd) => {
      const lines = txt.split('\n');
      const gapHead = lines.some((l) => (isMd ? l.startsWith(`### ${gD.id}【`) : l.startsWith(`${gD.id}【`)));
      const gapTitle = txt.includes(gD.title);
      const topicIn = txt.includes(tRef.title);
      const note = txt.includes(`关联缺口 ${gD.id} 已标存疑`);
      return { gapHead, gapTitle, topicIn, note, adoptIn: txt.includes(gA.title) };
    };
    const cm = check(md, true); const cd = check(dx, false);
    const okExp = (c) => !c.gapHead && !c.gapTitle && c.topicIn && c.note && c.adoptIn;
    const noteLine = md.split('\n').find((l) => l.includes('已标存疑')) || '';
    log('AC-30', m1.status === 200 && m2.status === 200 && okExp(cm) && okExp(cd),
      `存疑 ${gD.id}「${gD.title.slice(0, 20)}…」、采纳 ${gA.id} → md：缺口标题行出现=${cm.gapHead}、缺口标题文字出现=${cm.gapTitle}、引用它的选题 ${tRef.id} 导出=${cm.topicIn}、注明=${cm.note}（「${noteLine.trim()}」）；docx：${JSON.stringify(cd)}`);
    // 重新综合 → 标记清空 + 提示
    const rs = await L.api('POST', `/api/batches/${main.id}/synthesize`);
    await L.sleep(100);
    const after = await L.waitDone(main.id, null, 60000, 50);
    log('AC-30', rs.status === 200 && Object.keys(after.marks).length === 0 && /已重新综合/.test(after.marksNotice) && /清空/.test(after.marksNotice) && after.synthCount === 2,
      `重新综合 → ${rs.status}；之后 marks=${JSON.stringify(after.marks)}；marksNotice「${after.marksNotice}」；synthCount=${after.synthCount}（页面提示见浏览器用例）`);
    const md2 = (await L.api('GET', `/api/batches/${main.id}/export?format=md`)).data.toString('utf8');
    log('AC-30', !md2.includes('已标存疑') && md2.includes(`### ${gD.id}【`), `重新综合后再导出：不再含「已标存疑」注明，${gD.id} 缺口重新出现在导出中`);
  }

  // ================= AC-31（0 篇） =================
  {
    const r = await L.api('POST', '/api/batches', L.form([path.join(L.FIX, 'not_pdf.txt')]));
    const s = await L.api('POST', `/api/batches/${r.data.batch.id}/start`);
    const after = (await L.api('GET', `/api/batches/${r.data.batch.id}`)).data;
    log('AC-31', s.status === 400 && s.data.error === '没有可分析的文献' && after.stage === 'upload', `只上传 txt（被拒，0 篇）后开始 → HTTP ${s.status}「${s.data.error}」，stage=${after.stage}`);
    const t0 = Date.now();
    const r2 = await L.api('POST', '/api/batches', L.form([path.join(L.FIX, 'scanned_noText.pdf')]));
    const f = r2.data.batch.files[0];
    const s2 = await L.api('POST', `/api/batches/${r2.data.batch.id}/start`);
    const info = `只上传扫描版 PDF（${((Date.now() - t0) / 1000).toFixed(1)}s，含本机 OCR 尝试）→ 状态「${f.statusText}」${f.error ? '（' + f.error + '）' : ''}，parseable=${f.parseable}；开始 → HTTP ${s2.status}「${s2.data.error || s2.data.stage}」`;
    log('AC-31', f.parseable ? s2.status === 200 : (s2.status === 400 && s2.data.error === '没有可分析的文献'), info);
    if (s2.status === 200) await L.waitDone(r2.data.batch.id, null, 60000, 50);
  }

  // ================= AC-24 本机模式 60 篇上限 =================
  {
    const U = (i) => path.join(FX, 'u61', `u${String(i).padStart(2, '0')}.pdf`);
    const r60 = await L.api('POST', '/api/batches', formNamed(Array.from({ length: 60 }, (_, i) => [U(i + 1)])));
    const n60 = r60.data.batch?.counted;
    const r61 = await L.api('POST', `/api/batches/${r60.data.batch.id}/files`, formNamed([[U(61)]]));
    const n61 = r61.data.batch?.counted;
    log('AC-24', r61.status === 400 && (r61.data.error || '').includes('本次最多 60 篇') && n61 === 60,
      `本机模式：一次上传 60 篇（内容互不相同）→ ${r60.status}，counted=${n60}；再追加第 61 篇 → HTTP ${r61.status}，${r61.data.error ? '「' + r61.data.error + '」' : '未提示'}，counted=${n61}`);
    const rz = await L.api('POST', '/api/batches', formNamed([[path.join(FX, 'u61.zip')]]));
    log('AC-24', rz.status === 400 && (rz.data.error || '').includes('本次最多 60 篇'),
      `本机模式：上传含 61 篇的 zip → HTTP ${rz.status}，${rz.data.error ? '「' + rz.data.error + '」' : '未提示'}，counted=${rz.data.batch?.counted}`);
    const r61b = await L.api('POST', '/api/batches', formNamed(Array.from({ length: 61 }, (_, i) => [U(i + 1)])));
    log('AC-24', r61b.status === 400 && (r61b.data.error || '').includes('本次最多 60 篇'),
      `本机模式：一次请求 61 个 PDF → HTTP ${r61b.status}「${r61b.data.error}」（multer 文件数限制，文案非「本次最多 60 篇」）`);
    const app = fs.readFileSync(path.join(L.MVP, 'public/js/app.js'), 'utf8');
    log('AC-24', /本次最多 60 篇/.test(app), `前端 app.js 是否含「本次最多 60 篇」拦截：${/本次最多 60 篇/.test(app)}`);
  }
  log('服务', srv.child.exitCode == null, `用例结束服务存活；日志：${srv.log().trim().split('\n').slice(-3).join(' / ')}`);
} catch (e) {
  log('异常', false, e.stack);
} finally {
  await L.stopServer(srv);
  fs.writeFileSync(path.join(L.OUT, 'v04_mock_summary.json'), JSON.stringify(R, null, 1));
  fs.writeFileSync(path.join(L.OUT, 'v04_mock_server.log'), srv.log());
  console.log(`\n合计 PASS ${R.filter((x) => x.ok).length}，FAIL ${R.filter((x) => !x.ok).length}；DATA_DIR=${DATA}`);
}

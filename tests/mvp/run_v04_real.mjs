// v0.4 真实调用 1 批（公网模式）：10 篇样例打包 zip 上传，记录耗时、token、费用，并检查 AC-09/10/11/16 与 key 不外泄
// 用法：KEY_FILE=<key 文件路径> TEST_MVP_DIR=<冻结副本> TEST_PORT=3923 node tests/mvp/run_v04_real.mjs
// key 只从 KEY_FILE 读入内存，经环境变量 ANTHROPIC_API_KEY 传给被测服务；本脚本任何输出都不打印 key
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as L from './lib.mjs';

const T = '/private/tmp/claude-501/-Users-shaoshuai-Documents-paper/test-v04';
const KEY = fs.readFileSync(process.env.KEY_FILE, 'utf8').trim();
const R = [];
const log = (k, ok, msg) => { R.push({ k, ok, msg }); console.log(`${ok ? 'PASS' : 'FAIL'} ${k} ${msg}`); };
const frags = (s) => { let n = 0; for (let i = 3; i + 8 <= KEY.length; i++) if (String(s).includes(KEY.slice(i, i + 8))) n++; return n; };
const DATA = path.join(T, `data-real-${Date.now()}`);
const all = [];
async function A(m, u, b) { const r = await L.api(m, u, b); all.push(Buffer.isBuffer(r.data) ? r.data.toString('latin1') : JSON.stringify(r.data)); return r; }

const srv = await L.startServer({
  PUBLIC_MODE: '1', LLM_PROVIDER: 'claude', LLM_BASE_URL: 'https://ai.thumem.cn/mem-ai', EXTRACT_MODEL: 'claude-haiku-5-5', SYNTH_MODEL: 'claude-sonnet-5-5',
  DAILY_BUDGET_CNY: '50', ANTHROPIC_API_KEY: KEY, OPENAI_API_KEY: '', DATA_DIR: DATA, MOCK_FAIL_DOC: ''
});
try {
  const set = await A('GET', '/api/settings');
  console.log('设置接口：' + JSON.stringify(set.data));
  const fd = new FormData(); fd.append('files', new Blob([fs.readFileSync(path.join(T, 'fx', 'sample10.zip'))]), '样例10篇.zip');
  const up = await A('POST', '/api/batches', fd);
  const b = up.data.batch;
  console.log(`上传 zip → ${up.status}，${b.files.length} 篇，可解析 ${b.validCount}，预估 ¥${b.estimate.cost}（输入 ${b.estimate.input}，输出 ${b.estimate.output}）`);
  const t0 = Date.now();
  const st = await A('POST', `/api/batches/${b.id}/start`);
  console.log(`开始 → ${st.status} ${st.data.error || ''}`);
  if (st.status !== 200) throw new Error('未能开始：' + st.data.error);
  let last = '';
  const done = await L.waitDone(b.id, (x) => { const s = `${x.stage} ${x.progress}% 批 ${x.chunk.index}/${x.chunk.total} ¥${x.usage.cost}`; if (s !== last) { last = s; console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s] ${s}`); } }, 15 * 60 * 1000, 1000);
  const secs = (Date.now() - t0) / 1000;
  all.push(JSON.stringify(done));
  fs.writeFileSync(path.join(L.OUT, 'v04_real_batch.json'), JSON.stringify(done, null, 1));
  const failed = done.files.filter((f) => f.status === 'failed');
  log('真实批次', failed.length === 0 && !done.synthError, `10 篇（公网模式，zip 上传）：开始→完成 ${secs.toFixed(1)} 秒；输入 ${done.usage.input} token，输出 ${done.usage.output} token，界面费用 ¥${done.usage.cost.toFixed(2)}（预估 ¥${b.estimate.cost}）；失败 ${failed.length} 篇${failed.length ? '：' + failed.map((f) => f.name + ' ' + f.error).join('；') : ''}；综合错误「${done.synthError}」；校验 ${JSON.stringify(done.verify)}`);
  const bj = JSON.parse(fs.readFileSync(path.join(DATA, 'budget.json'), 'utf8'));
  console.log(`budget.json：${JSON.stringify(bj)}`);
  const issues = L.checkGapsTopics(done);
  log('AC-09', done.results.gaps.length > 0 && !issues.filter((x) => /类型|证据|引用/.test(x)).length, `真实结果：缺口 ${done.results.gaps.length} 条，类型 ${[...new Set(done.results.gaps.map((g) => g.type))].join('/')}；问题：${issues.join('；') || '无'}`);
  log('AC-10', done.results.gaps.length > 0 && done.results.topics.length >= 3 && done.results.topics.length <= 5 && !issues.filter((x) => /选题|T\d/.test(x)).length, `真实结果：选题 ${done.results.topics.length} 个：${done.results.topics.map((t) => t.title).join(' | ')}`);
  const shown = L.shownQuotes(done);
  const c = await L.checkQuotes(shown, L.pathResolver());
  log('AC-11', c.total > 0 && !c.bad.length, `真实结果：接口展示原句 ${c.total} 条，独立逐字核对通过 ${c.ok}，不符 ${c.bad.length}${c.bad.length ? JSON.stringify(c.bad.slice(0, 2)) : ''}`);
  for (const fmt of ['md', 'docx']) {
    const r = await A('GET', `/api/batches/${b.id}/export?format=${fmt}`);
    const file = path.join(L.OUT, `v04_real_export.${fmt}`);
    fs.writeFileSync(file, fmt === 'md' ? r.data.toString('utf8') : r.data);
    const text = fmt === 'md' ? r.data.toString('utf8') : L.docxText(file);
    if (fmt === 'docx') all.push(execFileSync('unzip', ['-p', file]).toString('latin1'));
    const qs = L.exportQuotes(text);
    const cq = await L.checkQuotes(qs, L.pathResolver());
    log('AC-11', qs.length > 0 && !cq.bad.length, `真实结果 ${fmt} 导出原句 ${qs.length} 条，独立核对通过 ${cq.ok}，不符 ${cq.bad.length}`);
  }
  for (const p of ['/', '/js/app.js']) all.push((await A('GET', p)).data.toString('utf8'));
} catch (e) {
  log('异常', false, String(e.stack).split(KEY).join('<KEY>'));
} finally {
  await L.stopServer(srv);
  // key 搜索：接口响应、服务日志、测试数据目录
  const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];
  const dataHits = walk(DATA).filter((f) => { const t = fs.readFileSync(f).toString('latin1'); return t.includes(KEY) || frags(t) > 0; });
  const respHits = frags(all.join('\n')) + (all.join('\n').includes(KEY) ? 1 : 0);
  const logHits = frags(srv.log()) + (srv.log().includes(KEY) ? 1 : 0);
  log('key 搜索', respHits === 0 && logHits === 0 && dataHits.length === 0, `真实批次：${all.length} 个接口响应/导出/页面中 key 片段命中 ${respHits}；服务日志命中 ${logHits}；DATA_DIR 中含 key 的文件 ${dataHits.length} 个`);
  fs.writeFileSync(path.join(L.OUT, 'v04_real_server.log'), srv.log().split(KEY).join('<KEY>'));
  fs.writeFileSync(path.join(L.OUT, 'v04_real_summary.json'), JSON.stringify(R, null, 1).split(KEY).join('<KEY>'));
  console.log(`\n合计 PASS ${R.filter((x) => x.ok).length}，FAIL ${R.filter((x) => !x.ok).length}；DATA_DIR=${DATA}`);
}

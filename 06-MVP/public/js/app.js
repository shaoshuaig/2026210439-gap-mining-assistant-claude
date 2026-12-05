// 前端主逻辑（原生 JS）。界面文字全部中文
(function () {
  const $ = (id) => document.getElementById(id);
  const MAX_SIZE = 30 * 1024 * 1024;
  const MAX_ZIP_SIZE = 300 * 1024 * 1024;
  const FIELDS = [
    ['research_question', '研究问题'], ['data_sample', '数据与样本'], ['method', '方法'],
    ['findings', '主要结论'], ['limitations', '局限或未来方向'], ['context', '研究情境']
  ];
  const MSG_SINGLE = '至少需要 2 篇文献，才能找出有跨篇证据的缺口';
  const MSG_NOGAP = '未找到证据充分的缺口';
  const MSG_NO_DOCS = '没有可分析的文献';
  const CONFIRM_COST = 10; // 预估费用超过 ¥10 时二次确认（AC-26）
  const MSG_CANDIDATE = '候选，需要导师或查新确认'; // AC-28
  const state = { batch: null, timer: null, tab: 'topics', theme: null, publicMode: false };
  // 公网模式：访客自填的模型配置只保存在本浏览器 localStorage，随开始/重试请求发给服务器（AC-33）
  const GUEST_STORE = 'gap-guest-llm';
  function guestLLM() {
    try { const o = JSON.parse(localStorage.getItem(GUEST_STORE) || 'null'); return o && typeof o === 'object' ? o : {}; } catch (_) { return {}; }
  }
  function llmBody() { return state.publicMode ? { llm: guestLLM() } : undefined; }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function sizeText(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  function setMsg(el, text, kind) { el.textContent = text || ''; el.className = 'msg' + (kind ? ' ' + kind : ''); }

  async function api(method, url, body, isForm) {
    const opt = { method, headers: {} };
    if (body && isForm) opt.body = body;
    else if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
    const res = await fetch(url, opt);
    let data = null;
    try { data = await res.json(); } catch (_) { data = {}; }
    if (!res.ok) { const err = new Error(data.error || ('请求失败（' + res.status + '）')); err.data = data; err.status = res.status; throw err; }
    return data;
  }

  // ---------- 视图切换 ----------
  function show(view) {
    ['upload', 'process', 'results', 'settings'].forEach((v) => $('view-' + v).classList.toggle('hidden', v !== view));
    document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.view === view));
    if (view === 'settings') loadSettings();
  }
  function route() { show((location.hash || '#upload').slice(1) || 'upload'); }
  window.addEventListener('hashchange', route);

  // ---------- 上传页 ----------
  const fileInput = $('file-input');
  const drop = $('dropzone');
  const upMsg = $('upload-msg');

  // 不计「重复，已跳过」的文献（AC-29）
  function currentCount() { return state.batch ? state.batch.files.filter((f) => f.status !== 'duplicate').length : 0; }
  function validCount(b) { return b ? b.files.filter((f) => f.parseable).length : 0; }
  // 勾选 OCR 时，将在开始分析后识别的扫描版篇数（AC-38）
  function ocrOn() { return state.ocrAvailable && $('ocr-check').checked; }
  function ocrCount(b) { return b && ocrOn() ? b.files.filter((f) => f.ocrCandidate).length : 0; }
  // 校验通过率（AC-27），数字直接取后端统计
  function verifyLine(v) {
    if (!v) return '';
    return `模型给出 ${v.given} 条原句，校验通过 ${v.passed} 条（${v.rate}%）`;
  }

  let importing = false;
  async function handleFiles(list) {
    if (importing) return;
    importing = true;
    $('btn-start').disabled = true;
    $('btn-clear').disabled = true;
    $('btn-sample').disabled = true;
    try { await importSelection(list); } finally {
      importing = false;
      $('btn-clear').disabled = false;
      $('btn-sample').disabled = false;
      renderUpload();
    }
  }

  async function uploadControl(method, url) {
    for (let attempt = 1; ; attempt++) {
      try { return await api(method, url); }
      catch (e) {
        if (attempt >= 3 || (e.status && e.status < 500)) throw e;
        await new Promise(resolve => setTimeout(resolve, attempt * 500));
      }
    }
  }

  async function uploadChunks(file) {
    const u = await api('POST', '/api/uploads', { name: file.name, size: file.size, batchId: state.batch?.id });
    const url = '/api/uploads/' + u.id;
    let chunkSize = u.chunkSize;
    for (let offset = 0; offset < file.size;) {
      const end = Math.min(offset + chunkSize, file.size);
      const body = file.slice(offset, end, 'application/octet-stream');
      setMsg(upMsg, `正在上传 ${file.name}（${Math.floor(offset / file.size * 100)}%）`);
      let retrySmaller = false;
      for (let attempt = 1; ; attempt++) {
        try {
          const reply = await api('PUT', url + '/' + offset, body, true);
          if (reply.offset !== end) throw new Error('上传位置不一致，请重新选择文件');
          break;
        } catch (e) {
          if (e.status === 409 && e.data.offset === end) break;
          if (e.status === 413 && chunkSize > 256 * 1024) {
            chunkSize = Math.floor(chunkSize / 2);
            retrySmaller = true;
            break;
          }
          if (attempt >= 3 || (e.status && e.status < 500)) throw e;
          await new Promise(resolve => setTimeout(resolve, 500 * attempt));
        }
      }
      if (!retrySmaller) offset = end;
    }
    setMsg(upMsg, `${file.name} 已上传，正在解析文献……`);
    await uploadControl('POST', url + '/finish');
    for (;;) {
      const reply = await uploadControl('GET', url);
      if (reply.status === 'done') return reply.result;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  async function importSelection(list) {
    const files = Array.from(list || []);
    if (!files.length) return;
    if (state.batch && state.batch.stage !== 'upload') { state.batch = null; renderUpload(); }
    const errors = [];
    const ok = [];
    files.forEach((f) => {
      const isZip = /\.zip$/i.test(f.name);
      if (!isZip && !/\.pdf$/i.test(f.name)) errors.push(`${f.name}：不是 PDF 或 zip 文件，已拒绝`);
      else if (isZip && f.size > MAX_ZIP_SIZE) errors.push(`${f.name}：zip 超过 300MB，已拒绝`);
      else if (!isZip && f.size > MAX_SIZE) errors.push(`${f.name}：超过 30MB，已拒绝`);
      else ok.push(f);
    });
    if (!ok.length) { setMsg(upMsg, errors.join('\n'), 'error'); return; }
    const hasZip = ok.some((f) => /\.zip$/i.test(f.name));
    setMsg(upMsg, `正在上传${hasZip ? '、解压' : ''}并解析 ${ok.length} 个文件……`);
    // 逐个上传，单个文件被拒绝不影响其它文件
    for (const f of ok) {
      const fd = new FormData();
      fd.append('files', f, f.name);
      try {
        const url = state.batch ? `/api/batches/${state.batch.id}/files` : '/api/batches';
        let r;
        if (f.size > 4 * 1024 * 1024) r = await uploadChunks(f);
        else {
          try { r = await api('POST', url, fd, true); }
          catch (e) {
            if (e.status !== 413) throw e;
            r = await uploadChunks(f);
          }
        }
        if (r.error) throw Object.assign(new Error(r.error), { data: r });
        state.batch = r.batch;
        (r.rejected || []).forEach((x) => errors.push(`${x.name}：${x.error}`));
      } catch (e) {
        if (e.data && e.data.batch) state.batch = e.data.batch;
        errors.push(`${f.name}：${e.message}`);
      }
      renderUpload();
    }
    setMsg(upMsg, errors.length ? errors.join('\n') : '上传完成。', errors.length ? 'error' : 'ok');
  }

  fileInput.addEventListener('change', () => { handleFiles(fileInput.files); fileInput.value = ''; });
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); handleFiles(e.dataTransfer.files); });

  $('btn-sample').addEventListener('click', async () => {
    setMsg(upMsg, '正在载入样例文献并解析，请稍候……');
    try {
      const r = await api('POST', '/api/batches/sample');
      state.batch = r.batch;
      renderUpload();
      setMsg(upMsg, `已载入 ${r.batch.files.length} 篇样例文献（AI 与就业主题）。`, 'ok');
    } catch (e) { setMsg(upMsg, e.message, 'error'); }
  });

  $('ocr-check').addEventListener('change', renderUpload);
  $('btn-clear').addEventListener('click', () => { stopPolling(); state.batch = null; renderUpload(); setMsg(upMsg, ''); });

  $('btn-start').addEventListener('click', async () => {
    const b = state.batch;
    const n = validCount(b) + ocrCount(b);
    if (!b || !n) { setMsg(upMsg, MSG_NO_DOCS, 'error'); return; } // AC-31
    const cost = b.estimate ? b.estimate.cost : 0;
    if (cost > CONFIRM_COST && !window.confirm(`本次将分析 ${n} 篇文献，预估费用约 ¥${cost.toFixed(2)}，超过 ¥${CONFIRM_COST}。确定开始分析吗？`)) {
      setMsg(upMsg, '已取消，未开始分析。'); return; // AC-26
    }
    $('btn-start').disabled = true;
    setMsg(upMsg, '正在测试连通性，通过后开始分析……'); // AC-31：服务端先测连通性，不通则不开始
    try {
      state.batch = await api('POST', `/api/batches/${b.id}/start`, Object.assign({}, llmBody(), ocrOn() ? { ocr: true } : {}));
      setMsg(upMsg, '');
      location.hash = '#process';
      renderProcess();
      startPolling();
    } catch (e) { setMsg(upMsg, e.message, 'error'); renderUpload(); }
  });

  function costLine(est) {
    if (!est) return '';
    return `预估费用：约 ¥${est.cost.toFixed(2)}（输入约 ${est.input.toLocaleString()} token，输出约 ${est.output.toLocaleString()} token，按抽取模型 ${esc(est.extractModel)}、综合模型 ${esc(est.synthModel)} 的价格估算）`;
  }

  function renderUpload() {
    const b = state.batch;
    const tbody = $('file-table').querySelector('tbody');
    const editable = !b || b.stage === 'upload';
    if (!b || !b.files.length) {
      $('file-table').classList.add('hidden');
      $('estimate-box').classList.add('hidden');
      $('btn-start').disabled = true;
      return;
    }
    $('file-table').classList.remove('hidden');
    tbody.innerHTML = b.files.map((f) => {
      let st;
      if (f.status === 'duplicate') st = `<span class="bad-text">${esc(f.statusText)}</span><div class="muted">${esc(f.error)}</div>`;
      else if (f.parseable) st = '<span class="ok-text">可解析</span>';
      else st = `<span class="bad-text">无法解析</span><div class="muted">${esc(f.error)}</div>`;
      return `<tr><td>${esc(f.name)}</td><td>${sizeText(f.size)}</td><td>${f.numPages || '-'}</td><td>${st}</td></tr>`;
    }).join('');
    const okCount = validCount(b);
    const dupCount = b.files.length - currentCount();
    $('estimate-box').classList.remove('hidden');
    const nChunks = Math.ceil(okCount / (b.chunkSize || 10));
    const nOcr = ocrCount(b);
    const ocrNote = nOcr ? `另有 ${nOcr} 篇扫描版将在开始分析后做 OCR（很慢：每篇可能需要数分钟），预估费用未计入。` : '';
    $('estimate-box').innerHTML = `共 ${currentCount()} 篇，可解析 ${okCount} 篇${dupCount ? `（另有 ${dupCount} 份重复，已跳过，不计入篇数）` : ''}${nChunks > 1 ? `，将分 ${nChunks} 批抽取（每批 ${b.chunkSize || 10} 篇）` : ''}。${okCount ? costLine(b.estimate) : (nOcr ? '' : MSG_NO_DOCS + '。')}${ocrNote}`;
    $('btn-start').disabled = importing || !editable;
  }

  // ---------- 处理页 ----------
  function startPolling() {
    stopPolling();
    state.timer = setInterval(poll, 1000);
  }
  function stopPolling() { if (state.timer) clearInterval(state.timer); state.timer = null; }
  async function poll() {
    if (!state.batch) return stopPolling();
    try {
      state.batch = await api('GET', `/api/batches/${state.batch.id}`);
    } catch (e) { return; }
    renderProcess();
    if (state.batch.stage === 'done') { stopPolling(); renderResults(); }
  }

  const STAGE_TEXT = { upload: '尚未开始', running: '正在逐篇抽取证据……', synthesizing: '正在跨篇比对，寻找缺口和选题……', done: '全部完成' };

  function renderProcess() {
    const b = state.batch;
    const started = b && b.stage !== 'upload';
    $('process-empty').classList.toggle('hidden', !!started);
    $('process-body').classList.toggle('hidden', !started);
    if (!started) return;
    $('progress-bar').style.width = b.progress + '%';
    $('progress-text').textContent = b.progress + '%';
    const ck = b.chunk || { index: 0, total: 0 };
    $('stage-text').textContent = (b.stage === 'running' && ck.total > 0 && ck.index > 0)
      ? `正在逐篇抽取证据（第 ${ck.index}/${ck.total} 批）……`
      : (STAGE_TEXT[b.stage] || '');
    $('status-table').querySelector('tbody').innerHTML = b.files.map((f) => {
      let note = '';
      if (f.status === 'failed' || f.status === 'unparseable' || f.status === 'duplicate') note = esc(f.error);
      else if (f.status === 'done') note = `通过校验的原句 ${f.verified} 条` + (f.dropped ? `；丢弃 ${f.dropped} 条在原文中找不到的原句` : '');
      const op = f.status === 'failed' ? `<button class="small" data-retry="${f.id}">重试这一篇</button>` : '';
      const ckTag = f.chunk && ck.total > 1 ? ` <span class="muted">（第 ${f.chunk} 批）</span>` : '';
      return `<tr><td>${esc(f.name)}${ckTag}</td><td class="st-${f.status}">${esc(f.statusText)}</td><td>${note}</td><td>${op}</td></tr>`;
    }).join('');
    let cost = costLine(b.estimate);
    cost += `<br>实际用量：输入 ${b.usage.input.toLocaleString()} token，输出 ${b.usage.output.toLocaleString()} token，费用约 ¥${b.usage.cost.toFixed(2)}` + (b.stage === 'done' ? '（已完成）' : '（处理中，持续累计）');
    $('cost-box').innerHTML = cost;
    $('verify-box').textContent = '校验通过率：' + verifyLine(b.verify);
    const se = $('synth-error');
    if (b.synthError) {
      se.classList.remove('hidden');
      se.innerHTML = `跨篇综合失败：${esc(b.synthError)} <button class="small" id="btn-resynth">重试综合</button>`;
    } else se.classList.add('hidden');
    $('btn-goto-results').classList.toggle('hidden', b.stage !== 'done');
  }

  $('status-table').addEventListener('click', async (e) => {
    const id = e.target.dataset && e.target.dataset.retry;
    if (!id) return;
    try { state.batch = await api('POST', `/api/batches/${state.batch.id}/files/${id}/retry`, llmBody()); renderProcess(); startPolling(); }
    catch (err) { alert(err.message); }
  });
  $('synth-error').addEventListener('click', async (e) => {
    if (e.target.id !== 'btn-resynth') return;
    try { state.batch = await api('POST', `/api/batches/${state.batch.id}/synthesize`, llmBody()); renderProcess(); startPolling(); }
    catch (err) { alert(err.message); }
  });
  $('btn-goto-results').addEventListener('click', () => { location.hash = '#results'; });

  // ---------- 结果页 ----------
  function evButton(e) {
    if (!e) return '';
    return `<button class="ev" data-file="${esc(e.docId)}" data-page="${e.page}" data-quote="${esc(e.quote)}" data-name="${esc(e.docName)}">
      <span class="q">「${esc(e.quote)}」</span>
      ${e.quote_zh ? `<span class="zh">中文释义：${esc(e.quote_zh)}</span>` : ''}
      <span class="src">《${esc(e.docName)}》第 ${e.page} 页 · 点击查看原文</span></button>`;
  }

  function markButtons(id) {
    const m = state.batch.marks[id];
    return `<div class="marks">
      <button class="small ${m === 'adopt' ? 'on-adopt' : ''}" data-mark="adopt" data-id="${id}">采纳</button>
      <button class="small ${m === 'doubt' ? 'on-doubt' : ''}" data-mark="doubt" data-id="${id}">存疑</button>
      <span class="muted">${m === 'adopt' ? '已采纳' : m === 'doubt' ? '已标存疑（不导出）' : '未标记（默认导出）'}</span></div>`;
  }

  function noticeHtml(r, forTopics) {
    if (r.notice === 'synth_failed') return `<div class="notice">跨篇综合失败，暂无${forTopics ? '选题' : '缺口'}。可在「处理进度」页重试综合。</div>`;
    if (r.notice === 'no_docs') return '<div class="notice">没有处理成功的文献。</div>';
    const lines = [MSG_NOGAP];
    if (r.notice === 'single_doc') lines.push(MSG_SINGLE);
    if (forTopics) lines.push('没有证据充分的缺口，因此不生成选题。');
    return `<div class="notice">${lines.map(esc).join('<br>')}</div>`;
  }

  // 缺口卡片会同时出现在「缺口」标签和选题的展开区，不设 HTML id，改用 data-gap（缺陷 D2）
  function gapCard(g, r, evById, withMarks) {
    const t = window.GapTypes.byKey[g.type];
    return `<div class="card" data-gap="${esc(g.id)}">
      <h3><span class="tag" title="${esc(t.plain)}">${esc(t.name)}</span>${esc(g.id)} ${esc(g.title)}</h3>
      <div class="muted candidate">${MSG_CANDIDATE}</div>
      ${g.description ? `<div class="kv">${esc(g.description)}</div>` : ''}
      <div class="kv"><b>证据（来自 ${new Set(g.evidence_ids.map((id) => evById[id] && evById[id].docId)).size} 篇文献）：</b></div>
      ${g.evidence_ids.map((id) => evButton(evById[id])).join('')}
      ${withMarks ? markButtons(g.id) : ''}</div>`;
  }

  function renderResults() {
    const b = state.batch;
    const r = b && b.results;
    $('results-empty').classList.toggle('hidden', !!r);
    $('results-body').classList.toggle('hidden', !r);
    if (!r) return;
    const evById = {};
    r.evidence.forEach((e) => { evById[e.id] = e; });
    const gapById = {};
    r.gaps.forEach((g) => { gapById[g.id] = g; });
    $('results-verify').textContent = '校验通过率：' + verifyLine(b.verify);
    $('results-notice').textContent = b.marksNotice || '';
    $('results-notice').classList.toggle('hidden', !b.marksNotice);

    // 选题
    $('tab-topics').innerHTML = !r.topics.length ? noticeHtml(r, true) : r.topics.map((t, i) => `<div class="card">
      <h3>选题 ${i + 1}：${esc(t.title)}</h3>
      <div class="muted candidate">${MSG_CANDIDATE}</div>
      <div class="kv"><b>研究问题：</b>${esc(t.research_question)}</div>
      <div class="kv"><b>建议方法：</b>${esc(t.method)}</div>
      <div class="kv"><b>可用数据与可得性：</b>${esc(t.data)}</div>
      <div class="kv"><b>新颖性说明：</b>${esc(t.novelty)}</div>
      <details><summary>对应的缺口与证据（${t.gap_ids.length} 条缺口）</summary>
        ${t.gap_ids.map((gid) => gapById[gid] ? `<div class="related-gap">${gapCard(gapById[gid], r, evById, false)}</div>` : '').join('')}
      </details>
      ${markButtons(t.id)}</div>`).join('');

    // 缺口：7 类白话解释始终显示（AC-21）
    const types = window.GapTypes.GAP_TYPES;
    let gh = `<dl class="gap-legend"><dt style="margin-top:0">7 类缺口是什么意思</dt>${types.map((t) => `<dt>${esc(t.name)}</dt><dd>${esc(t.plain)}</dd>`).join('')}</dl>`;
    if (!r.gaps.length) gh += noticeHtml(r, false);
    else {
      types.forEach((t) => {
        const list = r.gaps.filter((g) => g.type === t.key);
        gh += `<div class="gap-group"><h2>${esc(t.name)}（${list.length} 条）</h2><div class="plain">${esc(t.plain)}</div>
          ${list.length ? list.map((g) => gapCard(g, r, evById, true)).join('') : '<div class="muted">本类暂无证据充分的缺口。</div>'}</div>`;
      });
    }
    $('tab-gaps').innerHTML = gh;

    // 证据表：每篇一行
    const rows = b.files.filter((f) => f.status !== 'duplicate').map((f) => {
      if (f.status !== 'done' || !f.card) {
        return `<tr><td>${esc(f.name)}</td><td colspan="${FIELDS.length}" class="muted">${esc(f.statusText)}${f.error ? '：' + esc(f.error) : ''}</td></tr>`;
      }
      return `<tr><td>${esc(f.name)}${f.dropped ? `<div class="muted">已丢弃 ${f.dropped} 条找不到的原句</div>` : ''}</td>${FIELDS.map(([k]) => {
        const items = f.card.fields[k] || [];
        if (!items.length) return '<td class="muted">无可核实的原句</td>';
        return `<td>${items.map((it) => `<div class="cell-sum">${esc(it.summary)}</div>${evButton(Object.assign({ docId: f.id, docName: f.name }, it))}`).join('')}</td>`;
      }).join('')}</tr>`;
    }).join('');
    $('tab-evidence').innerHTML = `<div style="overflow-x:auto"><table class="table evtable"><thead><tr><th>文献</th>${FIELDS.map(([, n]) => `<th>${n}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;

    renderThemes();
  }

  function renderThemes() {
    const b = state.batch;
    const r = b.results;
    const nameOf = {};
    b.files.forEach((f) => { nameOf[f.id] = f.name; });
    if (!r.themes.length) { $('tab-themes').innerHTML = '<div class="muted">暂无主题。</div>'; return; }
    const themes = r.themes.slice().sort((x, y) => y.doc_ids.length - x.doc_ids.length);
    const max = Math.max.apply(null, themes.map((t) => t.doc_ids.length));
    let h = '<p class="muted">条越长表示研究这个主题的文献越多；点击主题查看对应文献。</p>';
    h += themes.map((t, i) => `<div class="theme-row ${state.theme === t.name ? 'active' : ''}" data-theme="${esc(t.name)}">
      <div class="name">${esc(t.name)}</div>
      <div class="barwrap"><div class="tbar" style="width:${Math.max(8, (t.doc_ids.length / max) * 100)}%">${t.doc_ids.length} 篇</div></div></div>`).join('');
    const sel = themes.find((t) => t.name === state.theme);
    if (sel) h += `<div class="theme-docs"><b>「${esc(sel.name)}」包含 ${sel.doc_ids.length} 篇文献：</b><ul>${sel.doc_ids.map((id) => `<li>${esc(nameOf[id] || id)}</li>`).join('')}</ul></div>`;
    $('tab-themes').innerHTML = h;
  }

  document.querySelector('.tabs').addEventListener('click', (e) => {
    const tab = e.target.dataset && e.target.dataset.tab;
    if (!tab) return;
    state.tab = tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    ['topics', 'gaps', 'evidence', 'themes'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== tab));
  });

  $('results-body').addEventListener('click', async (e) => {
    const ev = e.target.closest('.ev');
    if (ev) {
      window.PdfViewer && window.PdfViewer.open({ batchId: state.batch.id, fileId: ev.dataset.file, name: ev.dataset.name, page: Number(ev.dataset.page), quote: ev.dataset.quote });
      return;
    }
    const mb = e.target.closest('[data-mark]');
    if (mb) {
      const id = mb.dataset.id;
      const mark = state.batch.marks[id] === mb.dataset.mark ? null : mb.dataset.mark;
      try {
        const r = await api('POST', `/api/batches/${state.batch.id}/marks`, { id, mark });
        state.batch.marks = r.marks;
        state.batch.marksNotice = ''; // 与后端一致：重新标记后不再显示「标记已清空」提示
        renderResults();
      } catch (err) { alert(err.message); }
      return;
    }
    const th = e.target.closest('[data-theme]');
    if (th) { state.theme = state.theme === th.dataset.theme ? null : th.dataset.theme; renderThemes(); }
  });

  function exportAs(fmt) {
    if (!state.batch || !state.batch.results) { alert('还没有结果，无法导出'); return; }
    window.location.href = `/api/batches/${state.batch.id}/export?format=${fmt}`;
  }
  $('btn-export-docx').addEventListener('click', () => exportAs('docx'));
  $('btn-export-md').addEventListener('click', () => exportAs('md'));

  // ---------- 设置页 ----------
  const form = $('settings-form');
  let settings = null;

  function fillProvider() {
    const p = form.provider.value;
    const s = settings[p];
    form.extractModel.value = s.extractModel || '';
    form.synthModel.value = s.synthModel || '';
    form.baseURL.value = s.baseURL || '';
    form.apiKey.value = '';
    $('key-state').textContent = s.hasKey ? `已保存：${s.keyMasked}` : '尚未填写';
  }

  // 公网模式（AC-33、AC-37）：设置页编辑的是访客自己的配置（存 localStorage），留空即使用作者提供的服务；样例按钮隐藏
  function applyPublic(s) {
    const pub = !!(s && s.publicMode);
    state.publicMode = pub;
    $('public-notice').classList.toggle('hidden', !pub);
    document.querySelectorAll('#view-settings .local-only').forEach((el) => el.classList.toggle('hidden', pub));
    $('btn-sample').classList.toggle('hidden', !(s && s.sampleAvailable));
    // OCR 选项只在服务器开启且可用时显示，默认不勾选（AC-38 ②③）
    state.ocrAvailable = !!(s && s.ocrAvailable);
    $('ocr-option').classList.toggle('hidden', !state.ocrAvailable);
    if (!state.ocrAvailable) $('ocr-check').checked = false;
    if (pub && !form.provider.querySelector('option[value=""]')) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '默认（作者提供的服务）';
      form.provider.insertBefore(o, form.provider.firstChild);
    }
    return pub;
  }

  function fillGuest() {
    const g = guestLLM();
    form.provider.value = g.provider === 'claude' || g.provider === 'openai' ? g.provider : '';
    form.apiKey.value = g.apiKey || '';
    form.extractModel.value = g.extractModel || '';
    form.synthModel.value = g.synthModel || '';
    form.baseURL.value = g.baseURL || '';
    form.apiKey.placeholder = '留空则使用作者提供的服务';
    form.extractModel.placeholder = form.synthModel.placeholder = '留空用默认模型（只在填写你自己的 key 时生效）';
    form.baseURL.placeholder = '留空用默认地址；修改后必须填写你自己的 key';
    $('key-state').textContent = g.apiKey ? '已保存在本浏览器（不会保存到服务器）' : '未填写，使用作者提供的服务';
  }
  function guestForm() {
    return { provider: form.provider.value, apiKey: form.apiKey.value.trim(), extractModel: form.extractModel.value.trim(), synthModel: form.synthModel.value.trim(), baseURL: form.baseURL.value.trim() };
  }

  async function loadSettings() {
    try {
      settings = await api('GET', '/api/settings');
      if (applyPublic(settings)) { fillGuest(); return; }
      form.provider.value = settings.provider;
      fillProvider();
    } catch (e) { setMsg($('settings-msg'), e.message, 'error'); }
  }

  function formBody() {
    const p = form.provider.value;
    const body = { provider: p };
    body[p] = { extractModel: form.extractModel.value, synthModel: form.synthModel.value, baseURL: form.baseURL.value, apiKey: form.apiKey.value };
    return body;
  }

  form.provider.addEventListener('change', () => { if (!state.publicMode) fillProvider(); });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.publicMode) {
      const g = guestForm();
      if (Object.values(g).some((v) => v)) localStorage.setItem(GUEST_STORE, JSON.stringify(g));
      else localStorage.removeItem(GUEST_STORE);
      fillGuest();
      setMsg($('settings-msg'), g.apiKey ? '已保存到你的浏览器，之后的分析将使用你自己的 key。' : '已保存。将使用作者提供的模型服务。', 'ok');
      return;
    }
    try {
      settings = await api('POST', '/api/settings', formBody());
      fillProvider();
      setMsg($('settings-msg'), '已保存。', 'ok');
    } catch (err) { setMsg($('settings-msg'), err.message, 'error'); }
  });
  $('btn-test').addEventListener('click', async () => {
    setMsg($('settings-msg'), '正在测试连通性……');
    try {
      const r = await api('POST', '/api/settings/test', state.publicMode ? { llm: guestForm() } : formBody());
      setMsg($('settings-msg'), r.message, r.ok ? 'ok' : 'error');
    } catch (err) { setMsg($('settings-msg'), err.message, 'error'); }
  });

  api('GET', '/api/settings').then(applyPublic).catch(() => {});
  route();
})();

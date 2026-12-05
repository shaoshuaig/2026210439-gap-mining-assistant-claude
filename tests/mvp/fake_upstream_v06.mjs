// v0.6 测试用假上游（HTTPS，只监听 127.0.0.1，自签证书由 Test 生成，被测进程经 NODE_EXTRA_CA_CERTS 信任）
// 同时模拟 Anthropic（/v1/messages）和 OpenAI（/chat/completions）。记录每个请求的路径、Host、模型、携带的是哪把 key。
// 模式：
//   ok            连通性请求（max_tokens 或 max_completion_tokens <= 16）成功；其余返回 400（不含 key）
//   down          全部返回 401
//   echo          全部返回 opts.status（默认 400），错误信息中回显 opts.specs 指定的 key 片段
//   conn_ok_echo  连通性请求成功；其余按 echo 回显
import https from 'node:https';
import fs from 'node:fs';

// 片段规格：K 为本次请求实际携带的 key
export const SPECS = {
  full: (K) => K,
  bearer: (K) => `Authorization: Bearer ${K}`,
  xapikey: (K) => `x-api-key: ${K}`,
  tail12: (K) => `key ending in ${K.slice(-12)}`,
  mid10: (K) => `segment ${K.slice(20, 30)} invalid`,
  noprefix: (K) => `token ${K.slice(3)} rejected`,
  head_sk: (K) => `prefix ${K.slice(0, 15)}`,
  exact8: (K) => `id=${K.slice(30, 38)};`,
  two8: (K) => `parts ${K.slice(5, 13)} … ${K.slice(40, 48)}`,
  apikeyeq: (K) => `api_key=${K.slice(-12)}`,
  json: (K) => JSON.stringify({ k: K.slice(10, 26) })
};

export function startFake(port, tlsDir) {
  const reqs = [];
  let mode = 'ok';
  let opts = {};
  let keys = {};
  const tagOf = (k) => { if (!k) return 'none'; for (const [t, v] of Object.entries(keys)) if (v === k) return t; return 'other'; };
  const srv = https.createServer({ key: fs.readFileSync(tlsDir + '/key.pem'), cert: fs.readFileSync(tlsDir + '/cert.pem') }, (req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
      const key = String(req.headers['x-api-key'] || '').trim() || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const isConn = Number(j.max_tokens) <= 16 || Number(j.max_completion_tokens) <= 16;
      const oa = req.url.includes('/chat/completions');
      reqs.push({ t: Date.now(), url: req.url, host: req.headers.host, mode, isConn, model: j.model, keyTag: tagOf(key) });
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const okMsg = () => oa
        ? send(200, { id: 'chatcmpl-fake', object: 'chat.completion', created: 1, model: j.model, choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })
        : send(200, { id: 'msg_fake', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: '好' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } });
      const echo = () => {
        const m = `upstream error: ${(opts.specs || Object.keys(SPECS)).map((s) => SPECS[s](key)).join(' | ')}`;
        send(opts.status || 400, { type: 'error', error: { type: 'invalid_request_error', message: m } });
      };
      if (mode === 'down') return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      if (mode === 'ok') return isConn ? okMsg() : send(400, { type: 'error', error: { type: 'invalid_request_error', message: 'fake upstream: extraction not supported' } });
      if (mode === 'echo') return echo();
      if (mode === 'conn_ok_echo') return isConn ? okMsg() : echo();
      return send(500, { error: 'unknown mode' });
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({
    reqs, setMode: (m, o) => { mode = m; opts = o || {}; }, setKeys: (k) => { keys = k; },
    close: () => new Promise((r) => { srv.closeAllConnections && srv.closeAllConnections(); srv.close(r); })
  })));
}

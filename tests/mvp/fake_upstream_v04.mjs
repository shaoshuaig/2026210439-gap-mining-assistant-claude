// v0.4 测试用假 Anthropic 上游（只监听 127.0.0.1），用于：AC-31 连通性失败、AC-26 开始分析、AC-33 key 回显攻击。
// 模式：
//   ok           连通性请求（max_tokens<=16）成功；抽取/综合请求返回 400（不含 key）
//   down         所有请求返回 401
//   echo_full    所有请求返回 400，错误信息中原样回显完整 key、Bearer key、x-api-key: key
//   echo_tail    所有请求返回 400，错误信息中只回显 key 的末 12 位和前 10 位（不带 sk- 前缀的片段）
//   conn_ok_echo 连通性请求成功；抽取/综合请求返回 400 并回显完整 key 与末 12 位
import http from 'node:http';

export function startFake(port) {
  const reqs = [];
  let mode = 'ok';
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      let j = {}; try { j = JSON.parse(body || '{}'); } catch (_) {}
      const key = String(req.headers['x-api-key'] || '').trim() || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const isConn = Number(j.max_tokens) <= 16;
      reqs.push({ t: Date.now(), url: req.url, mode, isConn, model: j.model, hasKey: !!key });
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      const okMsg = () => send(200, { id: 'msg_fake', type: 'message', role: 'assistant', model: j.model, content: [{ type: 'text', text: '好' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } });
      const err400 = (m) => send(400, { type: 'error', error: { type: 'invalid_request_error', message: m } });
      if (mode === 'down') return send(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      if (mode === 'ok') return isConn ? okMsg() : err400('fake upstream: extraction not supported');
      if (mode === 'echo_full') return err400(`bad key ${key} ; Authorization: Bearer ${key} ; x-api-key: ${key}`);
      if (mode === 'echo_tail') return err400(`key ending in ${key.slice(-12)} rejected; prefix ${key.slice(3, 13)}`);
      if (mode === 'conn_ok_echo') return isConn ? okMsg() : err400(`quota exceeded for key ${key} (…${key.slice(-12)})`);
      return send(500, { error: 'unknown mode' });
    });
  });
  return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve({
    reqs, setMode: (m) => { mode = m; }, close: () => new Promise((r) => srv.close(r))
  })));
}

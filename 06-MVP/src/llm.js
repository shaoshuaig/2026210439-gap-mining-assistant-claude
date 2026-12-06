// 模型调用：Claude（@anthropic-ai/sdk）、OpenAI（openai），以及 LLM_PROVIDER=mock 的确定性假模型
const Anthropic = require('@anthropic-ai/sdk');
const OpenAI = require('openai');
const settingsStore = require('./settings');
const mock = require('./mock');

const MAX_TOKENS = 16000;

function isMock() {
  return String(process.env.LLM_PROVIDER || '').toLowerCase() === 'mock';
}

// 返回 { provider, apiKey, baseURL, extractModel, synthModel }
// mock 模式下模型名取 Claude 默认值，仅用于费用估算（不发真实请求）
function activeConfig(s) {
  const st = s || settingsStore.load();
  if (isMock()) {
    const d = settingsStore.DEFAULTS.claude;
    return { provider: 'mock', apiKey: '', baseURL: '', extractModel: d.extractModel, synthModel: d.synthModel };
  }
  const p = st.provider === 'openai' ? 'openai' : 'claude';
  return Object.assign({ provider: p }, st[p]);
}

// 抽取用抽取模型、综合用综合模型（AC-25）
function modelFor(cfg, kind) {
  return kind === 'extract' ? cfg.extractModel : cfg.synthModel;
}

function claudeClient(cfg, opts) {
  const o = { apiKey: cfg.apiKey, timeout: (opts && opts.timeout) || 10 * 60 * 1000, maxRetries: opts && opts.maxRetries != null ? opts.maxRetries : 2 };
  if (cfg.baseURL) o.baseURL = cfg.baseURL;
  return new Anthropic(o);
}

function openaiClient(cfg, opts) {
  const o = { apiKey: cfg.apiKey, timeout: (opts && opts.timeout) || 10 * 60 * 1000, maxRetries: opts && opts.maxRetries != null ? opts.maxRetries : 2 };
  if (cfg.baseURL) o.baseURL = cfg.baseURL;
  return new OpenAI(o);
}

// 一次原始调用，返回 { text, usage: {input, output} }
// cfg.model 为本次调用的模型；effort 为 Claude 的 effort（抽取用 low，综合用 medium）
async function rawCall(cfg, system, user, effort) {
  if (cfg.provider === 'claude') {
    const client = claudeClient(cfg);
    const resp = await client.messages.create({
      model: cfg.model,
      max_tokens: MAX_TOKENS,
      system,
      messages: [{ role: 'user', content: user }],
      output_config: { effort: effort || 'medium' }
    });
    const text = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    const u = resp.usage || {};
    return {
      text,
      stopReason: resp.stop_reason,
      usage: { input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0), output: u.output_tokens || 0 }
    };
  }
  if (cfg.provider === 'openai') {
    const client = openaiClient(cfg);
    const resp = await client.chat.completions.create({
      model: cfg.model,
      max_completion_tokens: MAX_TOKENS,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }]
    });
    const text = (resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content) || '';
    const u = resp.usage || {};
    return { text, usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cachedInput: u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0 } };
  }
  throw new Error('未知的服务商');
}

function parseJSON(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('模型没有返回 JSON');
  return JSON.parse(t.slice(a, b + 1));
}

/**
 * 调用模型并解析 JSON，结构校验失败时重试 1 次。
 * task: { kind: 'extract'|'synth', system, user, validate(data) -> 错误信息或 null, mockInput }
 * 返回 { data, usage: {input, output}, model }
 */
// cfgIn：本任务使用的配置（公网模式下为作者配置或访客配置，只在内存中）；缺省时读当前设置
// LLM_PROVIDER=mock 时一律走模拟模型
async function callJSON(task, onUsage, cfgIn) {
  let base = cfgIn || activeConfig();
  if (isMock()) base = Object.assign({}, base, { provider: 'mock' });
  const cfg = Object.assign({}, base, { model: modelFor(base, task.kind) });
  if (cfg.provider === 'mock') {
    const r = await mock.run(task.kind, task.mockInput);
    const err = task.validate(r.data);
    if (err) throw new Error('模拟模型输出格式错误：' + err);
    if (onUsage) onUsage(r.usage, cfg.model);
    return { data: r.data, usage: r.usage, model: 'mock' };
  }
  if (!cfg.apiKey) throw new Error('还没有填写 API key，请先到设置页填写');
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let r;
    try {
      r = await rawCall(cfg, task.system, task.user, task.kind === 'extract' ? 'low' : 'medium');
    } catch (e) {
      throw new Error(friendlyError(e, cfg));
    }
    if (onUsage) onUsage(r.usage, cfg.model);
    try {
      const data = parseJSON(r.text);
      const err = task.validate(data);
      if (err) throw new Error(err);
      return { data, usage: r.usage, model: cfg.model };
    } catch (e) {
      lastErr = new Error('模型输出无法解析' + (r.stopReason === 'max_tokens' ? '（输出被截断）' : '') + '：' + e.message);
    }
  }
  throw lastErr;
}

const PROVIDER_NAME = { claude: 'Claude', openai: 'OpenAI', mock: '模拟模型' };

// 把 SDK 错误翻译成明确的中文提示（清单 C4）
function friendlyError(e, cfg) {
  const name = PROVIDER_NAME[cfg.provider] || cfg.provider;
  const status = e && e.status;
  let msg;
  if (status === 401 || status === 403) msg = `${name} 拒绝了请求：API key 无效或没有权限，请到设置页检查 key`;
  else if (status === 404) msg = `${name} 返回 404：模型名「${cfg.model}」不存在，或 API 地址填写有误`;
  else if (status === 429) msg = `${name} 返回 429：请求太频繁或账户额度不足，请稍后重试`;
  // 公网模式下不拼接上游原文（可能回显 key 片段，S1），只给中文分类提示
  else if (status === 400) msg = settingsStore.isPublic() ? `${name} 返回 400：请求参数被拒绝，请检查模型名` : `${name} 返回 400：请求参数被拒绝（${(e && e.message) || ''}），请检查模型名`;
  else if (status && status >= 500) msg = `${name} 服务端出错（${status}），请稍后重试`;
  else if (e && (e.name === 'APIConnectionTimeoutError' || /timed? ?out/i.test(e.message || ''))) msg = `连接 ${name} 超时：请检查网络或代理；国内网络通常需要在「API 地址」里填写可用的代理地址`;
  else if (e && (e.name === 'APIConnectionError' || /connect|ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(e.message || ''))) msg = `连不上 ${name}：请检查网络或代理；国内网络通常需要在「API 地址」里填写可用的代理地址`;
  else msg = settingsStore.isPublic() ? `${name} 调用失败${status ? `（${status}）` : ''}，请稍后重试` : `${name} 调用失败：${(e && e.message) || '未知错误'}`;
  return settingsStore.scrub(msg, null, [cfg && cfg.apiKey]); // 访客 key 也一并抹掉
}

// 设置页的连通性测试：抽取模型和综合模型各测一次（两者相同时只测一次）
async function testConnection(cfgIn) {
  const base = Object.assign({}, cfgIn);
  if (!base.apiKey) return { ok: false, message: '还没有填写 API key' };
  if (!base.extractModel || !base.synthModel) return { ok: false, message: '还没有填写抽取模型或综合模型' };
  const models = [...new Set([base.extractModel, base.synthModel])];
  for (const model of models) {
    const cfg = Object.assign({}, base, { model });
    try {
      if (cfg.provider === 'claude') {
        const client = claudeClient(cfg, { timeout: 30000, maxRetries: 0 });
        await client.messages.create({ model: cfg.model, max_tokens: 16, messages: [{ role: 'user', content: '请回复：好' }] });
      } else {
        const client = openaiClient(cfg, { timeout: 30000, maxRetries: 0 });
        await client.chat.completions.create({ model: cfg.model, max_completion_tokens: 16, messages: [{ role: 'user', content: '请回复：好' }] });
      }
    } catch (e) {
      return { ok: false, message: friendlyError(e, cfg) };
    }
  }
  return { ok: true, message: `已连通 ${PROVIDER_NAME[base.provider]}，抽取模型「${base.extractModel}」和综合模型「${base.synthModel}」均可用` };
}

module.exports = { callJSON, testConnection, activeConfig, modelFor, isMock, parseJSON };

// 设置（服务商、key、抽取模型、综合模型、API 地址）只保存在本机 data/settings.json，key 不返回明文
// 向后兼容（AC-25）：旧版 settings.json 中只有一个 model 时，把它当作综合模型，抽取模型用默认值
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'settings.json');

const DEFAULTS = {
  provider: 'claude',
  claude: { apiKey: '', extractModel: 'claude-haiku-5-5', synthModel: 'claude-sonnet-5-5', baseURL: '' },
  openai: { apiKey: '', extractModel: 'gpt-5-mini', synthModel: 'gpt-5', baseURL: '' }
};

function normProvider(def, saved) {
  const o = saved && typeof saved === 'object' ? saved : {};
  const out = {
    apiKey: typeof o.apiKey === 'string' ? o.apiKey : def.apiKey,
    extractModel: def.extractModel,
    synthModel: def.synthModel,
    baseURL: typeof o.baseURL === 'string' ? o.baseURL : def.baseURL
  };
  if (typeof o.model === 'string' && o.model.trim()) out.synthModel = o.model.trim();
  if (typeof o.synthModel === 'string' && o.synthModel.trim()) out.synthModel = o.synthModel.trim();
  if (typeof o.extractModel === 'string' && o.extractModel.trim()) out.extractModel = o.extractModel.trim();
  return out;
}

// 公网模式（PUBLIC_MODE=1，AC-33）：key、服务商、API 地址、模型只从环境变量读取，不读写 data/settings.json
function isPublic() { return String(process.env.PUBLIC_MODE || '') === '1'; }

function envConfig() {
  const e = process.env;
  const provider = String(e.LLM_PROVIDER || '').toLowerCase() === 'openai' ? 'openai' : 'claude';
  const out = { provider, claude: Object.assign({}, DEFAULTS.claude), openai: Object.assign({}, DEFAULTS.openai) };
  const p = out[provider];
  p.apiKey = String((provider === 'openai' ? e.OPENAI_API_KEY : e.ANTHROPIC_API_KEY) || '').trim();
  p.baseURL = String(e.LLM_BASE_URL || '').trim();
  if (String(e.EXTRACT_MODEL || '').trim()) p.extractModel = String(e.EXTRACT_MODEL).trim();
  if (String(e.SYNTH_MODEL || '').trim()) p.synthModel = String(e.SYNTH_MODEL).trim();
  return out;
}

function load() {
  if (isPublic()) return envConfig();
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { saved = {}; }
  return {
    provider: saved.provider === 'openai' ? 'openai' : 'claude',
    claude: normProvider(DEFAULTS.claude, saved.claude),
    openai: normProvider(DEFAULTS.openai, saved.openai)
  };
}

function save(s) {
  if (isPublic()) throw new Error('公网模式下不能修改设置');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(s, null, 2), { encoding: 'utf8', mode: 0o600 });
}

function mask(key) {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return key.slice(0, 3) + '****' + key.slice(-4);
}

// 返回给前端的版本：key 只给掩码
function publicView(s) {
  if (isPublic()) {
    // 公网模式：不返回 key 的任何片段（连掩码和是否已填写也不返回），也不返回 API 地址
    const p = s[s.provider];
    return { publicMode: true, provider: s.provider, extractModel: p.extractModel, synthModel: p.synthModel };
  }
  const one = (p) => ({ extractModel: p.extractModel, synthModel: p.synthModel, baseURL: p.baseURL, hasKey: !!p.apiKey, keyMasked: mask(p.apiKey) });
  return { provider: s.provider, claude: one(s.claude), openai: one(s.openai) };
}

// 合并前端提交的设置；apiKey 为空或等于掩码时保留原值
function merge(current, body) {
  const next = JSON.parse(JSON.stringify(current));
  if (body && (body.provider === 'claude' || body.provider === 'openai')) next.provider = body.provider;
  for (const p of ['claude', 'openai']) {
    const b = body && body[p];
    if (!b || typeof b !== 'object') continue;
    // 旧接口只传 model 时视为综合模型
    if (typeof b.model === 'string' && b.model.trim()) next[p].synthModel = b.model.trim();
    if (typeof b.synthModel === 'string' && b.synthModel.trim()) next[p].synthModel = b.synthModel.trim();
    if (typeof b.extractModel === 'string' && b.extractModel.trim()) next[p].extractModel = b.extractModel.trim();
    if (typeof b.baseURL === 'string') next[p].baseURL = b.baseURL.trim();
    if (typeof b.apiKey === 'string') {
      const k = b.apiKey.trim();
      if (k && k !== mask(current[p].apiKey)) next[p].apiKey = k;
    }
    if (b.clearKey === true) next[p].apiKey = '';
  }
  return next;
}

// 从任意文本中抹掉 key（防止错误信息里带出 key）：已知 key（含环境变量中的）整段替换；
// 另把形如 sk-xxx、Bearer xxx、x-api-key: xxx 的片段也替换掉（上游错误常回显 key 的前后几位）
// extraKeys：额外需要抹掉的 key（如访客 key，只在内存中，AC-33）
function scrub(text, s, extraKeys) {
  let out = String(text == null ? '' : text);
  const st = s || load();
  const keys = [st.claude.apiKey, st.openai.apiKey, process.env.ANTHROPIC_API_KEY, process.env.OPENAI_API_KEY].concat(extraKeys || [])
    .map((k) => String(k || '').trim()).filter((k) => k.length >= 6).sort((a, b) => b.length - a.length);
  for (const k of keys) out = out.split(k).join('****');
  out = out.replace(/\bsk-[A-Za-z0-9_\-*.]{2,}/g, '****');
  out = out.replace(/\b(Bearer|x-api-key:?|api[_-]?key[=:])\s*[^\s,;"'}]+/gi, '$1 ****');
  return out;
}

// ---------- 公网模式的访客配置（AC-33 v0.6 改写） ----------
// 访客配置只来自本次请求体（访客浏览器 localStorage），这里只做校验与合成，不写盘、不记日志
const MSG_GUEST_NEED_KEY = '你修改了 API 地址或服务商，必须同时填写你自己的 API key；作者提供的 key 只会发往作者指定的地址';
function normURL(u) { return String(u || '').trim().replace(/\/+$/, ''); }
function str(v, max) { return typeof v === 'string' ? v.trim().slice(0, max) : ''; }

// 返回 { cfg } 或 { error }；cfg = { provider, apiKey, baseURL, extractModel, synthModel, guest }
// input 缺省或全空时使用作者配置（环境变量）
function resolveGuest(input) {
  const author = envConfig();
  const ap = author.provider;
  const authorCfg = Object.assign({ provider: ap, guest: false }, author[ap]);
  const g = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const provider = g.provider === 'claude' || g.provider === 'openai' ? g.provider : '';
  const apiKey = str(g.apiKey, 500);
  const baseURL = str(g.baseURL, 500);
  const extractModel = str(g.extractModel, 100);
  const synthModel = str(g.synthModel, 100);
  if (!apiKey) {
    // 没填访客 key：只能用作者配置；改了服务商或 API 地址则拒绝（作者 key 只发往环境变量指定的地址）
    if ((provider && provider !== ap) || (baseURL && normURL(baseURL) !== normURL(authorCfg.baseURL))) return { error: MSG_GUEST_NEED_KEY };
    return { cfg: authorCfg }; // 访客模型名只在使用访客自己的 key 时生效
  }
  if (baseURL && !/^https?:\/\/[^\s/]+/i.test(baseURL)) return { error: 'API 地址格式不正确，应以 http:// 或 https:// 开头' };
  const p = provider || ap;
  return { cfg: { provider: p, apiKey, baseURL, extractModel: extractModel || DEFAULTS[p].extractModel, synthModel: synthModel || DEFAULTS[p].synthModel, guest: true } };
}

module.exports = { load, save, publicView, merge, scrub, isPublic, resolveGuest, MSG_GUEST_NEED_KEY, DATA_DIR, DEFAULTS };

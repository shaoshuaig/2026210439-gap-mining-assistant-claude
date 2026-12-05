// 设置（服务商、key、抽取模型、综合模型、API 地址）只保存在本机 data/settings.json，key 不返回明文
// 向后兼容（AC-25）：旧版 settings.json 中只有一个 model 时，把它当作综合模型，抽取模型用默认值
const fs = require('fs');
const path = require('path');
const net = require('net');
const dns = require('dns').promises;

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
  // 再抹掉 key 的任意 ≥8 字符连续片段（上游可能只回显 key 的一段且不带 sk- 前缀，S1）：
  // 收集全部 key 的 8 字符子串，文本中命中的位置全部标记，连续标记段替换为 ****
  const grams = new Set();
  for (const k of keys) for (let i = 0; i + 8 <= k.length; i++) grams.add(k.slice(i, i + 8));
  if (grams.size && out.length >= 8) {
    const hit = new Uint8Array(out.length);
    let any = false;
    for (let i = 0; i + 8 <= out.length; i++) if (grams.has(out.slice(i, i + 8))) { hit.fill(1, i, i + 8); any = true; }
    if (any) {
      let res = '';
      for (let i = 0; i < out.length;) {
        if (!hit[i]) { res += out[i++]; continue; }
        while (i < out.length && hit[i]) i++;
        res += '****';
      }
      out = res;
    }
  }
  out = out.replace(/\bsk-[A-Za-z0-9_\-*.]{2,}/g, '****');
  out = out.replace(/\b(Bearer|x-api-key:?|api[_-]?key[=:])\s*[^\s,;"'}]+/gi, '$1 ****');
  return out;
}

// ---------- 公网模式的访客配置（AC-33 v0.6 改写） ----------
// 访客配置只来自本次请求体（访客浏览器 localStorage），这里只做校验与合成，不写盘、不记日志
const MSG_GUEST_NEED_KEY = '你修改了 API 地址或服务商，必须同时填写你自己的 API key；作者提供的 key 只会发往作者指定的地址';
const MSG_GUEST_HTTPS = 'API 地址必须以 https:// 开头';
const MSG_GUEST_PRIVATE = 'API 地址不可用：它指向本机或内网地址（如 localhost、127.x、10.x、172.16-31.x、192.168.x、169.254.x），已拒绝';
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
  if (baseURL && !/^https:\/\/[^\s/]+/i.test(baseURL)) return { error: MSG_GUEST_HTTPS };
  const p = provider || ap;
  return { cfg: { provider: p, apiKey, baseURL, extractModel: extractModel || DEFAULTS[p].extractModel, synthModel: synthModel || DEFAULTS[p].synthModel, guest: true } };
}

// 防 SSRF：访客 API 地址必须是 https，且 DNS 解析结果不能落在本机或内网地址段
// 把 IPv6 展开为 8 个 16 位整数（含末尾点分 IPv4 的写法）；失败返回 null
function v6Groups(a) {
  let s = a;
  const m4 = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m4) { const q = m4[2].split('.').map(Number); s = m4[1] + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16); }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  const g = head.concat(Array(Math.max(0, fill)).fill('0'), tail).map((x) => parseInt(x, 16));
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : null;
}
function isBlockedIP(ip) {
  let a = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv6(a)) {
    // IPv4 映射（::ffff:a.b.c.d，含十六进制写法）或 IPv4 兼容（::a.b.c.d）地址按 IPv4 判断
    const g = v6Groups(a);
    if (!g) return true;
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0) && !(g[5] === 0 && g[6] === 0)) {
      a = [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
    }
  }
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    return a === '0.0.0.0' || x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  if (net.isIPv6(a)) {
    if (a === '::1' || a === '::') return true;
    const first = parseInt(a.split(':')[0] || '0', 16);
    return (first & 0xfe00) === 0xfc00; // fc00::/7
  }
  return true; // 无法识别的地址一律拒绝
}
// 返回错误信息或 null；只校验访客配置中填写的 API 地址
async function checkGuestURL(cfg) {
  if (!cfg || !cfg.guest || !cfg.baseURL) return null;
  let u;
  try { u = new URL(cfg.baseURL); } catch (_) { return MSG_GUEST_HTTPS; }
  if (u.protocol !== 'https:') return MSG_GUEST_HTTPS;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return MSG_GUEST_PRIVATE;
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); }
  catch (_) { return 'API 地址无法解析（找不到这个域名），请检查后重试'; }
  if (!addrs.length || addrs.some((r) => isBlockedIP(r.address))) return MSG_GUEST_PRIVATE;
  return null;
}

module.exports = { load, save, publicView, merge, scrub, isPublic, resolveGuest, checkGuestURL, isBlockedIP, MSG_GUEST_NEED_KEY, DATA_DIR, DEFAULTS };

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

function load() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { saved = {}; }
  return {
    provider: saved.provider === 'openai' ? 'openai' : 'claude',
    claude: normProvider(DEFAULTS.claude, saved.claude),
    openai: normProvider(DEFAULTS.openai, saved.openai)
  };
}

function save(s) {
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

// 从任意文本中抹掉 key（防止错误信息里带出 key）
function scrub(text, s) {
  let out = String(text == null ? '' : text);
  const st = s || load();
  for (const k of [st.claude.apiKey, st.openai.apiKey]) {
    if (k && k.length >= 6) out = out.split(k).join('****');
  }
  return out;
}

module.exports = { load, save, publicView, merge, scrub, DATA_DIR, DEFAULTS };

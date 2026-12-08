const storageKey = 'storyAssistant.apiPresets';
const hostRoute = '/api/backends/chat-completions';

const field = value => typeof value === 'string' ? value.trim() : '';
const tokenFields = new Set(['max_tokens','max_completion_tokens']);

export function apiBase(value) {
  let url;
  try { url = new URL(field(value)); } catch { throw Error('请填写完整的 OpenAI 兼容接口地址。'); }
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw Error('接口地址需要 HTTP 或 HTTPS，密钥请填写在单独的输入框。');
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/i, '');
  return url.origin + (path || '/v1');
}

export function readApiPresets(storage = globalThis.localStorage) {
  try {
    const entries = JSON.parse(storage?.getItem(storageKey) || '[]');
    if (!Array.isArray(entries)) return [];
    return entries.filter(item => item && typeof item.id === 'string' && typeof item.base === 'string'
      && typeof item.name === 'string' && typeof item.model === 'string' && typeof item.key === 'string');
  } catch { return []; }
}

export function saveApiPreset(values, id, storage = globalThis.localStorage) {
  const name = field(values.name), model = field(values.model);
  if (!name || !model) throw Error('请填写预设名称和模型 ID。');
  const entries = readApiPresets(storage);
  const existing = entries.find(item => item.id === id);
  const base = apiBase(values.base);
  const entered = field(values.key);
  if (existing?.key && existing.base !== base && !entered && !values.clearKey) {
    throw Error('接口地址已更改，请重新填写这个地址的密钥，或先清除原密钥。');
  }
  const preset = {
    id:existing?.id || [...globalThis.crypto.getRandomValues(new Uint32Array(2))].map(n => n.toString(36)).join('-'),
    name, base, model, key:values.clearKey ? '' : (entered || existing?.key || ''), direct:values.direct === true,
    tokenField:tokenFields.has(values.tokenField) ? values.tokenField : '',
  };
  storage.setItem(storageKey, JSON.stringify(existing ? entries.map(item => item.id === id ? preset : item) : [...entries, preset]));
  return preset;
}

export function removeApiPreset(id, storage = globalThis.localStorage) {
  storage.setItem(storageKey, JSON.stringify(readApiPresets(storage).filter(item => item.id !== id)));
}

export function apiPreset(id) {
  const preset = readApiPresets().find(item => item.id === id);
  if (!preset) throw Error('所选自定义 API 预设已删除或在本机不可用，请重新选择。');
  return preset;
}

async function apiRequest(ctx, preset, operation, body, signal, send) {
  const base = apiBase(preset.base);
  const key = field(preset.key);
  const models = operation === 'status';
  const direct = preset.direct === true;
  if (!direct && typeof ctx?.getRequestHeaders !== 'function') throw Error('当前酒馆无法转发此请求，可在预设改用浏览器直连。');
  const headers = new Headers(direct ? undefined : ctx.getRequestHeaders());
  if (direct && key) headers.set('Authorization','Bearer ' + key);
  if (!direct || !models) headers.set('Content-Type','application/json');
  const url = direct ? base + (models ? '/models' : '/chat/completions') : hostRoute + '/' + operation;
  const payload = direct ? body : {...body, chat_completion_source:'openai', reverse_proxy:base, proxy_password:key};
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort',abort,{once:true});
  const timeout = setTimeout(() => controller.abort(Error('API 请求超时，可手动重试。')),models ? 20000 : 180000);
  try {
    let response;
    try {
      response = await send(url, {
        method:direct && models ? 'GET' : 'POST',
        headers,
        ...(direct && models ? {} : {body:JSON.stringify(payload)}),
        signal:controller.signal,
        redirect:'error',
        credentials:direct ? 'omit' : 'same-origin',
      });
    } catch {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw Error(direct ? '浏览器无法连接此 API。可试用酒馆转发，或检查地址和跨域设置。' : '无法连接酒馆的转发接口。');
    }
    let result;
    try { result = await response.json(); } catch {
      if (controller.signal.aborted) throw controller.signal.reason;
      throw Error('API 返回的不是 JSON（HTTP ' + response.status + '）。');
    }
    if (controller.signal.aborted) throw controller.signal.reason;
    if (!response.ok || result?.error) {
      const error = result?.error;
      const detail = field(error?.message || (typeof error === 'string' ? error : result?.message));
      const safeDetail = (key ? detail.split(key).join('••••') : detail).slice(0,240);
      const http = response.ok ? '' : '（HTTP ' + response.status + '）';
      throw Error('API 请求失败' + http + (safeDetail ? '：' + safeDetail : '。'));
    }
    return result;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort',abort);
  }
}

export async function listApiModels(ctx, preset, signal, send = globalThis.fetch) {
  const result = await apiRequest(ctx,preset,'status',{},signal,send);
  const items = Array.isArray(result?.data) ? result.data : Array.isArray(result?.models) ? result.models : [];
  const ids = [...new Set(items.map(item => field(typeof item === 'string' ? item : item?.id)).filter(Boolean))];
  if (!ids.length) throw Error('接口没有返回模型列表，可以手动填写模型 ID。');
  return ids.sort((a,b) => a.localeCompare(b));
}

export async function apiCompletion(ctx, preset, messages, limit, signal, send = globalThis.fetch) {
  const host = new URL(apiBase(preset.base)).hostname;
  const tokenField = tokenFields.has(preset.tokenField) ? preset.tokenField
    : host === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
  const result = await apiRequest(ctx,preset,'generate',{
    model:preset.model, messages, stream:false, [tokenField]:limit,
  },signal,send);
  const choice = result?.choices?.[0];
  const content = choice?.message?.content ?? choice?.text;
  const output = Array.isArray(content) ? content.map(part => field(typeof part === 'string' ? part : part?.text)).join('\n') : field(content);
  if (choice?.finish_reason === 'length' || choice?.finish_reason === 'MAX_TOKENS') throw Error('MAX_TOKENS：模型输出被截断。');
  if (!output) throw Error('API 没有返回可用文字。');
  return output;
}

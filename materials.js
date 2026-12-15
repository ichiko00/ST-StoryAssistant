export const budgets = [['small','精简',2000],['standard','标准',4000],['full','完整',8000],['custom','自定义',0]];
export const sourceLabels = {
  card:'角色卡设定', persona:'我的人设', memory:'聊天记忆', history:'近期正文与开场白', activated:'正文已触发的世界书',
};

export function normalizeReferences(raw) {
  const sources = Object.fromEntries(Object.keys(sourceLabels).map(name => [name,raw?.[name] !== false]));
  const mode = budgets.some(([key]) => key === raw?.mode) ? raw.mode : 'standard';
  const number = Number(raw?.custom);
  const custom = Number.isInteger(number) ? Math.min(32000,Math.max(500,number)) : 4000;
  const chosen = new Map();
  for (const item of Array.isArray(raw?.selected) ? raw.selected : []) {
    if (typeof item?.book !== 'string' || !item.book || typeof item.id !== 'string' || !item.id) continue;
    chosen.set(JSON.stringify([item.book,item.id]),{book:item.book,id:item.id});
  }
  return {...sources,mode,custom,selected:[...chosen.values()]};
}

export function referenceLimit(settings) {
  return budgets.find(([name]) => name === settings.mode)?.[2] || settings.custom;
}

// A local estimate avoids tokenizer requests and is independent of the active model.
export function estimateTokens(text) {
  let units = 0;
  for (const char of text) units += char.charCodeAt(0) < 128 ? 1 : 4;
  return Math.ceil(units / 4);
}

function crop(text,budget) {
  let units = 0, end = 0;
  for (const char of text) {
    if (char === '"' || char === '\\') units += 2;
    else if (char.charCodeAt(0) < 32) units += JSON.stringify(char).length - 2;
    else units += char.charCodeAt(0) < 128 ? 1 : 4;
    if (units > budget * 4) break;
    end += char.length;
  }
  return text.slice(0,end);
}

export function budgetStory(story, limit, entries) {
  const lore = [...new Set(entries.filter(Boolean))];
  if (lore.length) story.worldInfo = lore;
  const cost = () => estimateTokens(JSON.stringify(story));
  if (cost() <= limit) return story;

  // Divide space between sources, redistributing unused shares from short fields.
  const parts = [];
  function collect(object, key, weight) {
    if (!object[key]) return;
    const text = object[key];
    parts.push({object,key,text,weight,cost:estimateTokens(JSON.stringify(text).slice(1,-1))});
    object[key] = '';
  }
  for (const key of ['player','character','description','personality','scenario','persona','summary','opening']) {
    collect(story,key,key === 'summary' || key === 'description' ? 2 : 1);
  }
  for (const message of story.recent) {
    collect(message,'speaker',0.5);
    collect(message,'text',message === story.recent.at(-1) ? 3 : 1);
  }
  // Favor the first entries (manual selections) over a long list of tiny fragments.
  lore.length = Math.min(lore.length,Math.max(1,Math.floor(limit / 60)));
  for (let i = 0; i < lore.length; i++) collect(lore,i,3 / lore.length);
  let left = Math.max(0,limit - cost());
  let weight = parts.reduce((n,part) => n + part.weight,0);
  parts.sort((a,b) => a.cost/a.weight - b.cost/b.weight);
  for (const part of parts) {
    const share = Math.min(part.cost, Math.floor(left * part.weight / weight));
    part.object[part.key] = crop(part.text,share);
    left -= share;
    weight -= part.weight;
  }
  story.recent = story.recent.filter(item => item.text);
  if (lore.length) story.worldInfo = lore.filter(Boolean);
  return story;
}

function entryList(book, data) {
  const entries = data?.entries ?? data?.data?.entries;
  if (!entries || typeof entries !== 'object') throw Error('读不到世界书「' + book + '」，请重新选择。');
  return Object.entries(entries).flatMap(([key,entry]) => {
    if (!entry || entry.disable || entry.enabled === false || typeof entry.content !== 'string' || !entry.content.trim()) return [];
    const id = String(entry.uid ?? entry.id ?? key);
    const label = entry.comment || entry.name || entry.key?.[0] || entry.keys?.[0] || '条目 ' + id;
    return [{book,id,label:String(label),content:entry.content}];
  });
}

export function captureActivated(entries) {
  const active = Array.isArray(entries) ? entries : entries?.entries;
  if (!Array.isArray(active)) return [];
  const result = [];
  let remaining = 64000;
  for (const entry of active) {
    if (!remaining || result.length >= 150) break;
    if (entry?.disable || entry?.enabled === false || typeof entry?.content !== 'string') continue;
    const content = entry.content.trim().slice(0,remaining);
    if (!content) continue;
    result.push({book:entry.world || entry.book || '',id:String(entry.uid ?? entry.id ?? ''),content});
    remaining -= content.length;
  }
  return result;
}

async function worldRequest(ctx, action, params) {
  if (!ctx.getRequestHeaders) throw Error('当前酒馆没有提供世界书读取接口。');
  const response = await fetch('/api/worldinfo/' + action,{
    method:'POST', headers:ctx.getRequestHeaders(),body:JSON.stringify(params),
  });
  if (!response.ok) throw Error('酒馆读取世界书失败，请重试。');
  return response.json();
}

export async function bookNames(ctx) {
  const linked = [ctx.characters?.[ctx.characterId]?.data?.extensions?.world,
    ctx.chatMetadata?.world_info,ctx.powerUserSettings?.persona_description_lorebook];
  let data = await ctx.getWorldInfoNames?.();
  if (!Array.isArray(data) || !data.length) {
    try {
      const list = await worldRequest(ctx,'list',{});
      data = list?.world_names || list?.worlds || list?.files || list?.data || list;
    } catch (error) {
      if (!linked.some(Boolean)) throw error;
    }
  }
  const names = Array.isArray(data) ? data.map(item => typeof item === 'string' ? item : item?.file_id || item?.name) : [];
  return [...new Set([...linked,...names].filter(name => typeof name === 'string' && name.trim()))];
}

export async function loadBook(ctx, book) {
  const data = ctx.loadWorldInfo ? await ctx.loadWorldInfo(book) : await worldRequest(ctx,'get',{name:book});
  return entryList(book,data);
}

export async function loadSelected(ctx, selected, signal, books = new Map()) {
  for (const {book} of selected) {
    if (signal?.aborted) throw signal.reason;
    if (books.has(book)) continue;
    const entries = await loadBook(ctx,book);
    books.set(book,new Map(entries.map(entry => [entry.id,entry])));
  }
  return selected.map(({book,id}) => {
    const entry = books.get(book).get(id);
    if (!entry) throw Error('「' + book + '」有已删除或停用的条目，请在剧情参考资料中重新选择。');
    return entry;
  });
}

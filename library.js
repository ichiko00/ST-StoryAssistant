import {readState} from './story.js';

const libraryKey = 'storyAssistantLibrary';

export function libraryScope(ctx) {
  if (ctx?.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '') {
    return 'group:' + ctx.groupId;
  }
  const avatar = ctx?.characters?.[ctx.characterId]?.avatar;
  return typeof avatar === 'string' && avatar ? 'character:' + avatar : null;
}

export function getLibrary(ctx) {
  const scope = libraryScope(ctx);
  const stored = scope && ctx.extensionSettings?.[libraryKey]?.[scope];
  return Array.isArray(stored) ? stored.filter(item => item && typeof item.id === 'string' && item.plan?.stages?.length) : [];
}

export async function writeLibrary(ctx, scripts) {
  const scope = libraryScope(ctx);
  if (!scope || !ctx.extensionSettings || typeof ctx.saveSettingsDebounced !== 'function') {
    throw Error('当前无法写入角色剧本库。请先打开角色或群聊。');
  }
  const previous = ctx.extensionSettings[libraryKey];
  const shelves = {...previous};
  if (scripts.length) shelves[scope] = scripts;
  else delete shelves[scope];
  ctx.extensionSettings[libraryKey] = shelves;
  try {
    await ctx.saveSettingsDebounced();
  } catch {
    if (ctx.extensionSettings[libraryKey] === shelves) ctx.extensionSettings[libraryKey] = previous;
    throw Error('剧本库保存失败，请重试。');
  }
}

export function archiveScript(scripts, state, now = Date.now()) {
  const {plan, stage} = readState(state);
  if (!plan) throw Error('请先生成主线，再收藏到剧本库。');
  const duplicate = scripts.find(item => item.stage === stage && JSON.stringify(item.plan) === JSON.stringify(plan));
  if (duplicate) return {scripts, item:duplicate, added:false};
  const date = new Intl.DateTimeFormat('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(now);
  let n = 0;
  while (scripts.some(item => item.id === now + '-' + n)) n++;
  const item = {id:now + '-' + n, name:'剧本 · ' + date, plan, stage, savedAt:now};
  return {scripts:[item, ...scripts], item, added:true};
}

export function loadScript(state, script, resume = false) {
  const {plan, stage} = readState({plan:script.plan, stage:script.stage});
  if (!plan) throw Error('这份剧本缺少有效的大纲。');
  const previous = state.plan ? {plan:state.plan, stage:state.stage, enabled:state.enabled} : state.previous;
  return {...state, plan, stage:resume ? stage : 0, enabled:false, previous};
}

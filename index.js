import {dimensions, sceneIdeas, templates, templateById, templateValues} from './templates.js';
import {applyPlan, buildRequest, defaultOutputLimit, describePlanError, getStoryContext, metadataKey, outputLimits, parsePlan, promptKey, readState, restorePrevious, stagePrompt, storyTypes, timelineLabel, timelines} from './story.js';

import {archiveScript, getLibrary, libraryScope, loadScript, writeLibrary} from './library.js';
import {extractSentMemory} from './context-memory.js';
import {chapterProgress, replyHash, replySource, restartProgress, stripChapterMarkers} from './chapter-progress.js';
import {chapterCheckMessages, readChapterDecision} from './chapter-check.js';
import {apiCompletion, apiPreset, readApiPresets} from './openai-api.js';
import {mountApiSettings} from './api-settings.js';

const context = () => globalThis.SillyTavern?.getContext?.();
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const themeKey = 'storyAssistant.colorTheme';
const themeIcon = {
  light:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
  dark:'<path d="M20.5 15A8.7 8.7 0 0 1 9 3.5 8.8 8.8 0 1 0 20.5 15Z"/>',
};
let themePreference;
const eye = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';

let enabled = false, timer, mountTimer, dialog, owner, job, status = null, reveal = 'none';
const removers = [], launchers = [];
const registeredFormatters = new WeakSet();
let libraryOpen = false, libraryItem = '', libraryReveal = false, libraryDelete = false;
let requestOwner = null, memorySnapshot = null, chapterTurn = null, closeApiView = null;
const chapterChecks = new Set();

function currentChat() {
  const ctx = context(), id = ctx?.getCurrentChatId?.() ?? ctx?.chatId;
  return id !== null && id !== undefined && id !== '' && ctx.chatMetadata && Array.isArray(ctx.chat)
    ? {ctx, id, metadata:ctx.chatMetadata, chat:ctx.chat} : null;
}

function sameChat(a, b = currentChat()) {
  return !!a && !!b && a.id === b.id && a.metadata === b.metadata && a.chat === b.chat;
}

function save(target, state) {
  const now = currentChat();
  if (!sameChat(target, now)) throw Error('聊天已切换，本次改动未应用。');
  const saveMetadata = now.ctx.saveMetadata || now.ctx.saveMetadataDebounced;
  if (typeof saveMetadata !== 'function') throw Error('当前酒馆版本无法保存聊天元数据。');
  now.metadata[metadataKey] = state;
  Promise.resolve(saveMetadata.call(now.ctx)).catch(() => {
    if (sameChat(now)) feedback('写入聊天存档失败，请检查酒馆存储。', true);
  });
}

function feedback(text, error = false) {
  status = {text, error};
  const node = dialog?.querySelector('.sa-status');
  if (node) {
    node.textContent = text;
    node.classList.toggle('sa-error', error);
  }
}

function chapterState(target) {
  const state = readState(target?.metadata[metadataKey]);
  return target ? chapterProgress(state, target.chat) : state;
}

function setPrompt(value = '') {
  context()?.setExtensionPrompt?.(promptKey, value, value ? 1 : -1, 0, false, 0);
}

function onGeneration(type, _options, dryRun) {
  const chat = currentChat();
  const isStory = storyTypes.has(type) || type === undefined;
  if (!dryRun) requestOwner = isStory ? chat : null;
  if (!enabled || !chat || !isStory || dryRun) {
    setPrompt();
    return;
  }
  let state = readState(chat.metadata[metadataKey]);
  if (state.enabled && state.plan && !state.progressKey) {
    try {
      const updated = restartProgress(state);
      save(chat, updated);
      state = updated;
    } catch (error) { feedback(error.message,true); }
  }
  const progress = chapterProgress(state, chat.chat, type);
  const checkId = state.draft.checkPresetId;
  const last = chat.chat.at(-1);
  const replacing = ['regenerate','swipe','continue'].includes(type) && last && !last.is_user && !last.is_system;
  const firstFloor = chat.chat.length - Number(Boolean(replacing));
  chapterTurn = state.enabled && state.progressKey && progress.plan && !progress.completed && checkId ? {
    chat, checkId, firstFloor, stage:progress.stage, planKey:state.progressKey,
    previous:replacing ? last.mes : null,
  } : null;
  setPrompt(stagePrompt(progress, {inlineCheck:!checkId}));
}

function captureMemory(data) {
  const now = currentChat();
  if (!sameChat(requestOwner, now)) return;
  memorySnapshot = {owner:now, summary:extractSentMemory(data, now.ctx.extensionPrompts)};
}

function finishStoryRequest() {
  requestOwner = null;
  setPrompt();
  refreshChapterIndicator();
}

function cancelChapterChecks() {
  chapterTurn = null;
  for (const controller of chapterChecks) controller.abort();
  chapterChecks.clear();
}

async function checkStoryReply(floor) {
  const turn = chapterTurn;
  if (!turn || !sameChat(turn.chat)) return;
  const {chat, planKey, checkId, stage, firstFloor, previous} = turn;
  const reply = chat.chat[floor];
  if (floor < firstFloor || !reply || reply.is_user || reply.is_system || !reply.mes?.trim() || (floor === firstFloor && reply.mes === previous)) return;
  chapterTurn = null;
  const state = readState(chat.metadata[metadataKey]);
  if (!state.enabled || state.progressKey !== planKey || state.draft.checkPresetId !== checkId) return;
  const current = chapterProgress(state, chat.chat.slice(0,floor));
  if (current.stage !== stage || current.completed) return;
  const source = replySource(reply,floor), hash = replyHash(reply.mes);
  if (state.verified.some(item => item.stage === stage && item.source === source && item.hash === hash)) return;
  const messages = chapterCheckMessages(current,chat.chat,floor);
  if (!messages) return;
  const controller = new AbortController();
  chapterChecks.add(controller);
  try {
    const output = await apiCompletion(chat.ctx,apiPreset(checkId),messages,1024,controller.signal);
    if (!readChapterDecision(output) || controller.signal.aborted || !sameChat(chat)) return;
    const latest = readState(chat.metadata[metadataKey]), selected = chat.chat[floor];
    if (!latest.enabled || latest.progressKey !== planKey || latest.draft.checkPresetId !== checkId
      || selected?.is_user || selected?.is_system || typeof selected?.mes !== 'string' || replyHash(selected.mes) !== hash
      || replySource(selected,floor) !== source) return;
    const beforeReply = chapterProgress(latest,chat.chat.slice(0,floor));
    if (beforeReply.stage !== stage || beforeReply.completed) return;
    save(chat,{...latest,verified:[...latest.verified,{stage,source,hash}]});
    refreshChapterIndicator();
  } catch (error) {
    if (!controller.signal.aborted && sameChat(chat)) feedback('剧本核对失败：' + error.message,true);
  } finally {
    chapterChecks.delete(controller);
  }
}

function historyChanged() {
  memorySnapshot = null;
  refreshChapterIndicator();
}

function clearStoryMemory() {
  requestOwner = null;
  memorySnapshot = null;
}

function profiles(ctx) {
  try { return ctx.ConnectionManagerRequestService?.getSupportedProfiles?.() || []; }
  catch { return []; }
}

async function requestPlan(ctx, draft, payload, signal) {
  const messages = [{role:'system',content:payload.system},{role:'user',content:payload.input}];
  if (draft.profileId.startsWith('api:')) {
    return apiCompletion(ctx,apiPreset(draft.profileId.slice(4)),messages,draft.outputLimit,signal);
  }
  if (draft.profileId) {
    const manager = ctx.ConnectionManagerRequestService;
    if (!profiles(ctx).some(p => p.id === draft.profileId)) throw Error('所选连接已不可用，请重新选择。');
    const prompt = manager.constructPrompt?.(messages, draft.profileId) ?? messages;
    const reply = await manager.sendRequest(draft.profileId, prompt, draft.outputLimit, {stream:false, signal});
    return typeof reply === 'string' ? reply : reply?.content ?? reply?.choices?.[0]?.message?.content;
  }
  if (!ctx.generateRaw) throw Error('当前酒馆版本没有提供后台生成接口。');
  return ctx.generateRaw({prompt:payload.input, systemPrompt:payload.system, responseLength:draft.outputLimit, trimNames:false, signal});
}

async function generate(revise) {
  if (job || !sameChat(owner)) return;
  const target = owner, state = chapterState(target);
  if (revise && !state.plan) return;
  const sentMemory = sameChat(memorySnapshot?.owner, target) ? memorySnapshot.summary : '';
  const story = getStoryContext(target.ctx, sentMemory);
  const payload = buildRequest(story, state.draft, revise ? state : null);
  const task = {controller:new AbortController(), target};
  job = task;
  const contextNote = story.recent.length ? '近期正文 ' + story.recent.length + ' 条' : story.opening ? '开场白' : '角色设定';
  const inputLength = payload.system.length + payload.input.length;
  status = {text:(revise ? '正在调整后续章节' : '正在生成隐藏大纲') + '… 已读取：' + contextNote + (story.summary ? (sentMemory ? '、正文已发送的记忆' : '、本聊天保存的摘要') : '') + '。请求约 ' + inputLength + ' 字符。'};
  render();
  try {
    const answer = await requestPlan(target.ctx, state.draft, payload, task.controller.signal);
    if (job !== task || !sameChat(target)) return;
    const latest = chapterState(target);
    if (revise && (latest.stage !== state.stage || latest.progressKey !== state.progressKey)) {
      throw Error('正文进度已变化，原主线已保留。请按新进度重新调整。');
    }
    const updated = restartProgress(applyPlan(latest, parsePlan(answer, payload.expectedChapters, payload.timeline), revise));
    save(target, updated);
    reveal = 'none';
    status = {text:revise ? '后续章节已调整。可以恢复上一版。' : updated.enabled ? '新主线已保存，将用于下一次正文生成。' : '大纲已保存。启用主线后，会在你下一次生成正文时生效。'};
  } catch (error) {
    if (job === task && sameChat(target) && !task.controller.signal.aborted) {
      status = {text:describePlanError(error, state.draft.outputLimit),error:true};
    }
  } finally {
    if (job === task) {
      job = null;
      if (dialog?.open && sameChat(target)) render();
    }
  }
}

function cancelJob() {
  const task = job;
  job = null;
  task?.controller.abort();
}

function draftFromForm(form) {
  return {
    template:form.elements.template.value,
    values:Object.fromEntries(dimensions.map(([key]) => [key, Number(form.elements[key].value)])),
    scenes:[...form.querySelectorAll('input[name="scenes"]:checked')].map(input => input.value),
    outputLimit:Number(form.elements.outputLimit.value),
    timeline:form.elements.timeline.value,
    ...Object.fromEntries(['request','must','avoid','ending','profileId','checkPresetId'].map(key => [key, form.elements[key].value])),
  };
}

function saveDraft(form) {
  if (job || !sameChat(owner)) return;
  const state = readState(owner.metadata[metadataKey]), draft = draftFromForm(form);
  if (Object.keys(draft).some(k => JSON.stringify(draft[k]) !== JSON.stringify(state.draft[k]))) save(owner, {...state,draft});
}

function planPreview(plan, stage, mode) {
  if (mode === 'none') return '<div class="sa-redacted" aria-hidden="true"><i></i><i></i><i></i></div>';
  const detail = item => '<dl class="sa-stage-data">' + [
    ['剧情时间',item.period],['目标',item.goal],['可用推进',item.opportunity],['备选走向',item.alternative],['完成条件',item.doneWhen],
    ['隐藏信息',mode === 'all' ? item.spoiler : ''],['可揭晓时机',mode === 'all' ? item.revealWhen : ''],
  ].filter(([, value]) => value).map(([label,value]) => '<dt>' + label + '</dt><dd>' + escape(value) + '</dd>').join('') + '</dl>';
  return mode === 'all'
    ? '<h3>' + escape(plan.title) + '</h3><p>' + escape(plan.arc) + '</p>' + plan.stages.map((item,i) =>
      '<details ' + (i === stage ? 'open' : '') + '><summary>第 ' + (i + 1) + ' 章 · ' + escape(item.title) + '</summary>' + detail(item) + '</details>').join('')
    : '<h3>当前章节提示</h3>' + detail(plan.stages[stage]);
}

function outline(state, canArchive) {
  const {plan, stage, completed} = state;
  if (!plan) return '<p class="sa-empty">还没有主线。选好模板，就可以生成大纲。</p>';
  const expanded = reveal !== 'none';
  return `<section class="sa-plan" aria-label="当前主线" data-chapter-progress="${stage}:${Boolean(completed)}">
    <div class="sa-plan-top">
      <div><div class="sa-caption">当前主线${plan.timeline ? ' · ' + timelineLabel(plan.timeline) : ''}</div><strong aria-live="polite">第 ${stage + 1} / ${plan.stages.length} 章${completed ? ' · 已完结' : ''}</strong></div>
      <button type="button" class="sa-icon-label" data-action="eye" aria-expanded="${expanded}">${eye}${expanded ? '收起剧透' : '查看当前章节'}</button>
    </div>
    <div class="sa-plan-copy">${planPreview(plan, stage, reveal)}</div>
    <div class="sa-row">
      ${reveal === 'stage' ? '<button type="button" data-action="all">查看完整大纲 · 含剧透</button>' : ''}
      ${canArchive ? '<button type="button" data-action="archive"' + (job ? ' disabled' : '') + '>收藏剧本</button>' : ''}
      <button type="button" data-action="prev" ${!stage || job ? 'disabled' : ''}>上一章</button>
      <button type="button" data-action="next" ${job || completed ? 'disabled' : ''}>${stage + 1 === plan.stages.length ? '结束主线' : '下一章'}</button>
    </div>
  </section>`;
}

function refreshChapterIndicator() {
  if (!dialog?.open || libraryOpen || closeApiView || !sameChat(owner)) return;
  const section = dialog.querySelector('[data-chapter-progress]');
  if (!section) return;
  const state = chapterState(owner);
  if (section.dataset.chapterProgress !== state.stage + ':' + Boolean(state.completed)) {
    section.outerHTML = outline(state, libraryScope(owner.ctx));
  }
}

function draftForm(state, ctx, canArchive) {
  const draft = state.draft, [, , premise] = templateById(draft.template);
  const presets = readApiPresets();
  const connections = [...profiles(ctx), ...presets.map(p => ({id:'api:' + p.id,name:p.name + ' · ' + p.model}))];
  const missing = draft.profileId && !connections.some(p => p.id === draft.profileId);
  const missingCheck = draft.checkPresetId && !presets.some(p => p.id === draft.checkPresetId);
  const fields = [['must','必有桥段',240],['avoid','避雷',240],['ending','结局偏好',120]];
  return `<form class="sa-form">
    <fieldset class="sa-models" aria-labelledby="sa-model-title" ${job ? 'disabled' : ''}>
      <div class="sa-models-top">
        <h3 id="sa-model-title">模型连接</h3>
        <button type="button" data-action="api-settings">管理 API 预设</button>
      </div>
      <div class="sa-models-fields">
        <label class="sa-field"><span>生成剧本</span>
          <select name="profileId"><option value="">酒馆主 API（当前连接）</option>
          ${connections.map(p => `<option value="${escape(p.id)}" ${p.id === draft.profileId ? 'selected' : ''}>${escape(p.name)}</option>`).join('')}
          ${missing ? `<option selected value="${escape(draft.profileId)}">原连接不可用，请重新选择</option>` : ''}</select>
        </label>
        <label class="sa-field"><span>每轮剧本核对</span>
          <select name="checkPresetId" aria-describedby="sa-check-note"><option value="">酒馆主 API（随正文核对）</option>
          ${presets.map(p => `<option value="${escape(p.id)}" ${p.id === draft.checkPresetId ? 'selected' : ''}>${escape(p.name + ' · ' + p.model)}</option>`).join('')}
          ${missingCheck ? `<option selected value="${escape(draft.checkPresetId)}">原预设不可用，请重新选择</option>` : ''}</select>
        </label>
      </div>
      <p class="sa-hint" id="sa-check-note">随正文核对不增加请求。启用主线后，自定义核对每条正文最多额外请求一次。</p>
    </fieldset>
    ${outline(state, canArchive)}
    <fieldset ${job ? 'disabled' : ''}>
    <label class="sa-field"><span>剧情模板</span>
      <select name="template">${templates.map(([id,label]) => `<option value="${id}" ${id === draft.template ? 'selected' : ''}>${label}</option>`).join('')}</select>
    </label>
    <p class="sa-hint">${premise}</p>
    <details class="sa-controls">
      <summary>细调剧情</summary>
      <label class="sa-field sa-timeline"><span>剧本时间跨度</span>
        <select name="timeline">${timelines.map(([id,label,count]) => `<option value="${id}" ${id === draft.timeline ? 'selected' : ''}>${label} · ${count} 章</option>`).join('')}</select>
      </label>
      <p class="sa-hint">按剧情内的时间规划，用于生成新的主线。</p>
      <div class="sa-sliders">${dimensions.map(([id,label,min,max]) => `<label class="sa-slider">
        <span>${label}<output for="sa-${id}">${draft.values[id]}</output></span>
        <input type="range" id="sa-${id}" name="${id}" min="1" max="10" step="1" value="${draft.values[id]}">
        <small><span>${min}</span><span>${max}</span></small>
      </label>`).join('')}</div>
      <button type="button" data-action="reset">恢复当前模板的滑块</button>
    </details>
    <details class="sa-controls">
      <summary>想看的桥段</summary>
      <p class="sa-hint sa-scene-hint">选填，可多选。模型会把合适的桥段写进当前剧情。</p>
      ${[['story','剧情'],['romance','亲密互动'],['adult','NSFW']].map(([kind,name]) => `
        <div class="sa-scene-group" role="group" aria-label="${name}">
          <div class="sa-scene-group-title">${name}</div>
          ${kind === 'adult' ? '<p class="sa-hint sa-adult-hint">占比关闭时勾选下列桥段，会把 NSFW 占比调到 3。你可以在「细调剧情」里继续调整。</p>' : ''}
          <div class="sa-scenes">${sceneIdeas.filter(([, , , group = 'story']) => group === kind).map(([id,label]) => `
            <label class="sa-scene"><input type="checkbox" name="scenes" value="${id}" ${kind === 'adult' ? 'data-adult-scene' : ''} ${draft.scenes.includes(id) ? 'checked' : ''}><span>${label}</span></label>`).join('')}</div>
        </div>`).join('')}
    </details>
    <label class="sa-field"><span>剧情要求 <small>选填</small></span>
      <textarea name="request" rows="3" maxlength="900" placeholder="例如：保留职场线，让他先心动，结局留白。">${escape(draft.request)}</textarea>
    </label>
    <details class="sa-controls">
      <summary>必有、避雷与结局</summary>
      <div class="sa-extra">${fields.map(([id,label,max]) => `<label class="sa-field"><span>${label}</span><input type="text" name="${id}" maxlength="${max}" value="${escape(draft[id])}"></label>`).join('')}</div>
    </details>
    <label class="sa-field"><span>大纲输出上限 <small>Token，含思考</small></span>
      <select name="outputLimit">${outputLimits.map(limit => `<option value="${limit}" ${limit === draft.outputLimit ? 'selected' : ''}>${limit}${limit === defaultOutputLimit ? '（默认）' : ''}</option>`).join('')}</select>
    </label>
  </fieldset></form>`;
}

function libraryPanel(chat) {
  const entries = getLibrary(chat.ctx);
  const item = entries.find(entry => entry.id === libraryItem);
  const scope = chat.ctx.groupId ? '本群聊' : '本角色';
  const back = '<button type="button" data-action="library-back">返回当前主线</button>';
  if (!item) return `<section class="sa-library">
    <div class="sa-library-top"><div><h3>剧本库</h3><p>${scope}收藏的剧本 · ${entries.length} 份</p></div>${back}</div>
    ${entries.length ? '<div class="sa-library-list">' + entries.map(entry => `
      <button type="button" data-action="library-select" data-script="${escape(entry.id)}"><strong>${escape(entry.name)}</strong><small>保存进度：第 ${(Number(entry.stage) || 0) + 1} / ${entry.plan.stages.length} 章</small></button>`).join('') + '</div>'
      : '<p class="sa-empty">还没有收藏。返回主线后，点「收藏剧本」就能跨聊天使用。</p>'}
  </section>`;
  const saved = readState(item);
  return `<section class="sa-library">
    <div class="sa-library-top"><h3>剧本库</h3><button type="button" data-action="library-list">返回列表</button></div>
    <div class="sa-library-name-row">
      <label class="sa-field"><span>收藏名称</span><input type="text" data-library-name maxlength="64" value="${escape(item.name)}"></label>
      <button type="button" data-action="library-rename">保存名称</button>
    </div>
    <div class="sa-plan">
      <div class="sa-plan-top"><strong>保存进度：第 ${saved.stage + 1} / ${saved.plan?.stages.length || 0} 章</strong>
        <button type="button" class="sa-icon-label" data-action="library-eye" aria-expanded="${libraryReveal}">${eye}${libraryReveal ? '隐藏大纲' : '查看大纲 · 含剧透'}</button>
      </div>
      <div class="sa-plan-copy">${saved.plan ? planPreview(saved.plan, saved.stage, libraryReveal ? 'all' : 'none') : ''}</div>
    </div>
    <div class="sa-row">
      <button type="button" class="sa-primary" data-action="library-load">从头用到当前聊天</button>
      ${saved.stage ? '<button type="button" data-action="library-resume">从收藏进度继续</button>' : ''}
      ${libraryDelete ? '<button type="button" data-action="library-confirm-delete">确认移除收藏</button><button type="button" data-action="library-cancel-delete">取消</button>' : '<button type="button" data-action="library-delete">移除收藏</button>'}
    </div>
  </section>`;
}

function resetLibrary(open = false, item = '') {
  libraryOpen = open;
  libraryItem = item;
  libraryReveal = false;
  libraryDelete = false;
}

async function libraryAction(key, id) {
  const target = owner, state = chapterState(target);
  const entries = getLibrary(target.ctx), item = entries.find(entry => entry.id === libraryItem);
  if (!libraryScope(target.ctx)) throw Error('请先打开角色或群聊。');
  if (key === 'archive') {
    if (job) return;
    const {scripts, item:archived, added} = archiveScript(entries, state);
    if (added) await writeLibrary(target.ctx, scripts);
    if (!sameChat(target)) return;
    resetLibrary(true, archived.id);
    status = {text:added ? '已保存到剧本库。同角色的其他聊天可以载入。' : '这份剧本和进度已在剧本库中。'};
    render();
    return;
  }
  if (key === 'library-open' || key === 'library-back' || key === 'library-list' || key === 'library-select') {
    resetLibrary(key !== 'library-back', key === 'library-select' ? id : '');
    status = null;
    render();
    dialog.querySelector('.sa-body').scrollTop = 0;
    return;
  }
  if (!item) return;
  if (key === 'library-eye') libraryReveal = !libraryReveal;
  else if (key === 'library-delete' || key === 'library-cancel-delete') libraryDelete = key === 'library-delete';
  else if (key === 'library-confirm-delete' && libraryDelete) {
    await writeLibrary(target.ctx, entries.filter(entry => entry.id !== item.id));
    if (!sameChat(target)) return;
    resetLibrary(true);
    status = {text:'已移除收藏。'};
  } else if (key === 'library-rename') {
    const name = dialog.querySelector('[data-library-name]').value.trim().slice(0,64);
    if (!name) throw Error('请填写收藏名称。');
    await writeLibrary(target.ctx, entries.map(entry => entry.id === item.id ? {...entry,name} : entry));
    if (!sameChat(target)) return;
    status = {text:'收藏名称已保存。'};
  } else if (key === 'library-load' || key === 'library-resume') {
    if (job) throw Error('请先等当前生成结束，或取消生成。');
    save(target, restartProgress(loadScript(state, item, key === 'library-resume')));
    setPrompt();
    resetLibrary();
    reveal = 'none';
    status = {text:state.plan ? '已载入收藏并保持关闭。原主线可通过「恢复上一版」找回。'
      : '已载入收藏。准备好后，点右上角启用。'};
  }
  render();
}

function render() {
  if (!dialog) return;
  const chat = currentChat(), state = chapterState(chat);
  const body = dialog.querySelector('.sa-body'), scroll = body.scrollTop;
  const open = [...body.querySelectorAll('.sa-controls')].map(element => element.open);
  const toggle = dialog.querySelector('[data-action="toggle"]');
  toggle.disabled = !chat;
  toggle.setAttribute('aria-checked', String(state.enabled));
  toggle.textContent = !chat ? '未打开聊天' : !state.enabled ? '已关闭' : state.plan ? '已启用' : '已启用 · 待生成';
  if (closeApiView) return;
  const scope = chat && libraryScope(chat.ctx);
  if (!chat) {
    body.innerHTML = '<div class="sa-library-top"><button type="button" data-action="api-settings">管理 API 预设</button></div>'
      + '<p class="sa-empty">打开一段聊天后，就能选择生成剧本和每轮核对的模型。</p>';
  } else if (scope && libraryOpen) {
    body.innerHTML = libraryPanel(chat);
  } else {
    const library = scope ? '<div class="sa-library-top"><button type="button" data-action="library-open">剧本库</button></div>' : '';
    body.innerHTML = library + draftForm(state, chat.ctx, scope);
  }
  [...body.querySelectorAll('.sa-controls')].forEach((element,i) => {element.open = Boolean(open[i]);});
  body.scrollTop = scroll;
  const statusNode = dialog.querySelector('.sa-status');
  statusNode.textContent = status?.text || (chat && libraryOpen ? '收藏、查看和使用剧本都不会调用模型。' : '');
  statusNode.classList.toggle('sa-error', Boolean(status?.error));
  dialog.querySelector('.sa-actions').innerHTML = !chat ? '' : job
    ? '<button type="button" data-action="cancel">取消本次生成</button>'
    : libraryOpen ? ''
    : `<button type="button" class="${state.plan ? '' : 'sa-primary'}" data-action="generate">${state.plan ? '重新生成主线' : '生成主线'}</button>
      ${state.plan ? '<button type="button" class="sa-primary" data-action="revise">顺着现状调整</button>' : ''}
      ${state.previous ? '<button type="button" data-action="restore">恢复上一版</button>' : ''}`;
}

function paintTheme() {
  if (themePreference === undefined) {
    try {
      const stored = globalThis.localStorage?.getItem(themeKey);
      themePreference = stored === 'light' || stored === 'dark' ? stored : null;
    } catch {
      themePreference = null;
    }
  }
  const theme = themePreference ?? (globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const next = theme === 'dark' ? 'light' : 'dark';
  dialog.dataset.theme = theme;
  const button = dialog.querySelector('[data-action="theme"]');
  const label = next === 'light' ? '切换到亮色' : '切换到深色';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">' + themeIcon[next] + '</svg>';
}

function showApiView() {
  if (job || closeApiView) return;
  const form = dialog.querySelector('.sa-form');
  if (form) saveDraft(form);
  const body = dialog.querySelector('.sa-body');
  dialog.querySelector('.sa-footer').hidden = true;
  closeApiView = mountApiSettings(body, context, () => {
    resetApiView();
    render();
    dialog.querySelector('[data-action="api-settings"]')?.focus();
  });
  body.scrollTop = 0;
  body.querySelector('[data-api-saved]').focus();
}

function resetApiView() {
  closeApiView?.();
  closeApiView = null;
  const footer = dialog?.querySelector('.sa-footer');
  if (footer) footer.hidden = false;
}

async function action(key, scriptId) {
  if (key === 'theme') {
    themePreference = dialog.dataset.theme === 'dark' ? 'light' : 'dark';
    try { globalThis.localStorage?.setItem(themeKey, themePreference); } catch { /* session preference is still active */ }
    paintTheme();
    return;
  }
  if (key === 'close') { dialog.close(); return; }
  if (key === 'api-settings') { showApiView(); return; }
  if (key === 'eye' || key === 'all') {
    reveal = key === 'all' ? 'all' : reveal === 'none' ? 'stage' : 'none';
    render();
    dialog.querySelector('[data-action="eye"]')?.focus();
    return;
  }
  if (!sameChat(owner)) return;
  if (key === 'archive' || key.startsWith('library-')) {
    await libraryAction(key, scriptId);
    return;
  }
  if (key === 'cancel') {
    cancelJob();
    status = {text:'已取消应用。接口已接收的请求仍可能计入用量。'};
    render();
    return;
  }
  if (key === 'toggle') {
    const state = readState(owner.metadata[metadataKey]);
    save(owner, {...state,enabled:!state.enabled});
    if (state.enabled) { setPrompt(); cancelChapterChecks(); }
    if (!job) {
      const text = state.enabled ? '已关闭。已有大纲仍保存在当前聊天。'
        : state.plan ? '已启用。从下一次正文生成开始生效。'
        : '已启用。点击「生成主线」后，才会跟随正文。';
      status = {text};
    }
    render();
    return;
  }
  if (job) return;
  const form = dialog.querySelector('.sa-form');
  if (form) saveDraft(form);
  const state = readState(owner.metadata[metadataKey]);
  if (key === 'generate' || key === 'revise') {
    generate(key === 'revise');
    return;
  }
  if (key === 'reset') {
    save(owner, {...state,draft:{...state.draft,values:templateValues(state.draft.template)}});
  } else if (key === 'restore') {
    save(owner, restartProgress(restorePrevious(state)));
    reveal = 'none';
    status = {text:'已恢复上一版大纲。'};
  } else if (key === 'prev' || key === 'next') {
    const current = chapterProgress(state, owner.chat);
    const next = current.stage + (key === 'next' ? 1 : -1);
    if (next >= state.plan.stages.length) {
      save(owner, restartProgress({...state,stage:current.stage,enabled:false}));
      setPrompt();
      status = {text:'主线已结束。大纲仍可查看。'};
    } else if (next >= 0) {
      save(owner, restartProgress({...state,stage:next}));
      status = {text:'已切换章节，下次生成正文时生效。'};
    }
  }
  render();
  dialog.querySelector('[data-action="' + key + '"]')?.focus();
}

function openDialog() {
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.className = 'sa-dialog';
    dialog.id = 'story-assistant-dialog';
    dialog.setAttribute('aria-labelledby','sa-title');
    dialog.innerHTML = `<header class="sa-header">
      <div><h2 id="sa-title">剧本管家</h2><p>跟随当前聊天保存</p></div>
      <div class="sa-row sa-header-actions"><button type="button" data-action="theme" aria-label="切换配色"></button><button type="button" data-action="toggle" role="switch" aria-label="启用主线">已关闭</button>
      <button type="button" data-action="close" aria-label="关闭窗口">×</button></div>
    </header>
    <div class="sa-body"></div>
    <footer class="sa-footer"><p class="sa-status" role="status" aria-live="polite"></p><div class="sa-actions"></div></footer>`;
    const panel = dialog;
    let backdropPress = null;
    function isBackdrop(event) {
      if (event.target !== panel) return false;
      const {left, right, top, bottom} = panel.getBoundingClientRect();
      return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
    }
    panel.addEventListener('pointerdown', event => {
      backdropPress = event.button === 0 && isBackdrop(event)
        ? {id:event.pointerId, x:event.clientX, y:event.clientY, tapped:false}
        : null;
    });
    panel.addEventListener('pointerup', event => {
      if (!backdropPress || backdropPress.id !== event.pointerId) return;
      const distance = Math.hypot(event.clientX - backdropPress.x, event.clientY - backdropPress.y);
      backdropPress.tapped = isBackdrop(event) && distance <= 8;
    });
    panel.addEventListener('pointercancel', () => { backdropPress = null; });
    panel.addEventListener('click', event => {
      const dismiss = backdropPress?.tapped && isBackdrop(event);
      backdropPress = null;
      if (dismiss) {
        panel.close();
        return;
      }
      const control = event.target.closest('[data-action]');
      if (control?.dataset.action) {
        action(control.dataset.action, control.dataset.script).catch(error => feedback(error.message, true));
      }
    });
    dialog.addEventListener('submit', event => event.preventDefault());
    dialog.addEventListener('input', event => {
      const slider = event.target;
      if (slider.type === 'range') slider.closest('label').querySelector('output').value = slider.value;
    });
    dialog.addEventListener('change', event => {
      const form = event.target.form;
      if (!form?.classList.contains('sa-form') || !sameChat(owner)) return;
      try {
        if (event.target.name === 'template') {
          const state = readState(owner.metadata[metadataKey]), draft = draftFromForm(form);
          save(owner, {...state,draft:{...draft,values:templateValues(draft.template)}});
          render();
          dialog.querySelector('[name="template"]')?.focus();
        } else {
          const nsfw = form.elements.nsfw;
          if (event.target.hasAttribute('data-adult-scene') && event.target.checked && Number(nsfw.value) === 1) {
            nsfw.value = '3';
            nsfw.closest('label').querySelector('output').value = '3';
            feedback('NSFW 占比已调到 3，可在「细调剧情」调整。');
          }
          saveDraft(form);
        }
      } catch (error) { feedback(error.message,true); }
    });
    panel.addEventListener('close', () => {
      if (panel.open || panel !== dialog) return;
      backdropPress = null;
      const form = panel.querySelector('.sa-form');
      try {
        if (form) saveDraft(form);
      } catch (error) { feedback(error.message, true); }
      reveal = 'none';
      resetApiView();
      resetLibrary();
      panel.querySelector('.sa-body').replaceChildren();
    });
    document.body.append(dialog);
  }
  if (dialog.open) return;
  owner = currentChat();
  reveal = 'none';
  paintTheme();
  render();
  dialog.showModal();
}

function chatChanged() {
  clearStoryMemory();
  cancelChapterChecks();
  resetApiView();
  cancelJob();
  setPrompt();
  owner = currentChat();
  resetLibrary();
  status = null;
  reveal = 'none';
  mountLaunchers();
  if (dialog?.open) render();
}

function mountLaunchers() {
  if (!enabled) return;
  const wand = document.querySelector('#extensionsMenu') || document.querySelector('#extensions_menu');
  if (wand && !wand.querySelector('#story-assistant-wand')) {
    const entry = document.createElement('div');
    entry.id = 'story-assistant-wand';
    entry.className = 'list-group-item flex-container flexGap5 interactable';
    entry.setAttribute('role', 'button');
    entry.tabIndex = 0;
    entry.innerHTML = '<span class="fa-solid fa-book-open extensionsMenuExtensionButton" aria-hidden="true"></span><span>剧本管家</span>';
    entry.addEventListener('click', openDialog);
    entry.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        entry.click();
      }
    });
    wand.append(entry);
    launchers.push(entry);
  }

  const settings = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
  if (settings && !settings.querySelector('#story-assistant-settings')) {
    const panel = document.createElement('div');
    panel.id = 'story-assistant-settings';
    panel.className = 'extension_container';
    panel.innerHTML = '<div class="inline-drawer-header sa-settings-entry"><strong>剧本管家</strong><button type="button" class="menu_button">打开</button></div>';
    panel.querySelector('button').addEventListener('click', openDialog);
    settings.append(panel);
    launchers.push(panel);
  }
}

export function enable() {
  if (enabled) return;
  enabled = true;
  function waitForLaunchers(attempt = 0) {
    if (!enabled) return;
    mountLaunchers();
    if (attempt < 60 && (!document.getElementById('story-assistant-wand') || !document.getElementById('story-assistant-settings'))) {
      mountTimer = setTimeout(() => waitForLaunchers(attempt + 1), 500);
    }
  }
  waitForLaunchers();
  function initialize(attempt = 0) {
    if (!enabled) return;
    const ctx = context();
    if (!ctx?.setExtensionPrompt || !ctx.eventSource?.on || !ctx.eventTypes?.GENERATION_AFTER_COMMANDS) {
      if (attempt < 120) timer = setTimeout(() => initialize(attempt + 1), 250);
      return;
    }
    function listen(key, listener) {
      const id = ctx.eventTypes[key];
      if (!id) return;
      ctx.eventSource.on(id, listener);
      removers.push(() => ctx.eventSource.removeListener?.(id, listener));
    }
    const formatter = ctx.messageFormatter;
    if (formatter?.addHook && formatter.stage?.BEFORE_REGEX && !registeredFormatters.has(formatter)) {
      formatter.addHook((text, meta) => meta.isUser || meta.isSystem || meta.isReasoning ? text : stripChapterMarkers(text),
        {stage:formatter.stage.BEFORE_REGEX, order:0});
      registeredFormatters.add(formatter);
    }
    listen('GENERATION_AFTER_COMMANDS', onGeneration);
    listen('CHAT_COMPLETION_SETTINGS_READY', data => {
      if (storyTypes.has(data?.type) && Array.isArray(data.messages)) captureMemory(data);
    });
    listen('GENERATE_AFTER_DATA', (data, dryRun) => {
      if (!dryRun && context()?.mainApi !== 'openai' && typeof data?.prompt === 'string') captureMemory(data);
    });
    listen('GENERATION_ENDED', () => {
      finishStoryRequest();
      const turn = chapterTurn;
      if (turn) setTimeout(() => {
        if (chapterTurn !== turn) return;
        void checkStoryReply(turn.chat.chat.length - 1);
        if (chapterTurn === turn) chapterTurn = null;
      }, 0);
    });
    listen('GENERATION_STOPPED', () => {
      chapterTurn = null;
      finishStoryRequest();
    });
    listen('MESSAGE_RECEIVED', floor => {
      refreshChapterIndicator();
      const turn = chapterTurn;
      if (turn && Number.isInteger(Number(floor))) setTimeout(() => {
        if (chapterTurn === turn) void checkStoryReply(Number(floor));
      }, 0);
    });
    listen('MESSAGE_EDITED', historyChanged);
    listen('MESSAGE_DELETED', historyChanged);
    listen('MESSAGE_SWIPED', historyChanged);
    listen('MAIN_API_CHANGED', clearStoryMemory);
    listen('CHAT_CHANGED', chatChanged);
    listen('APP_READY', mountLaunchers);
  }
  initialize();
}

export function disable() {
  enabled = false;
  clearStoryMemory();
  cancelChapterChecks();
  resetApiView();
  clearTimeout(timer);
  clearTimeout(mountTimer);
  cancelJob();
  removers.splice(0).forEach(remove => remove());
  launchers.splice(0).forEach(element => element.remove());
  dialog?.remove();
  dialog = null;
  owner = null;
  resetLibrary();
  reveal = 'none';
  status = null;
  setPrompt();
}

enable();

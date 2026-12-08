import assert from 'node:assert/strict';
import test from 'node:test';
import {applyPlan, buildRequest, describePlanError, getStoryContext, parsePlan, readState, restorePrevious, stagePrompt} from './story.js';
import {archiveScript, getLibrary, libraryScope, loadScript, writeLibrary} from './library.js';
import {chapterMarker, chapterProgress, replyHash, replySource, restartProgress, stripChapterMarkers} from './chapter-progress.js';
import {chapterCheckMessages, readChapterDecision} from './chapter-check.js';
import {extractSentMemory, memoryLimit} from './context-memory.js';
import {dimensions, templates, templateValues} from './templates.js';

const stage = (n) => ({
  title:'标题' + n, goal:'寻找合作的契机' + n, opportunity:'看到一份待核对的名单',
  alternative:'从已经发生的事找交集', doneWhen:'双方自愿交换了信息',
  spoiler:'某人其实是幕后指使' + n, revealWhen:'双方核对完证据',
});
const outline = {title:'测试主线',arc:'逐步解开交易背后的真相',stages:[stage(1),stage(2),stage(3)]};

test('all templates have nine independent values in the range 1–10', () => {
  for (const [id] of templates) {
    const values = Object.values(templateValues(id));
    assert.equal(values.length, dimensions.length);
    assert.ok(values.every(x => Number.isInteger(x) && x >= 1 && x <= 10));
  }
});

test('adult template defaults to high NSFW and retains manual adjustment', () => {
  const draft = readState({draft:{template:'adult'}}).draft;
  assert.equal(draft.values.nsfw,10);
  const custom = readState({draft:{template:'adult',values:{nsfw:1},avoid:'避雷条目'}}).draft;
  const request = buildRequest({recent:[]},custom);
  assert.match(request.system,/纯 NSFW 模板/);
  assert.equal(JSON.parse(request.input).settings.dimensions['NSFW 占比'],1);
  assert.equal(JSON.parse(request.input).settings.avoid,'避雷条目');
});

test('scene preferences are optional, validated and included in the planning request', () => {
  const initial = readState().draft;
  assert.equal(JSON.parse(buildRequest({recent:[]},initial).input).settings.scenes,undefined);
  const draft = readState({draft:{scenes:['reversal','take-sides','reversal','unknown']}}).draft;
  assert.deepEqual(draft.scenes,['take-sides','reversal']);
  const request = buildRequest({recent:[]},draft);
  assert.deepEqual(JSON.parse(request.input).settings.scenes.map(scene => scene.name),['当众站队','反将一军']);
  assert.match(request.system,/每章至少有一个能直接开演的主场戏/);
  assert.match(request.system,/上一章的结果成为下一章的原因/);
});

test('obsolete scenes are discarded and selected adult scenes follow the current NSFW setting', () => {
  const choices = ['split-loyalty','duel','kiss','oral','aftercare'];
  const off = readState({draft:{scenes:choices}}).draft;
  assert.deepEqual(off.scenes,['kiss','oral','aftercare']);
  const disabled = buildRequest({recent:[]},off);
  assert.deepEqual(JSON.parse(disabled.input).settings.scenes.map(scene => scene.name),['主动接吻']);
  assert.doesNotMatch(disabled.system,/直接把所选性行为/);
  const enabled = buildRequest({recent:[]},{...off,values:{...off.values,nsfw:3}});
  assert.deepEqual(JSON.parse(enabled.input).settings.scenes.map(scene => scene.name),['主动接吻','口交','性爱后的亲密']);
  assert.match(enabled.system,/直接把所选性行为安排为可展开的戏/);
});

test('current chapter is derived from completed active replies, including reload and rewind', () => {
  const state = readState({plan:outline,progressKey:'validkey12',enabled:true});
  const first = chapterMarker(state.progressKey,0);
  const second = chapterMarker(state.progressKey,1);
  const final = chapterMarker(state.progressKey,2);
  const chat = [
    {mes:'这条不算：'+first,is_user:true},
    {mes:'正文，第一章完成。\n'+first},
    {mes:'仍在尝试，重复的第一章标记也不会多走一章。\n'+first},
    {mes:'第二章完成。\n'+second},
  ];
  assert.equal(chapterProgress(state,chat).stage,2);
  assert.equal(chapterProgress(readState(JSON.parse(JSON.stringify(state))),chat).stage,2);
  for (const type of ['regenerate','swipe','continue']) assert.equal(chapterProgress(state,chat,type).stage,1);
  assert.equal(chapterProgress(state,chat.slice(0,-1)).stage,1);
  const swapped = [...chat.slice(0,-1),{mes:'当前所选版本尚未满足完成条件。',swipes:[chat.at(-1).mes]}];
  assert.equal(chapterProgress(state,swapped).stage,1);
  assert.equal(chapterProgress(state,[...chat,{mes:'最后一章完成。\n'+final}]).completed,true);
  assert.equal(stagePrompt(chapterProgress(state,[...chat,{mes:'最后一章完成。\n'+final}])),'');
});

test('chapter markers only count once per reply and only for this run and in order', () => {
  const state = readState({plan:outline,progressKey:'validkey12',enabled:true});
  const first = chapterMarker(state.progressKey,0);
  const second = chapterMarker(state.progressKey,1);
  const older = chapterMarker('outdatedkey9',0);
  const rows = [
    {mes:'跨了一章。\n'+second},
    {mes:'旧剧本的输出。\n'+older},
    {mes:'系统行。\n'+first,is_system:true},
    {mes:'把标记嵌在正文中：'+first},
    {mes:'普通回复。\n'+first+'\n后面还有正文。'},
  ];
  assert.equal(chapterProgress(state,rows).stage,0);
  assert.equal(chapterProgress(state,[...rows,{mes:'已经完成第一章。\n'+first}]).stage,1);
  const spaced = '<!-- sa-done:validkey12:1 -->';
  assert.equal(chapterProgress(state,[{mes:'已经完成第一章。\n'+spaced}]).stage,1);
  assert.equal(stripChapterMarkers('已完成。\n'+spaced),'已完成。\n');
  assert.equal(chapterProgress(state,[{mes:'内容。\n'+first+'\n'+second}]).stage,0);
  const manual = restartProgress({...state,stage:1});
  assert.equal(chapterProgress(manual,[{mes:'上一版本的结果。\n'+second}]).stage,1);
  assert.notEqual(manual.progressKey,state.progressKey);
  const prompt = stagePrompt(state);
  assert.match(prompt,/本章完成条件：双方自愿交换了信息/);
  assert.ok(prompt.includes(first));
  assert.doesNotMatch(prompt,/幕后指使/);
});

test('the first plan starts off and the short prompt omits spoilers and other stages', () => {
  const state = applyPlan(readState(), parsePlan(JSON.stringify(outline)));
  assert.equal(stagePrompt(state), '');
  const prompt = stagePrompt({...state,enabled:true});
  assert.ok(prompt.length <= 300);
  assert.match(prompt,/寻找合作的契机1/);
  assert.match(prompt,/沿用预设格式与选项/);
  assert.doesNotMatch(prompt,/名单.*名单|幕后指使|交易背后|契机2|核对完证据/);
});

test('enable preference can be saved before any plan and applies after generation', () => {
  const waiting = readState({enabled:true});
  assert.equal(waiting.enabled,true);
  assert.equal(waiting.plan,null);
  assert.equal(stagePrompt(waiting),'');
  const next = applyPlan(waiting,parsePlan(JSON.stringify(outline)));
  assert.equal(next.enabled,true);
  assert.match(stagePrompt(next),/寻找合作的契机1/);
});

test('revision only sends a short outline and keeps completed stages and their numbering', () => {
  const initial = {...applyPlan(readState(),parsePlan(JSON.stringify(outline))),stage:1,enabled:true};
  const payload = buildRequest({recent:[]},initial.draft,initial);
  assert.match(payload.system,/写 2 个章节/);
  assert.equal(JSON.parse(payload.input).settings.dimensions['NSFW 占比'],1);
  const custom = {...initial.draft,values:{...initial.draft.values,nsfw:8}};
  assert.equal(JSON.parse(buildRequest({recent:[]},custom).input).settings.dimensions['NSFW 占比'],8);
  assert.doesNotMatch(payload.input,/幕后指使/);
  const revised = applyPlan(initial,parsePlan(JSON.stringify({...outline,stages:[stage('新二'),stage('新三')]}),2),true);
  assert.equal(revised.plan.stages[0].goal,initial.plan.stages[0].goal);
  assert.equal(revised.stage,1);
  assert.equal(revised.enabled,true);
  assert.match(stagePrompt(revised),/新二/);
  assert.deepEqual(restorePrevious(revised),initial);
});

test('outlining output cap upgrades existing chats and gives useful guidance when the provider truncates', () => {
  assert.equal(readState().draft.outputLimit,4096);
  assert.equal(readState({draft:{outputLimit:'8192'}}).draft.outputLimit,8192);
  assert.equal(readState({draft:{outputLimit:1800}}).draft.outputLimit,1800);
  assert.equal(readState({draft:{outputLimit:99999}}).draft.outputLimit,4096);
  const provider = new Error('model.output_truncated: Google Vertex AI reached MAX_TOKENS before returning visible output');
  assert.match(describePlanError(provider,4096),/思考也计入上限.*调高大纲输出上限/);
  const wrapped = new Error('API request failed',{cause:provider});
  assert.match(describePlanError(wrapped,8192),/思考也计入上限.*更低的大纲连接/);
  assert.equal(describePlanError(Error('连接失败'),4096),'连接失败');
});

test('new stories map the chosen timeline to chapter count and require each chapter to have a period', () => {
  const expected = new Map([['week',6],['month',7],['half-year',8],['year',9],['three-years',10]]);
  assert.equal(readState().draft.timeline,'month');
  for (const [timeline,count] of expected) {
    const state = readState({draft:{timeline}});
    const payload = buildRequest({recent:[]},state.draft);
    assert.equal(payload.timeline,timeline);
    assert.equal(payload.expectedChapters,count);
    assert.match(payload.system,new RegExp('写 '+count+' 个章节'));
    const longOutline = {...outline,stages:Array.from({length:count},(_,i)=>({...stage(i+1),period:'时间段 '+(i+1)}))};
    const parsed = parsePlan(JSON.stringify(longOutline),count,timeline);
    assert.equal(readState({plan:parsed}).plan.stages.length,count);
    assert.equal(parsed.timeline,timeline);
    assert.throws(() => parsePlan(JSON.stringify(outline),count,timeline),/缺少章节/);
    assert.throws(() => parsePlan(JSON.stringify({...longOutline,stages:longOutline.stages.map(chapter=>({...chapter,period:''}))}),count,timeline),/时间段/);
  }
});

test('revisions keep the original span and normal turns defer the finale', () => {
  const state = readState({enabled:true,stage:2,draft:{timeline:'week'},plan:{
    ...outline,timeline:'year',stages:Array.from({length:9},(_,i)=>({...stage(i+1),period:'第 '+(i+1)+' 月'})),
  }});
  const payload = buildRequest({recent:[]},state.draft,state);
  assert.equal(payload.timeline,'year');
  assert.equal(payload.expectedChapters,7);
  assert.match(payload.system,/从原主线开端计算/);
  assert.deepEqual(JSON.parse(payload.input).revision.completed.map(chapter=>chapter.period),['第 1 月','第 2 月']);
  assert.match(stagePrompt(state),/本章时间参考：第 3 月/);
  assert.doesNotMatch(stagePrompt(state),/第 4 月/);
  assert.match(stagePrompt(state),/本章分多轮展开.*不擅自跳时间/);
  assert.match(stagePrompt(state),/最后一章收束/);
  assert.doesNotMatch(stagePrompt({...state,stage:8}),/最后一章收束/);
});

test('long outline fields stay intact through parsing, chat metadata and library reuse', () => {
  const fields = Object.fromEntries(Object.keys(stage(1)).map(key => [key, '这里是第一段。\n' + '完整剧情细节'.repeat(30) + key + '完整结尾。']));
  fields.period = '从约定的那天到第二场庆典前一晚，国都的钟楼一直在修复，而山里的道路已经通车。'.repeat(3);
  const raw = {...outline, title:'长标题'.repeat(20), arc:'完整主线。'.repeat(80), stages:Array.from({length:6},()=>fields)};
  const parsed = parsePlan(JSON.stringify(raw),6,'week');
  assert.equal(parsed.title,raw.title);
  assert.equal(parsed.arc,raw.arc);
  assert.deepEqual(parsed.stages[0],fields);
  const state = readState(applyPlan(readState(),parsed));
  const {item} = archiveScript([],state,1);
  const reused = loadScript(readState(),item);
  assert.deepEqual(item.plan.stages[0],fields);
  assert.deepEqual(reused.plan.stages[0],fields);
  const short = stagePrompt({...state,enabled:true});
  assert.doesNotMatch(short,/完整结尾/);
  assert.match(short,/…/);
  assert.equal(state.plan.stages[0].opportunity,fields.opportunity);
  assert.ok(JSON.stringify(buildRequest({recent:[]},state.draft,state)).length < 5000);
});

test('short active outline prompt favors complete sentences and keeps within the original field budget', () => {
  const complete = '第一场由角色先对旧账作出回应，并从曾经一起查看的账单里找回了关键线索。';
  const plan = {...outline,stages:[{...stage(1),opportunity:complete+'这件未立即解决的新事情还需要另一位在场的角色查清来龙去脉才能给出回应。'.repeat(10)},stage(2),stage(3)]};
  const prompt = stagePrompt(readState({plan,enabled:true}));
  assert.match(prompt,new RegExp('合适时可用：'+complete+'\n'));
  assert.doesNotMatch(prompt,/这件未立即解决/);
});

test('invalid or truncated generations are rejected without constructing state', () => {
  assert.throws(() => parsePlan('{"title":"片段"'),/完整/);
  assert.throws(() => parsePlan(JSON.stringify({...outline, stages:[stage(1)]})),/缺少/);
  assert.throws(() => parsePlan(JSON.stringify({...outline, stages:[{...stage(1),doneWhen:''},stage(2),stage(3)]})),/缺少/);
});

test('context uses the opening when empty and bounds recent prose, removing hidden markup', () => {
  const ctx = {name1:'U',name2:'C',characterId:0,characters:[{first_mes:'开场。'}]};
  assert.equal(getStoryContext(ctx).opening,'开场。');
  const chat = [{mes:'早期开场。',name:'C',extra:{memory:'既有短摘要'}},...Array.from({length:15},() => ({mes:'故事。'.repeat(1100),name:'C'}))];
  chat.push({mes:'<foundation>私下构思</foundation><content>最后一条。</content><tts>C|平静|配音载荷</tts>',name:'C'});
  const result = getStoryContext({...ctx,chat});
  assert.equal(result.summary,'既有短摘要');
  assert.equal(result.opening,'');
  assert.equal(result.recent.at(-1).text,'最后一条。');
  assert.equal(result.recent.length,2);
  assert.ok(result.recent.reduce((n,x) => n + x.text.length,0) <= 1400);
});

test('library follows the character avatar across chats and keeps groups separate', async () => {
  const extensionSettings = {}, saves = [];
  const character = {characterId:0,characters:[{avatar:'card-a.png',name:'角色'}],extensionSettings,saveSettingsDebounced:()=>saves.push(true)};
  const state = {...readState({plan:outline,stage:1}),enabled:true};
  const archived = archiveScript([],state,1);
  await writeLibrary({...character,chatId:'one'},archived.scripts);
  assert.deepEqual(getLibrary({...character,chatId:'two'}),archived.scripts);
  assert.deepEqual(getLibrary({...character,characters:[{avatar:'card-b.png',name:'角色'}]}),[]);
  assert.deepEqual(getLibrary({...character,groupId:'g'}),[]);
  assert.equal(libraryScope({...character,groupId:'g'}),'group:g');
  assert.equal(saves.length,1);
});

test('archive is independent of chat edits and duplicate saves reuse the same entry', () => {
  const state = readState({plan:outline,stage:1});
  const {scripts,item} = archiveScript([],state,1);
  assert.equal(archiveScript(scripts,state,2).added,false);
  assert.equal(archiveScript(scripts,state,2).item.id,item.id);
  state.plan.stages[1].goal='changed';
  assert.notEqual(item.plan.stages[1].goal,state.plan.stages[1].goal);
});

test('loading a script creates a paused copy and keeps the previous chat route restorable', () => {
  const active = readState({plan:{...outline,title:'原主线'},stage:2,enabled:true});
  const {item} = archiveScript([],readState({plan:outline,stage:1}),1);
  assert.equal(loadScript(active,item).stage,0);
  const resumed = loadScript(active,item,true);
  assert.equal(resumed.stage,1);
  assert.equal(stagePrompt(resumed),'');
  assert.equal(restorePrevious(resumed).plan.title,'原主线');
  resumed.plan.stages[0].goal='local edit';
  assert.notEqual(resumed.plan.stages[0].goal,item.plan.stages[0].goal);
});

test('library save failure restores that scope while removing a favorite preserves other characters', async () => {
  const ctx = {characterId:0,characters:[{avatar:'card-a.png'},{avatar:'card-b.png'}],extensionSettings:{},saveSettingsDebounced:()=>{}};
  const {scripts} = archiveScript([],readState({plan:outline}),1);
  await writeLibrary(ctx,scripts);
  await writeLibrary({...ctx,characterId:1},scripts);
  await assert.rejects(writeLibrary({...ctx,saveSettingsDebounced:()=>{throw Error('failed');}},[]),/保存失败/);
  assert.equal(getLibrary(ctx).length,1);
  await writeLibrary(ctx,[]);
  assert.equal(getLibrary(ctx).length,0);
  assert.equal(getLibrary({...ctx,characterId:1}).length,1);
});

test('reuse only marked memory actually present in the outgoing prompt', () => {
  const injected = '前情是：两人已经交换文件。';
  const prompts = {
    'myphone.entry.memory': {value:injected},
    'hidden.summary': {value:'这份摘要存在，但并未进入本轮请求。'},
    'story-assistant.current-stage': {value:'给角色的常驻主线指令。'},
  };
  const data = {messages:[
    {role:'system',content:'预设文字。\n' + injected + '\n给角色的常驻主线指令。'},
    {role:'system',content:[{type:'text',text:'<story_memory>两人约好下个月见。</story_memory>'},{type:'image_url',image_url:{url:'data:...'}}]},
    {role:'user',content:'<memory>用户的台词里碰巧写了标签</memory>'},
  ]};
  assert.equal(extractSentMemory(data,prompts),injected+'\n两人约好下个月见。');
  assert.equal(extractSentMemory({prompt:'人物设定\n'+injected},prompts),injected);
  assert.equal(extractSentMemory({messages:[{role:'system',content:'普通的系统提示。'}]},prompts),'');
  const giant='剧情'.repeat(2000);
  assert.equal(extractSentMemory({messages:[{role:'system',content:'<memory>'+giant+'</memory>'}]}).length,memoryLimit);
});

test('sent memory takes precedence and no-memory fallback takes only three recent messages', () => {
  const chat = Array.from({length:9},(_,i)=>({mes:'第'+i+'条。'.repeat(500)}));
  const fallback = getStoryContext({chat});
  assert.equal(fallback.summary,'');
  assert.equal(fallback.recent.length,3);
  assert.ok(fallback.opening.length <= 300);
  assert.ok(fallback.recent.reduce((n,x) => n + x.text.length,0) <= 2200);
  chat.at(-1).extra = {memory:'酒馆旧摘要'};
  const actual = getStoryContext({chat},'模型已经收到的最新记忆');
  assert.equal(actual.summary,'模型已经收到的最新记忆');
  assert.equal(actual.recent.length,2);
  assert.equal(actual.opening,'');
});

test('custom verification sends a short sanitized window and rewinds with the chosen reply', () => {
  const reply = {send_date:'round-4',mes:'双方已交换名单。<tts>internal</tts>'};
  const chat = [{mes:'远处历史'}, {mes:'请核对名单。',is_user:true}, {mes:'双方拿出了各自的名单。'}, reply];
  const verified = [{stage:0,source:replySource(reply,3),hash:replyHash(reply.mes)}];
  const state = readState({plan:outline,progressKey:'validkey12',enabled:true,verified,draft:{checkPresetId:'my-api'}});
  assert.equal(state.draft.checkPresetId,'my-api');
  assert.doesNotMatch(stagePrompt(state,{inlineCheck:false}),/sa-done/);
  assert.doesNotMatch(chapterCheckMessages(state,chat,3)[1].content,/远处历史|internal|幕后指使/);
  assert.equal(readChapterDecision('{"complete":true}'),true);
  assert.equal(readChapterDecision('{"complete":false}'),false);
  assert.throws(() => readChapterDecision('{"complete":"true"}'));
  assert.equal(chapterProgress(state,chat).stage,1);
  assert.equal(chapterProgress(state,chat.slice(0,-1)).stage,0);
  assert.equal(chapterProgress(state,[...chat.slice(0,-1),{...reply,mes:'还未交换。'}]).stage,0);
  assert.equal(chapterProgress(restartProgress(state),chat).stage,0);
});

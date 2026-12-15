import assert from 'node:assert/strict';
import test from 'node:test';
import {changeChapter, createEditor, saveEditedPlan} from './editor.js';
import {chapterMarker, chapterProgress} from './chapter-progress.js';
import {buildRefinement, parseRefinement, refinementScope} from './refinement.js';
import {archiveScript, loadScript} from './library.js';
import {buildRequest, getStoryContext, readState, restorePrevious, stagePrompt} from './story.js';
import {bookNames, captureActivated, estimateTokens, loadSelected, normalizeReferences} from './materials.js';

function manualScript() {
  const state = readState({enabled:true});
  const editor = createEditor(state,true);
  const first = editor.plan.stages[0];
  first.goal = '找到失踪的信';
  first.doneWhen = '信已经交到手中';
  changeChapter(editor,'add');
  editor.plan.stages[1].goal = '寻找失主';
  editor.plan.stages[1].doneWhen = '对方签收';
  return readState(saveEditedPlan(editor,state,[]));
}

test('handwritten chapters need only goal and condition, survive library reload and keep secrets separate',() => {
  const initial = readState();
  const editor = createEditor(initial,true);
  assert.throws(() => saveEditedPlan(editor,initial,[]),/目标/);
  editor.plan.stages[0].goal = '找出真相';
  assert.throws(() => saveEditedPlan(editor,initial,[]),/完成条件/);
  editor.plan.stages[0].doneWhen = '拿到证据';
  editor.plan.stages[0].spoiler = '幕后秘密';
  assert.throws(() => saveEditedPlan(editor,initial,[]),/揭晓时机/);
  editor.plan.stages[0].revealWhen = '最后一章';
  const state = saveEditedPlan(editor,initial,[]);
  const {item} = archiveScript([],state);
  const loaded = loadScript(initial,item);
  assert.equal(loaded.plan.stages[0].spoiler,'幕后秘密');
  assert.doesNotMatch(stagePrompt({...loaded,enabled:true}),/幕后秘密|合适时可用|备选走向/);
});

test('edit and restore retain active floor markers, swipes, and the original library snapshot',() => {
  const state = manualScript();
  const {item} = archiveScript([],state);
  const chat = [{mes:'拿到了。\n' + chapterMarker(state.progressKey,0)}];
  const editor = createEditor(chapterProgress(state,chat),false);
  assert.equal(editor.selected,1);
  editor.plan.stages[1].goal = '在码头等失主';
  const updated = readState(saveEditedPlan(editor,state,chat));
  assert.equal(chapterProgress(updated,chat).stage,1);
  assert.match(stagePrompt(chapterProgress(updated,chat)),/在码头等失主/);
  assert.equal(chapterProgress(updated,[]).stage,0);
  assert.equal(item.plan.stages[1].goal,'寻找失主');
  const restored = restorePrevious(updated);
  assert.equal(chapterProgress(restored,chat).stage,1);
  assert.equal(restored.plan.stages[1].goal,'寻找失主');
});

test('moving chapters follows the active chapter and deleting it moves to its neighbor',() => {
  const state = manualScript();
  const editor = createEditor(state,false);
  changeChapter(editor,'copy');
  editor.plan.stages[1].goal = '副本';
  changeChapter(editor,'up');
  const moved = saveEditedPlan(editor,state,[]);
  assert.equal(moved.stage,1);
  assert.equal(moved.plan.stages[1].goal,'找到失踪的信');
  assert.notEqual(moved.progressKey,state.progressKey);
  assert.throws(() => saveEditedPlan(editor,moved,[]),/切换/);
  const second = createEditor(moved,false);
  changeChapter(second,'delete');
  const removed = saveEditedPlan(second,moved,[]);
  assert.equal(removed.plan.stages[removed.stage].goal,'寻找失主');
});

test('source switches and world selections are independent, deduplicated and stored as references', async () => {
  let calls = 0;
  const ctx = {characterId:0,characters:[{description:'角色描述',data:{extensions:{world:'故事'}}}],
    chat:[{mes:'正文',extra:{memory:'摘要'}}], powerUserSettings:{persona_description:'玩家描述'},
    getWorldInfoNames:() => ['其他','故事'], loadWorldInfo:async () => {
      calls++;
      return {entries:{0:{uid:0,content:'湖边有一座塔'},1:{uid:1,content:'塔有七层'},2:{uid:2,disable:true,content:'禁用条目'}}};
    }};
  const raw = {card:false,persona:false,memory:false,history:false,selected:[
    {book:'故事',id:'0',content:'不会存储正文'}, {book:'故事',id:'0'}, {book:'故事',id:'1'},
  ]};
  const chosen = normalizeReferences(raw);
  assert.equal(chosen.selected.length,2);
  assert.equal(chosen.selected[0].content,undefined);
  assert.deepEqual(await bookNames(ctx),['故事','其他']);
  const selected = await loadSelected(ctx,chosen.selected);
  assert.equal(calls,1);
  await assert.rejects(loadSelected(ctx,[{book:'故事',id:'2'}]),/停用/);
  const activated = captureActivated([{world:'故事',uid:0,content:'旧塔'}, {world:'相关',uid:8,content:'另一段设定'}]);
  const story = getStoryContext(ctx,'历史记忆',chosen,selected,activated);
  assert.deepEqual(story.worldInfo,['湖边有一座塔','塔有七层','另一段设定']);
  assert.deepEqual(getStoryContext(ctx,'',{...chosen,activated:false},selected,activated).worldInfo,['湖边有一座塔','塔有七层']);
  const draft = readState({draft:{references:raw}}).draft;
  const submitted = buildRequest(story,draft).input;
  assert.doesNotMatch(submitted,/角色描述|玩家描述|历史记忆|摘要|正文|旧塔|禁用条目/);
});

test('all input budget modes bound long mixed-language material without damaging saved content', () => {
  const giant = '中文🙂 "quoted text"'.repeat(3000);
  const ctx = {characterId:0,characters:[{description:giant}],chat:[{mes:giant}],powerUserSettings:{persona_description:giant}};
  for (const [mode,limit] of [['small',2000],['standard',4000],['full',8000],['custom',500]]) {
    const story = getStoryContext(ctx,giant,{mode,custom:limit},[{content:'手选'+giant}],[{content:'已触发'+giant}]);
    assert.ok(estimateTokens(JSON.stringify(story)) <= limit,mode);
    assert.ok(story.description && story.persona && story.summary && story.recent.length && story.worldInfo.length);
    assert.equal(ctx.chat[0].mes,giant);
  }
});


test('refinement uses the original chapter and isolates selected fields until accepted',() => {
  const state = manualScript();
  const chat = [{mes:'信到了。\n' + chapterMarker(state.progressKey,0)}];
  const live = chapterProgress(state,chat);
  const scope = refinementScope(live,'2');
  const original = JSON.stringify(state);
  const request = buildRefinement(live,scope,'只改见面地点',{recent:[]});
  const data = JSON.parse(request.input);
  assert.equal(data.instruction,'只改见面地点');
  assert.deepEqual(data.editable,[{chapter:2,...state.plan.stages[1]}]);
  assert.deepEqual(refinementScope(live,'remaining'),[2]);
  assert.deepEqual(refinementScope(live,'all'),[0,1,2]);
  assert.deepEqual(refinementScope(live,'outline'),[0]);
  const preview = parseRefinement('{"changes":[{"chapter":2,"opportunity":"改在码头见面"}]}',state.plan,scope);
  assert.equal(JSON.stringify(state),original);
  assert.equal(preview.changes.length,1);
  const editor = createEditor(live,false);
  editor.plan = preview.plan;
  const next = saveEditedPlan(editor,state,chat);
  assert.equal(chapterProgress(next,chat).stage,1);
  assert.deepEqual(next.plan.stages[0],state.plan.stages[0]);
  assert.equal(next.plan.stages[1].goal,state.plan.stages[1].goal);
  assert.match(stagePrompt(chapterProgress(next,chat)),/改在码头见面/);
  assert.deepEqual(restorePrevious(next).plan,state.plan);
});

test('refinement rejects overshooting or invalid changes and supports outline-only edits',() => {
  const {plan} = manualScript();
  const result = parseRefinement('{"changes":[{"chapter":0,"arc":"两人一起寻信"}]}',plan,[0]);
  assert.equal(result.plan.arc,'两人一起寻信');
  assert.deepEqual(result.plan.stages,plan.stages);
  for (const changes of [
    [{chapter:2,goal:'范围外'}], [{chapter:0,title:'范围外'}], [{chapter:1,stages:[]}],
    [{chapter:1,goal:'新目标'},{chapter:1,goal:'重复'}], [{chapter:1,doneWhen:''}],
    [{chapter:1,spoiler:'单独的秘密'}], [{chapter:1,goal:null}],
  ]) assert.throws(() => parseRefinement(JSON.stringify({changes}),plan,[1]));
  assert.throws(() => parseRefinement('not json',plan,[1]));
  assert.equal(parseRefinement('{"changes":[]}',plan,[1]).changes.length,0);
});

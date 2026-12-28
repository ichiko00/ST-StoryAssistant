
import assert from 'node:assert/strict';
import test from 'node:test';
import {apiBase, apiCompletion, listApiModels, readApiPresets, removeApiPreset, saveApiPreset} from './openai-api.js';
import {routeOptions, sameRoutingChat} from './api-settings.js';

const headers = {getRequestHeaders:() => ({'X-CSRF-Token':'local-test'})};
const agentPlan = 'https://ark.cn-beijing.volces.com/api/plan/v3';
const codingPlan = 'https://ark.cn-beijing.volces.com/api/coding/v3';
const messages = [{role:'user',content:'fixture'}];

test('routing tolerates refreshed metadata but cannot write into a different chat, character or group', () => {
  const target = {id:'a',chat:[],metadata:{},ctx:{characterId:1,groupId:null}};
  const refreshed = {...target,metadata:{...target.metadata},ctx:{...target.ctx}};
  assert.ok(sameRoutingChat(target,refreshed));
  for (const changed of [null,{...refreshed,id:'b'},{...refreshed,chat:[]},
    {...refreshed,ctx:{...target.ctx,characterId:2}},{...refreshed,ctx:{...target.ctx,groupId:1}}]) {
    assert.equal(sameRoutingChat(target,changed),false);
  }
});

test('generation and chapter checks use distinct preset identifiers and keep the main API available', () => {
  const presets = [{id:'a',name:'副连接',model:'demo',key:'private'}];
  const profiles = [{name:'酒馆连接',id:'p'}];
  assert.deepEqual(routeOptions('profileId',presets,profiles),[
    ['酒馆主 API（当前连接）',''],['酒馆连接','p'],['副连接 · demo','api:a'],
  ]);
  assert.deepEqual(routeOptions('checkPresetId',presets,profiles),[
    ['酒馆主 API（随正文核对）',''],['副连接 · demo','a'],
  ]);
  assert.deepEqual(routeOptions('checkPresetId',[]),[['酒馆主 API（随正文核对）','']]);
});

test('normalizes copied URLs without changing provider-specific paths', () => {
  assert.equal(apiBase(agentPlan + '/chat/completions/'),agentPlan);
  assert.equal(apiBase(codingPlan + '/models'),codingPlan);
  assert.equal(apiBase('https://ark.cn-beijing.volces.com/api/v3'),'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(apiBase('https://openrouter.ai/api/v1/'),'https://openrouter.ai/api/v1');
  assert.equal(apiBase('https://api.openai.com'),'https://api.openai.com/v1');
  assert.throws(() => apiBase('ftp://example.com'));
  assert.throws(() => apiBase('https://name:secret@example.com'));
});

test('credentials stay with the saved endpoint across renames and can be cleared or deleted', () => {
  let data;
  const storage = {getItem:() => data,setItem:(_key,value) => {data = value;}};
  const input = {name:'First',base:agentPlan,model:'doubao-seed-2.1-lite',key:'test-key'};
  const first = saveApiPreset(input,null,storage);
  const renamed = saveApiPreset({...input,name:'Renamed',key:''},first.id,storage);
  assert.equal(renamed.id,first.id);
  assert.equal(renamed.key,'test-key');
  assert.throws(() => saveApiPreset({...input,base:codingPlan,key:''},first.id,storage),/接口地址已更改/);
  saveApiPreset({...input,base:codingPlan,key:'',clearKey:true},first.id,storage);
  assert.equal(readApiPresets(storage)[0].key,'');
  removeApiPreset(first.id,storage);
  assert.deepEqual(readApiPresets(storage),[]);
});

test('loads and deduplicates models through the selected proxy or directly', async () => {
  const result = {data:[{id:'z-model'},{id:'a-model'},{id:'z-model'}]};
  const preset = {base:agentPlan,key:'test-key'};
  const proxy = await listApiModels(headers,preset,undefined,(url,request) => {
    assert.equal(url,'/api/backends/chat-completions/status');
    assert.equal(request.method,'POST');
    assert.equal(request.headers.get('X-CSRF-Token'),'local-test');
    assert.deepEqual(JSON.parse(request.body),{chat_completion_source:'openai',reverse_proxy:agentPlan,proxy_password:'test-key'});
    return Response.json(result);
  });
  assert.deepEqual(proxy,['a-model','z-model']);
  const direct = await listApiModels(null,{...preset,direct:true},undefined,(url,request) => {
    assert.equal(url,agentPlan + '/models');
    assert.equal(request.method,'GET');
    assert.equal(request.headers.get('Authorization'),'Bearer test-key');
    return Response.json({models:['a-model']});
  });
  assert.deepEqual(direct,['a-model']);
});

test('uses the selected provider once, adapting the token limit and reporting redacted errors', async () => {
  const response = {choices:[{message:{content:'result'}}]};
  const cases = [
    {base:agentPlan,model:'doubao-seed-2.1-lite',field:'max_tokens'},
    {base:codingPlan,model:'ark-code-latest',field:'max_tokens'},
    {base:'https://api.openai.com/v1',model:'gpt-test',field:'max_completion_tokens'},
    {base:'https://proxy.example/v1',model:'gateway-model',field:'max_completion_tokens',tokenField:'max_completion_tokens'},
  ];
  for (const {base,model,field,tokenField} of cases) {
    const actual = await apiCompletion(headers,{base,model,tokenField,key:'test-key'},messages,1024,undefined,(url,request) => {
      assert.equal(url,'/api/backends/chat-completions/generate');
      assert.deepEqual(JSON.parse(request.body),{model,messages,stream:false,[field]:1024,chat_completion_source:'openai',reverse_proxy:base,proxy_password:'test-key'});
      return Response.json(response);
    });
    assert.equal(actual,'result');
  }
  let calls = 0;
  await assert.rejects(apiCompletion(headers,{base:agentPlan,model:'unknown',key:'test-key'},messages,1024,undefined,() => {
    calls++;
    return Response.json({error:{message:'invalid test-key'}},{status:401});
  }),/401.*invalid ••••/);
  assert.equal(calls,1);
});

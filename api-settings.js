import {apiBase, listApiModels, readApiPresets, removeApiPreset, saveApiPreset} from './openai-api.js';

// A metadata refresh alone does not change the chat being edited.
export function sameRoutingChat(target, live) {
  return !!target && !!live && target.id === live.id && target.chat === live.chat
    && target.ctx.characterId === live.ctx.characterId && target.ctx.groupId === live.ctx.groupId;
}

export function routeOptions(name, presets, profiles = []) {
  const generating = name === 'profileId';
  const options = generating
    ? [['酒馆主 API（当前连接）',''], ...profiles.map(profile => [profile.name,String(profile.id)])]
    : [['酒馆主 API（随正文核对）','']];
  for (const preset of presets) options.push([preset.name + ' · ' + preset.model,generating ? 'api:' + preset.id : preset.id]);
  return options;
}

function routeField(name, title) {
  return `<div class="sa-field sa-route">
    <span id="sa-${name}-label">${title}</span>
    <button type="button" name="${name}" aria-expanded="false" aria-controls="sa-${name}-list"
      aria-labelledby="sa-${name}-label sa-${name}-value" aria-describedby="sa-check-note"><span id="sa-${name}-value"></span></button>
    <div class="sa-route-list" id="sa-${name}-list" role="group" aria-labelledby="sa-${name}-label" hidden></div>
    <p class="sa-status sa-error" role="alert"></p>
  </div>`;
}

export function mountApiSettings(container, {context, back, routing}) {
  container.innerHTML = `<section class="sa-api-settings">
    <div class="sa-library-top"><h3>管理 API</h3><button type="button" data-api-action="back">返回主页</button></div>
    <section class="sa-models" aria-label="当前聊天的模型连接">
      <div class="sa-models-fields">
        ${routeField('profileId','生成剧本')}
        ${routeField('checkPresetId','每轮剧本核对')}
      </div>
      <p class="sa-hint" id="sa-check-note">${routing ? '随正文核对不增加请求。启用主线后，自定义核对每条正文最多额外请求一次。' : '打开一段聊天后，可以为它分别选择模型连接。'}</p>
    </section>
    <label class="sa-field"><span>API 预设 <small>仅编辑，切换连接请点上方</small></span><select data-api-saved></select></label>
    <form class="sa-api-form">
      <label class="sa-field">预设名称<input name="name" type="text" maxlength="64" placeholder="例如：大纲模型"></label>
      <label class="sa-field">OpenAI 兼容接口地址<input name="base" type="text" placeholder="https://example.com/v1" spellcheck="false"></label>
      <p class="sa-api-note">火山方舟请填控制台给你的完整地址和对应密钥。套餐接口保留 /api/plan/v3 或 /api/coding/v3。</p>
      <label class="sa-field">API 密钥<input name="key" type="password" autocomplete="new-password" placeholder="没有密钥可留空"></label>
      <label class="sa-scene"><input type="checkbox" name="clearKey"><span>清除已存密钥</span></label>
      <label class="sa-field">连接方式<select name="transport"><option value="tavern">通过酒馆转发</option><option value="direct">浏览器直连</option></select></label>
      <label class="sa-field">模型 ID<input name="model" type="text" spellcheck="false" maxlength="200" placeholder="可手动填写"></label>
      <div class="sa-row"><button type="button" data-api-action="models">拉取模型</button></div>
      <label class="sa-field sa-api-models" hidden>从列表选择模型<select data-api-models></select></label>
      <details class="sa-controls">
        <summary>高级兼容选项</summary>
        <label class="sa-field">输出上限字段<select name="tokenField"><option value="">按接口自动选择</option><option value="max_tokens">max_tokens</option><option value="max_completion_tokens">max_completion_tokens</option></select></label>
      </details>
      <p class="sa-api-note">密钥保存在当前浏览器。选酒馆转发时，密钥会随请求交给酒馆后端。</p>
      <p class="sa-status" data-api-status role="status"></p>
      <div class="sa-row">
        <button type="submit" class="sa-primary">保存预设</button>
        <button type="button" data-api-action="delete" hidden>删除预设</button>
      </div>
    </form>
  </section>`;
  const panel = container.querySelector('.sa-api-settings'), form = panel.querySelector('form');
  const saved = panel.querySelector('[data-api-saved]'), models = panel.querySelector('[data-api-models]');
  const remove = panel.querySelector('[data-api-action="delete"]'), clearKey = form.elements.clearKey;
  const status = panel.querySelector('[data-api-status]');
  let job = null, confirming = false;

  function report(message = '', error = false) {
    status.textContent = message;
    status.classList.toggle('sa-error', error);
  }

  // Keep both pickers inside the panel, without a second native popup above the popover.
  const routes = [...panel.querySelectorAll('.sa-route')].map(field => {
    const toggle = field.querySelector('button'), list = field.querySelector('.sa-route-list');
    const error = field.querySelector('[role="alert"]'), name = toggle.name;
    let chosen = routing?.draft[name] || '';
    toggle.disabled = !routing;

    function collapse() {
      list.hidden = true;
      toggle.setAttribute('aria-expanded','false');
    }
    function revealField() {
      // Scroll only the plugin body, never the host chat.
      const bounds = container.getBoundingClientRect(), rect = field.getBoundingClientRect();
      container.scrollTop += Math.min(rect.top - bounds.top - 8, Math.max(0,rect.bottom - bounds.bottom + 8));
    }
    function refresh(entries) {
      collapse();
      const options = routeOptions(name,entries,routing?.profiles);
      toggle.firstElementChild.textContent = options.find(([,id]) => id === chosen)?.[0] ?? '原连接不可用，请重新选择';
      list.replaceChildren(...options.map(([label,id]) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.value = id;
        button.textContent = label;
        button.setAttribute('aria-pressed',String(chosen === id));
        return button;
      }));
      if (!entries.length) {
        const hint = document.createElement('p');
        hint.className = 'sa-hint';
        hint.textContent = '还没有副 API，请先在下方保存预设。';
        list.append(hint);
      }
    }
    toggle.addEventListener('click', () => {
      if (!list.hidden) return collapse();
      for (const route of routes) route.collapse();
      refresh(readApiPresets());
      list.hidden = false;
      toggle.setAttribute('aria-expanded','true');
      revealField();
    });
    list.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button || !routing) return;
      const retry = !!error.textContent;
      error.textContent = '';
      try {
        if (retry || button.value !== chosen) {
          routing.change(name,button.value,message => { error.textContent = message; });
        }
        chosen = button.value;
        refresh(readApiPresets());
      } catch (err) {
        collapse();
        error.textContent = err.message;
      }
      toggle.focus({preventScroll:true});
      revealField();
    });
    field.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || list.hidden || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      collapse();
      toggle.focus({preventScroll:true});
      revealField();
    });
    return {refresh,collapse};
  });

  function cancelList() {
    job?.abort();
    job = null;
    panel.querySelector('[data-api-action="models"]').disabled = false;
  }

  function resetModels() {
    cancelList();
    models.closest('label').hidden = true;
    models.replaceChildren();
  }

  function edit(id = '') {
    resetModels();
    const entries = readApiPresets(), current = entries.find(item => item.id === id);
    for (const route of routes) route.refresh(entries);
    saved.replaceChildren(new Option('新建预设',''), ...entries.map(item => new Option(item.name,item.id)));
    saved.value = current?.id || '';
    form.elements.name.value = current?.name || '';
    form.elements.base.value = current?.base || '';
    form.elements.model.value = current?.model || '';
    form.elements.transport.value = current?.direct ? 'direct' : 'tavern';
    form.elements.tokenField.value = current?.tokenField || '';
    form.elements.key.value = '';
    form.elements.key.placeholder = current?.key ? '已保存，留空保留' : '没有密钥可留空';
    clearKey.checked = false;
    clearKey.closest('label').hidden = !current?.key;
    remove.hidden = !current;
    confirming = false;
    remove.textContent = '删除预设';
    report();
  }

  function values() {
    const {name,base,key,model,transport,tokenField} = form.elements;
    return {name:name.value,base:base.value,model:model.value,key:key.value,clearKey:clearKey.checked,direct:transport.value === 'direct',tokenField:tokenField.value};
  }

  saved.addEventListener('change', () => edit(saved.value));
  models.addEventListener('change', () => { if (models.value) form.elements.model.value = models.value; });
  for (const key of ['base','key','transport','clearKey']) form.elements[key].addEventListener('change',resetModels);
  form.addEventListener('submit', event => {
    event.preventDefault();
    try {
      const preset = saveApiPreset(values(),saved.value);
      edit(preset.id);
      report('预设已保存。');
    } catch (error) { report(error.message,true); }
  });

  panel.addEventListener('click', async event => {
    const action = event.target.closest('[data-api-action]')?.dataset.apiAction;
    if (action === 'back') { back(); return; }
    if (action === 'delete' && saved.value) {
      if (!confirming) { confirming = true; remove.textContent = '确认删除'; report('确认后会移除此预设及其密钥。'); return; }
      try {
        removeApiPreset(saved.value);
        edit();
        report('预设已删除。使用过它的聊天可以重新选连接。');
      } catch (error) { report(error.message,true); }
      return;
    }
    if (action !== 'models' || job) return;
    const controller = new AbortController();
    job = controller;
    const button = event.target.closest('button');
    button.disabled = true;
    report('正在拉取模型列表…');
    try {
      const preset = values(), current = readApiPresets().find(item => item.id === saved.value);
      preset.base = apiBase(preset.base);
      if (preset.clearKey) preset.key = '';
      if (!preset.key.trim() && !preset.clearKey && current?.base === preset.base) preset.key = current.key;
      const names = await listApiModels(context(),preset,controller.signal);
      if (job !== controller) return;
      models.replaceChildren(new Option('选择一个模型',''),...names.map(name => new Option(name,name)));
      models.value = names.includes(preset.model) ? preset.model : '';
      models.closest('label').hidden = false;
      report('已拉取 ' + names.length + ' 个模型。');
    } catch (error) {
      if (job === controller) report(error.message + ' 也可从供应商控制台复制模型 ID 手动填写。',true);
    } finally {
      if (job === controller) { job = null; button.disabled = false; }
    }
  });
  edit();
  return cancelList;
}

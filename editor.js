import {chapterProgress, restartProgress} from './chapter-progress.js';
import {maxChapters} from './story.js';

const blankChapter = () => ({
  title:'', period:'', goal:'', opportunity:'', alternative:'', doneWhen:'', spoiler:'', revealWhen:'',
});

export function createEditor(state, fresh) {
  const plan = fresh ? {title:'',arc:'',timeline:'',boundary:state.draft.avoid,stages:[blankChapter()]}
    : {...state.plan,stages:state.plan.stages.map(stage => ({...stage}))};
  return {
    fresh, plan, original:JSON.stringify(plan), planKey:state.progressKey,
    selected:fresh ? 0 : state.stage, origins:plan.stages.map((_,i) => i),
  };
}

export function changeChapter(editor, action) {
  const {plan, selected, origins} = editor;
  const {stages} = plan;
  if (action === 'add' || action === 'copy') {
    if (stages.length >= maxChapters) throw Error('每份剧本最多可写 ' + maxChapters + ' 章。');
    const chapter = action === 'add' ? blankChapter() : {...stages[selected]};
    stages.splice(selected + 1,0,chapter);
    origins.splice(selected + 1,0,null);
    editor.selected++;
  } else if (action === 'delete' && stages.length > 1) {
    stages.splice(selected,1);
    origins.splice(selected,1);
    editor.selected = Math.min(selected,stages.length - 1);
  } else if (action === 'up' || action === 'down') {
    const dest = selected + (action === 'up' ? -1 : 1);
    if (dest < 0 || dest >= stages.length) return;
    for (const list of [stages,origins]) list.splice(dest,0,list.splice(selected,1)[0]);
    editor.selected = dest;
  }
}

export function saveEditedPlan(editor, state, chat) {
  if (state.progressKey !== editor.planKey) throw Error('主线已切换，请返回主页重新打开。');
  const plan = editor.plan;
  const stages = plan.stages.map((chapter,index) => {
    const item = Object.fromEntries(Object.entries(chapter).map(([key,value]) => [key,value.trim()]));
    const missing = !item.goal ? '目标' : !item.doneWhen ? '完成条件' : '';
    if (missing || Boolean(item.spoiler) !== Boolean(item.revealWhen)) {
      editor.selected = index;
      const prompt = missing ? '请填写本章' + missing : '隐藏信息与揭晓时机须同时填写或同时留空';
      throw Error('第 ' + (index + 1) + ' 章 · ' + prompt + '。');
    }
    return {...item,title:item.title || '第 ' + (index+1) + ' 章'};
  });
  const updated = {...plan, stages, title:plan.title.trim() || '我的剧本', arc:plan.arc.trim() || stages[0].goal};
  if (!editor.fresh && JSON.stringify(updated) === editor.original) return state;
  const {draft, previous, ...snapshot} = state;
  const next = {...state,plan:updated,previous:state.plan ? snapshot : previous};
  if (editor.fresh) return restartProgress({...next,stage:0,enabled:state.plan ? false : state.enabled});

  const current = chapterProgress(state,chat);
  const mapped = editor.origins.indexOf(current.stage);
  // Stable chapters keep their old floor markers, including rollback on swipe/delete.
  const stable = mapped === current.stage && editor.origins.slice(0,mapped).every((id,index) => id === index);
  if (stable && !(current.completed && mapped < stages.length - 1)) return next;
  const stage = mapped === -1 ? Math.min(current.stage,stages.length - 1)
    : current.completed && mapped < stages.length - 1 ? mapped + 1 : mapped;
  return restartProgress({...next,stage});
}

const fields = {
  title:['章节标题','选填，留空使用章节序号'],
  period:['剧情时间','如 重逢后的第二天'],
  goal:['本章目标','这章要让谁做成什么事？'],
  doneWhen:['完成条件','如 双方已交换信物，用于判断何时换章'],
  opportunity:['可用推进','哪件事可以推动主线？'],
  alternative:['备选走向','如果玩家改道，还能怎么发展？'],
  spoiler:['隐藏信息','暂时不让玩家知道的真相'],
  revealWhen:['揭晓时机','满足什么条件后可以揭晓？'],
};

export function mountEditor(panel, editor, {save, back}) {
  const {plan} = editor;
  const body = panel.querySelector('.sa-body');
  const footer = panel.querySelector('.sa-actions');
  const status = panel.querySelector('.sa-status');
  const events = new AbortController();
  const options = {signal:events.signal};
  let confirmClose = false, undo = null;
  const field = name => {
    const [title,placeholder] = fields[name];
    const simple = name === 'title' || name === 'period';
    return `<label class="sa-field"><span>${title}</span>${simple
      ? `<input type="text" data-chapter="${name}" placeholder="${placeholder}">`
      : `<textarea data-chapter="${name}" rows="2" placeholder="${placeholder}"></textarea>`}</label>`;
  };
  function notice(text, error = false) {
    status.textContent = text;
    status.classList.toggle('sa-error', error);
  }
  function actions() {
    footer.innerHTML = confirmClose
      ? '<button data-edit="keep">继续编辑</button><button class="sa-danger" data-edit="discard">放弃修改</button>'
      : '<button data-edit="cancel">取消</button><button class="sa-primary" data-edit="save">保存剧本</button>';
  }
  function draw() {
    const chapter = plan.stages[editor.selected], count = plan.stages.length;
    const atLimit = count >= maxChapters ? 'disabled' : '';
    body.innerHTML = `<section class="sa-editor">
      <div class="sa-section-heading"><h3>${editor.fresh ? '手写剧本' : '编辑大纲'}</h3><span>本地编辑 · 不调用 AI</span></div>
      <div class="sa-editor-nav">
        <label class="sa-field"><select data-jump aria-label="选择编辑的章节"></select></label>
        <button data-edit="add" ${atLimit}>＋ 新增章节</button>
      </div>
      <details class="sa-chapter-tools">
        <summary>管理章节${undo ? ' · 可撤销' : ''}</summary>
        <div class="sa-row">
          <button data-edit="up" ${editor.selected ? '' : 'disabled'}>上移</button>
          <button data-edit="down" ${editor.selected === count-1 ? 'disabled' : ''}>下移</button>
          <button data-edit="copy" ${atLimit}>复制本章</button>
          ${undo ? '<button data-edit="undo">撤销操作</button>' : ''}
          <button data-edit="delete" class="sa-danger" ${count === 1 ? 'disabled' : ''}>删除本章</button>
        </div>
      </details>
      <div class="sa-editor-core">${field('goal')}${field('doneWhen')}</div>
      <details class="sa-controls">
        <summary>标题、时间与剧情走向</summary>
        <div class="sa-extra">${field('title')}${field('period')}${field('opportunity')}${field('alternative')}</div>
      </details>
      <details class="sa-controls">
        <summary>剧本名称与总纲${editor.fresh ? ' · 选填' : ' · 含剧透'}</summary>
        <div class="sa-extra">
          <label class="sa-field">剧本名称<input type="text" data-plan="title" placeholder="我的剧本"></label>
          <label class="sa-field">整体走向<textarea rows="3" data-plan="arc" placeholder="选填，留空使用首章目标"></textarea></label>
        </div>
      </details>
      <details class="sa-controls" data-secrets>
        <summary>隐藏信息与揭晓时机</summary>
        <div class="sa-extra">${field('spoiler')}${field('revealWhen')}</div>
      </details>
    </section>`;
    const jump = body.querySelector('[data-jump]');
    for (let i = 0; i < count; i++) {
      const text = '第 ' + (i+1) + ' / ' + count + ' 章';
      jump.add(new Option(text,String(i),false,i === editor.selected));
    }
    for (const input of body.querySelectorAll('[data-chapter]')) input.value = chapter[input.dataset.chapter];
    for (const input of body.querySelectorAll('[data-plan]')) input.value = plan[input.dataset.plan];
    body.scrollTop = 0;
  }

  function close() {
    if (JSON.stringify(plan) === editor.original) return back();
    confirmClose = true;
    actions();
    notice('还有未保存的修改，请选择继续编辑或放弃修改。');
  }

  body.addEventListener('input',event => {
    const {dataset,value} = event.target;
    if (!dataset.chapter && !dataset.plan) return;
    if (dataset.chapter) plan.stages[editor.selected][dataset.chapter] = value;
    if (undo) {
      undo = null;
      body.querySelector('[data-edit="undo"]')?.remove();
      body.querySelector('.sa-chapter-tools summary').textContent = '管理章节';
    }
    if (dataset.plan) plan[dataset.plan] = value;
    if (confirmClose) { confirmClose = false; actions(); }
    notice('');
  },options);
  body.addEventListener('change',event => {
    if (!event.target.matches('[data-jump]')) return;
    editor.selected = Number(event.target.value);
    draw();
    notice('');
  },options);
  panel.addEventListener('click',event => {
    const button = event.target.closest('[data-edit]');
    if (!button) return;
    const key = button.dataset.edit;
    if (key === 'cancel') return close();
    if (key === 'discard') return back();
    if (key === 'keep') { confirmClose = false; actions(); notice(''); return; }
    if (key === 'delete' && !button.dataset.confirm) {
      button.dataset.confirm = 'true';
      button.textContent = '确认删除';
      return;
    }
    try {
      if (key === 'save') { save(); return; }
      if (key === 'undo' && undo) {
        plan.stages = undo.stages;
        editor.origins = undo.origins;
        editor.selected = undo.selected;
        undo = null;
        draw();
        notice('已撤销上一次章节操作。');
        return;
      }
      undo = {stages:[...plan.stages],origins:[...editor.origins],selected:editor.selected};
      changeChapter(editor,key);
      draw();
      notice('保存前可在「管理章节」撤销这次操作。');
    } catch (error) {
      draw();
      if (error.message.includes('隐藏信息')) body.querySelector('[data-secrets]').open = true;
      notice(error.message,true);
    }
  },options);
  draw();
  actions();
  notice(editor.fresh ? '每章填好目标和完成条件即可。' : '按章修改，保存后可恢复上一版。');
  return {close, destroy:() => events.abort()};
}

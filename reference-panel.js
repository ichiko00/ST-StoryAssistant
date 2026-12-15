import {bookNames, budgets, loadBook, normalizeReferences, sourceLabels} from './materials.js';

export function mountReferences(section, {ctx, initial, activeCount, save, estimate}) {
  const settings = normalizeReferences(initial);
  const previewBooks = new Map();
  section.innerHTML = `<summary>剧情参考资料 <small></small></summary>
    <div class="sa-reference-body">
      <p class="sa-caption">生成、精修和调整大纲时使用，选择跟随当前聊天保存。</p>
      <div class="sa-sources">${Object.entries(sourceLabels).map(([key,label]) =>
        `<label><input type="checkbox" data-source="${key}" ${settings[key] ? 'checked' : ''}><span>${label}</span>${key === 'activated' ? '<small data-active-books></small>' : ''}</label>`).join('')}</div>
      <details class="sa-picker">
        <summary>手动选择世界书条目 <small data-chosen-count></small></summary>
        <div class="sa-picked"></div>
        <label class="sa-field">选择世界书<select data-book></select></label>
        <label class="sa-field" data-filter hidden><input type="text" placeholder="搜索条目名称或内容" aria-label="搜索世界书条目"></label>
        <p class="sa-caption" data-book-status role="status"></p>
        <div class="sa-book-list"></div>
        <button type="button" data-more hidden>显示更多</button>
      </details>
      <label class="sa-field">资料预算<select data-budget></select></label>
      <label class="sa-field" data-custom hidden>自定义预算（500–32000 Tokens）<input type="number" min="500" max="32000" inputmode="numeric"></label>
      <p class="sa-caption" data-estimate role="status"></p>
    </div>`;
  const picker = section.querySelector('.sa-picker');
  const book = section.querySelector('[data-book]');
  const list = section.querySelector('.sa-book-list');
  const search = section.querySelector('[data-filter] input');
  const more = section.querySelector('[data-more]');
  const note = section.querySelector('[data-book-status]');
  const budget = section.querySelector('[data-budget]');
  const custom = section.querySelector('[data-custom] input');
  const preview = section.querySelector('[data-estimate]');
  let entries = [], shown = 40, request = 0, estimateId = 0;
  let count = activeCount;
  for (const [key,label,limit] of budgets) {
    budget.add(new Option(label + (limit ? ' · 约 ' + limit + ' Tokens' : ''),key));
  }
  budget.value = settings.mode;
  custom.value = settings.custom;

  function refresh() {
    const selected = settings.selected.length;
    const label = budgets.find(([name]) => name === settings.mode)[1];
    section.querySelector('summary small').textContent = label + (selected ? ' · 已选 ' + selected + ' 条' : '');
    section.querySelector('[data-active-books]').textContent = count ? count + ' 条' : '暂未捕获';
    section.querySelector('[data-chosen-count]').textContent = '已选 ' + selected + ' 条';
    custom.parentElement.hidden = settings.mode !== 'custom';
    const picked = section.querySelector('.sa-picked');
    picked.replaceChildren();
    for (const title of new Set(settings.selected.map(item => item.book))) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = title + ' · ' + settings.selected.filter(item => item.book === title).length + ' 条 ×';
      button.setAttribute('aria-label','移除「' + title + '」的所有已选条目');
      button.onclick = () => {
        settings.selected = settings.selected.filter(item => item.book !== title);
        changed();
        drawRows();
      };
      picked.append(button);
    }
  }

  async function updateEstimate() {
    const id = ++estimateId;
    if (!section.open || !section.isConnected || section.closest('fieldset')?.disabled) return;
    preview.textContent = '正在估算本次输入…';
    try {
      const result = await estimate(settings,previewBooks);
      if (id === estimateId) preview.textContent = result;
    } catch (error) {
      if (id === estimateId) preview.textContent = error.message;
    }
  }

  function changed() {
    try {
      save(normalizeReferences(settings));
      refresh();
      void updateEstimate();
    } catch (error) {
      preview.textContent = error.message;
    }
  }

  function drawRows() {
    const term = search.value.trim().toLowerCase();
    const filtered = term ? entries.filter(item => (item.label + ' ' + item.content).toLowerCase().includes(term)) : entries;
    const selected = new Set(settings.selected.filter(item => item.book === book.value).map(item => item.id));
    const rows = filtered.slice(0,shown).map(entry => {
      const row = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = selected.has(entry.id);
      input.addEventListener('change',() => {
        if (input.checked) settings.selected.push({book:entry.book,id:entry.id});
        else settings.selected = settings.selected.filter(item => item.book !== entry.book || item.id !== entry.id);
        changed();
      });
      const name = document.createElement('span');
      name.textContent = entry.label;
      row.append(input,name);
      return row;
    });
    list.replaceChildren(...rows);
    more.hidden = filtered.length <= shown;
    if (book.value) note.textContent = filtered.length ? '共 ' + filtered.length + ' 条可选' : '没有匹配的可用条目。';
  }

  section.addEventListener('change',event => {
    const input = event.target;
    if (input.dataset.source) settings[input.dataset.source] = input.checked;
    else if (input === budget) settings.mode = budget.value;
    else if (input === custom) {
      const n = Number(custom.value);
      settings.custom = Math.min(32000,Math.max(500,Math.round(n || 4000)));
      custom.value = settings.custom;
    } else return;
    changed();
  });
  section.addEventListener('toggle',() => {
    if (!section.open) previewBooks.clear();
    void updateEstimate();
  });
  picker.addEventListener('toggle',async () => {
    if (!picker.open || book.options.length) return;
    book.disabled = true;
    note.textContent = '正在读取酒馆的世界书列表…';
    try {
      const names = await bookNames(ctx);
      if (names.length) book.replaceChildren(new Option('请选择世界书',''),...names.map(name => new Option(name,name)));
      note.textContent = names.length ? '' : '暂无可选的世界书。';
    } catch (error) { note.textContent = error.message; }
    finally { book.disabled = false; }
  });
  book.addEventListener('change',async () => {
    const id = ++request;
    entries = [];
    shown = 40;
    search.parentElement.hidden = true;
    search.value = '';
    drawRows();
    note.textContent = '';
    if (!book.value) return;
    note.textContent = '正在读取条目…';
    try {
      const items = await loadBook(ctx,book.value);
      if (id !== request) return;
      entries = items;
      previewBooks.set(book.value,new Map(items.map(entry => [entry.id,entry])));
      search.parentElement.hidden = !entries.length;
      drawRows();
    } catch (error) { if (id === request) note.textContent = error.message; }
  });
  search.addEventListener('input',() => { shown = 40; drawRows(); });
  more.addEventListener('click',() => { shown += 40; drawRows(); });
  refresh();
  return newCount => {
    count = newCount;
    refresh();
    void updateEstimate();
  };
}

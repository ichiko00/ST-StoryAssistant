// Extract short memory excerpts from the host's assembled story request. Never retain the full prompt.
const memoryName = /(?:^|[._\s-])(?:memory|summary|summarize|recap|mem0|engram)(?:$|[._\s-])|记忆|摘要|前情/i;
const wrappedMemory = /<(memory|past_events|chat_summary|story_memory|story_summary|chat_memory|long_term_memory|memory_summary|conversation_summary|剧情摘要|长[期程]记忆|剧情记忆|前情提要)(?:\s[^<>]*)?>([\s\S]*?)<\/\1\s*>/gi;
export const memoryLimit = 1600;

const compact = raw => raw.replace(/\s+/g, ' ').trim();

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap(part => typeof part?.text === 'string' ? [part.text] : []).join('\n');
}

export function extractSentMemory(data, extensionPrompts = {}) {
  const messages = Array.isArray(data?.messages) ? data.messages : typeof data?.prompt === 'string'
    ? [{role:'system', content:data.prompt}] : [];
  const candidates = Object.entries(extensionPrompts ?? {})
    .filter(([name, entry]) => memoryName.test(name) && typeof entry?.value === 'string')
    .map(([, entry]) => compact(entry.value))
    .filter(value => value.length >= 8);
  const excerpts = new Set();
  let used = 0;
  function add(raw) {
    const snippet = compact(raw).slice(0, memoryLimit - used);
    if (!snippet || [...excerpts].some(value => value.includes(snippet) || snippet.includes(value))) return;
    excerpts.add(snippet);
    used += snippet.length + 1;
  }
  for (const message of messages) {
    if (used >= memoryLimit) break;
    const raw = textParts(message?.content);
    if (!raw) continue;
    if (candidates.length) {
      const actual = compact(raw);
      for (const value of candidates) if (used < memoryLimit && actual.includes(value)) add(value);
    }
    if (used < memoryLimit && message.role === 'system') {
      if (memoryName.test(message.name || '')) add(raw);
      else for (const [, , memory] of raw.matchAll(wrappedMemory)) {
        if (used >= memoryLimit) break;
        add(memory);
      }
    }
  }
  return [...excerpts].join('\n');
}

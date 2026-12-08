// Progress is derived from markers on the currently selected replies, so swipes and deletions can undo it.
const keyPattern = /^[a-z0-9]{8,32}$/;
export const normalizeProgressKey = value => typeof value === 'string' && keyPattern.test(value) ? value : '';

export function restartProgress(state) {
  const random = globalThis.crypto.getRandomValues(new Uint32Array(2));
  const progressKey = Array.from(random, part => part.toString(36).padStart(7,'0')).join('');
  const {completed, ...rest} = state;
  return {...rest, progressKey, verified:[]};
}

export function chapterMarker(key, stage) {
  return '<!--sa-done:' + key + ':' + (stage + 1) + '-->';
}

const completionLine = /^[ \t]*<!--\s*sa-done:([a-z0-9]{8,32}):(\d{1,2})\s*-->$/;

function hasCompletion(raw, key, stage) {
  if (typeof raw !== 'string' || !raw.includes('sa-done:')) return false;
  const reply = raw.trimEnd(), lastBreak = reply.lastIndexOf('\n');
  if (lastBreak < 1) return false;
  const match = completionLine.exec(reply.slice(lastBreak + 1));
  return match?.[1] === key && Number(match[2]) === stage + 1 && Boolean(reply.slice(0,lastBreak).trim());
}

export function stripChapterMarkers(text) {
  return text.replace(/<!--\s*sa-done:[a-z0-9]{8,32}:\d{1,2}\s*-->/g, '');
}

export function replySource(message, floor) {
  return String(message?.send_date ?? message?.gen_started ?? ('floor:' + floor)).slice(0,100);
}

export function replyHash(raw) {
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) hash = Math.imul(hash ^ raw.charCodeAt(i),16777619);
  return raw.length + ':' + (hash >>> 0).toString(36);
}

export function normalizeVerified(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => Number.isInteger(item?.stage) && item.stage >= 0
    && typeof item.source === 'string' && item.source.length <= 100
    && typeof item.hash === 'string' && /^\d+:[a-z0-9]+$/.test(item.hash))
    .map(({stage, source, hash}) => ({stage, source, hash}));
}

function checkedReplies(verified) {
  const sources = new Map();
  for (const {stage, source, hash} of verified || []) {
    const key = stage + '|' + source;
    if (!sources.has(key)) sources.set(key,new Set());
    sources.get(key).add(hash);
  }
  return sources;
}

export function chapterProgress(state, chat, generationType) {
  if (!state.plan || !state.progressKey) return state;
  const last = chat.at(-1);
  const replacing = ['regenerate','swipe','continue'].includes(generationType) && last && !last.is_user && !last.is_system;
  const chapterCount = state.plan.stages.length;
  const end = chat.length - Number(Boolean(replacing));
  const checked = checkedReplies(state.verified);
  let stage = state.stage;
  for (let index = 0; index < end; index++) {
    const message = chat[index];
    if (!message || message.is_user || message.is_system || typeof message.mes !== 'string') continue;
    const receipts = checked.get(stage + '|' + replySource(message,index));
    if (!hasCompletion(message.mes, state.progressKey, stage) && !receipts?.has(replyHash(message.mes))) continue;
    if (stage === chapterCount - 1) return {...state, stage, completed:true};
    stage++;
  }
  return stage === state.stage ? state : {...state, stage};
}

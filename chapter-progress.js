// Progress is derived from markers on the currently selected replies, so swipes and deletions can undo it.
const keyPattern = /^[a-z0-9]{8,32}$/;
export const normalizeProgressKey = value => typeof value === 'string' && keyPattern.test(value) ? value : '';

export function restartProgress(state) {
  const random = globalThis.crypto.getRandomValues(new Uint32Array(2));
  const progressKey = Array.from(random, part => part.toString(36).padStart(7,'0')).join('');
  const {completed, ...rest} = state;
  return {...rest, progressKey};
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

export function chapterProgress(state, chat, generationType) {
  if (!state.plan || !state.progressKey) return state;
  const last = chat.at(-1);
  const replacing = ['regenerate','swipe','continue'].includes(generationType) && last && !last.is_user && !last.is_system;
  const chapterCount = state.plan.stages.length;
  const end = chat.length - Number(Boolean(replacing));
  let stage = state.stage;
  for (let index = 0; index < end; index++) {
    const message = chat[index];
    if (!message || message.is_user || message.is_system || !hasCompletion(message.mes, state.progressKey, stage)) continue;
    if (stage === chapterCount - 1) return {...state, stage, completed:true};
    stage++;
  }
  return stage === state.stage ? state : {...state, stage};
}

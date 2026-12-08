// The activity page: opens when the extension's icon is clicked. It shows what the worker and the
// native host report and has one button, which withdraws permission. Everything from outside
// (site names, URLs, error text) is only ever set as text, never as HTML.
import type { LogEntry, LogReply } from '../shared/protocol.js';
import type { Overview } from './permits.js';

type State = Overview & { connected: boolean; log?: LogReply['log'] };

const korean = navigator.language.startsWith('ko');
const t = (ko: string, en: string) => (korean ? ko : en);
const LEVEL: Record<string, string> = {
  block: t('차단', 'blocked'),
  ask: t('물어보기', 'ask first'),
  read: t('읽기', 'read'),
  write: t('읽기+쓰기', 'read and write'),
  auto: t('확인 없이 쓰기', 'write without asking'),
};

const byId = (name: string) => document.getElementById(name)!;
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
}
const row = (...cells: HTMLElement[]) => {
  const el = element('div', '', 'row');
  el.append(...cells);
  return el;
};

/** What one line of the log was about, in a few words. */
function describe(entry: LogEntry): { what: string; detail: string; refused: boolean } {
  const text = (name: string) => (typeof entry[name] === 'string' ? (entry[name] as string) : '');
  if (typeof entry.tool === 'string') {
    const parts = [text('site'), text('url'), text('ref'), text('path'), entry.chars === undefined ? '' : t(`${String(entry.chars)}자 입력`, `${String(entry.chars)} characters`), text('text'), text('key'), text('to'), text('dialog')];
    const refused = entry.ok === false;
    return { what: entry.tool, detail: [...parts.filter(Boolean), refused ? text('error') : ''].filter(Boolean).join('  ·  '), refused };
  }
  const answer = text('answer');
  const refused = ['block', 'deny', 'reject', 'no answer'].includes(answer);
  switch (entry.event) {
    case 'site-question':
      return { what: t('사이트 질문', 'site question'), detail: `${text('site')} → ${answer}`, refused };
    case 'write-question':
      return { what: t('쓰기 질문', 'write question'), detail: `${text('site')} → ${answer}`, refused };
    case 'upload-question':
      return { what: t('업로드 질문', 'upload question'), detail: `${text('path')} → ${text('site')} → ${answer}`, refused };
    case 'upload-allowed':
      return { what: t('업로드(안 물음)', 'upload, not asked'), detail: `${text('path')} → ${text('site')}  ·  ${text('by')}`, refused: false };
    case 'rules-raise':
    case 'rules-lowered': {
      const changes = Array.isArray(entry.changes) ? (entry.changes as { site: string; from: string; to: string }[]).map((c) => `${c.site}: ${c.from} → ${c.to}`).join(', ') : '';
      return { what: entry.event === 'rules-raise' ? t('규칙 올리기', 'rules raised') : t('규칙 내림', 'rules lowered'), detail: answer ? `${changes} → ${answer}` : changes, refused };
    }
    case 'write-allowances-cleared':
      return { what: t('허용 취소', 'withdrawn'), detail: text('why'), refused: false };
    default:
      return { what: String(entry.event ?? '?'), detail: text('error') || text('site'), refused: text('error') !== '' };
  }
}

function show(state: State): void {
  byId('status').textContent = state.connected ? t('호스트 연결됨', 'host connected') : t('호스트 연결 안 됨', 'host not connected');
  byId('status').className = state.connected ? 'good' : 'bad';

  const problems = byId('problems');
  problems.replaceChildren();
  if (state.rulesStatus !== 'ok') problems.append(element('p', state.rulesStatus, 'bad'));
  if (state.log?.configProblem) problems.append(element('p', `config.json: ${state.log.configProblem}`, 'bad'));
  if (!state.connected) problems.append(element('p', t('터미널에서 npm run setup 을 실행한 뒤 확장을 새로고침하세요.', 'Run `npm run setup` in a terminal, then reload the extension.'), 'note'));

  // The name of this Chrome profile. Not overwritten while the user is typing in it.
  byId('profile-label').textContent = t('이 크롬 프로필의 이름', 'Name of this Chrome profile');
  byId('profile-save').textContent = t('바꾸기', 'Rename');
  const name = byId('profile') as HTMLInputElement;
  if (document.activeElement !== name) name.value = state.profile;
  if (byId('profile-note').className !== 'bad') {
    byId('profile-note').textContent = t(
      `크롬 프로필이 여럿일 때 에이전트가 이 이름으로 구분합니다. 영문 소문자, 숫자, - 만 쓸 수 있습니다. ~/.web-hands/rules.${state.profile}.json 파일을 만들면 이 프로필만 그 규칙을 씁니다.`,
      `With more than one Chrome profile, the agent tells them apart by this name. Lowercase letters, digits and "-" only. If ~/.web-hands/rules.${state.profile}.json exists, this profile uses those rules and not rules.json.`,
    );
  }

  // What the agent may do without asking: for 15 minutes, or for good.
  byId('allowed-title').textContent = t('묻지 않고 하는 것', 'What the agent does without asking');
  const allowed = byId('allowed');
  allowed.replaceChildren();
  const left = (until: number) => t(`${Math.max(1, Math.ceil((until - Date.now()) / 60_000))}분 남음`, `${Math.max(1, Math.ceil((until - Date.now()) / 60_000))} min left`);
  const undo = (label: string, message: object) => {
    const el = element('button', label);
    el.addEventListener('click', () => void chrome.runtime.sendMessage(message).then(load));
    return el;
  };
  const always = state.stopped ? t('항상(지금은 물음)', 'always (asking for now)') : t('항상', 'always');
  for (const [site, until] of Object.entries(state.writeUntil)) allowed.append(row(element('span', t(`쓰기  ${site}`, `write  ${site}`), 'mono grow'), element('span', left(until), 'note')));
  for (const [site, level] of Object.entries(state.rules.sites)) {
    if (level === 'auto') allowed.append(row(element('span', t(`쓰기  ${site}`, `write  ${site}`), 'mono grow'), element('span', always, 'note'), undo(t('묻기로', 'Ask first'), { panel: 'ask-first', site })));
  }
  for (const { site, folder, until } of state.uploadUntil) allowed.append(row(element('span', t(`업로드  ${folder} → ${site}`, `upload  ${folder} → ${site}`), 'mono grow'), element('span', left(until), 'note')));
  for (const { site, folder } of state.uploadFolders) {
    allowed.append(row(element('span', t(`업로드  ${folder} → ${site}`, `upload  ${folder} → ${site}`), 'mono grow'), element('span', always, 'note'), undo(t('지우기', 'Remove'), { panel: 'forget-folder', site, folder })));
  }
  if (allowed.children.length === 0) {
    allowed.append(element('div', t('없음. 쓰거나 올리려고 하면 물어봅니다.', 'Nothing. It will ask before writing or uploading.'), 'note'));
  } else {
    if (state.stopped) allowed.append(element('div', t('전부 취소한 상태입니다. "항상"으로 둔 것도 다시 허용하거나 크롬을 다시 켤 때까지 물어봅니다.', 'Everything was withdrawn. What is set to "always" asks too, until you allow it again or restart Chrome.'), 'note'));
    allowed.append(undo(t('전부 취소', 'Withdraw all'), { panel: 'stop' }));
  }

  byId('rules-title').textContent = `${t('적용 중인 규칙', 'Rules in force')} (${state.rulesFile})`;
  const rules = byId('rules');
  rules.replaceChildren(row(element('span', t('목록에 없는 사이트', 'sites not listed'), 'grow'), element('span', LEVEL[state.rules.default] ?? state.rules.default, 'note')));
  for (const [site, level] of Object.entries(state.rules.sites)) {
    rules.append(row(element('span', site, 'mono grow'), element('span', LEVEL[level] ?? level, level === 'block' ? 'bad' : 'note')));
  }

  byId('log-title').textContent = t('최근 동작', 'Recent activity');
  byId('only-refused-label').textContent = t('막힌 것만', 'refused only');
  const onlyRefused = (byId('only-refused') as HTMLInputElement).checked;
  const log = byId('log');
  log.replaceChildren();
  const entries = (state.log?.entries ?? []).map((entry) => ({ entry, ...describe(entry) })).filter((line) => !onlyRefused || line.refused);
  for (const line of entries.reverse()) {
    const when = new Date(String(line.entry.ts));
    const time = Number.isNaN(when.getTime()) ? '' : when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    const detail = element('span', line.detail, `mono grow${line.refused ? ' bad' : ''}`);
    detail.title = `${when.toLocaleString()}\n${line.detail}`;
    log.append(row(element('span', time, 'time mono'), element('span', line.what, 'what'), detail));
  }
  if (entries.length === 0) log.append(element('div', state.log ? t('기록이 없습니다.', 'Nothing yet.') : t('기록을 읽지 못했습니다.', 'The log could not be read.'), 'note'));

  byId('foot').textContent = state.log
    ? t(
        `기록은 ${state.log.keepDays}일 동안 ~/.web-hands/log 에 보관합니다. 입력한 내용은 ${state.log.logText ? '기록합니다' : '기록하지 않고 글자 수만 남깁니다'}. (~/.web-hands/config.json)`,
        `The log is kept for ${state.log.keepDays} days in ~/.web-hands/log. Typed text is ${state.log.logText ? 'recorded' : 'not recorded, only its length'}. (~/.web-hands/config.json)`,
      )
    : '';
}

let last: State | undefined;
async function load(): Promise<void> {
  last = (await chrome.runtime.sendMessage({ panel: 'load' })) as State;
  show(last);
}
byId('only-refused').addEventListener('change', () => last && show(last));
byId('profile-save').addEventListener('click', async () => {
  const error = (await chrome.runtime.sendMessage({ panel: 'rename', name: (byId('profile') as HTMLInputElement).value.trim() })) as string | null;
  byId('profile-note').className = error ? 'bad' : 'note';
  if (error) byId('profile-note').textContent = error;
  (byId('profile') as HTMLInputElement).blur();
  await load();
});
void load();

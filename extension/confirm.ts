// The confirmation window. It shows one question from the service worker and sends back the button
// pressed. Text from outside (site names, URLs) is only ever set as text, never as HTML.
import type { Prompt } from './permits.js';

const korean = navigator.language.startsWith('ko');
const t = (ko: string, en: string) => (korean ? ko : en);

const LEVEL: Record<string, string> = {
  block: t('차단', 'blocked'),
  ask: t('물어보기', 'ask first'),
  read: t('읽기', 'read'),
  write: t('읽기+쓰기', 'read and write'),
  auto: t('확인 없이 쓰기', 'write without asking'),
};

const id = location.hash.slice(1);
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = '') => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
};
const byId = (name: string) => document.getElementById(name)!;

function button(label: string, answer: string): HTMLButtonElement {
  const el = element('button', label);
  el.addEventListener('click', () => void chrome.runtime.sendMessage({ id, type: 'answer', answer }));
  return el;
}

void chrome.runtime.sendMessage({ id, type: 'load' }).then((prompt: Prompt | undefined) => {
if (!prompt) {
  byId('title').textContent = t('이 질문은 이미 끝났습니다.', 'This question is no longer open.');
} else if (prompt.kind === 'site') {
  byId('title').textContent = t('AI 에이전트가 처음 가는 사이트를 열려고 합니다', 'The AI agent wants to use a site for the first time');
  byId('body').append(element('div', prompt.host, 'box big'), element('div', prompt.url, 'box'));
  byId('buttons').append(
    button(t('차단', 'Block'), 'block'),
    button(t('읽기만 허용', 'Allow reading'), 'read'),
    button(t('읽기+쓰기 허용', 'Allow reading and writing'), 'write'),
  );
  byId('note').textContent = t(
    '고른 답은 rules.json에 저장됩니다. 창을 닫으면 이번 요청만 거부하고 저장하지 않습니다.',
    'Your choice is saved in rules.json. Closing this window refuses this one request and saves nothing.',
  );
} else if (prompt.kind === 'write') {
  byId('title').textContent = t('AI 에이전트가 이 사이트에서 조작하려고 합니다', 'The AI agent wants to act on this site');
  byId('body').append(element('div', prompt.host, 'box big'), element('div', prompt.action, 'box'));
  byId('buttons').append(
    button(t('거부', 'Refuse'), 'deny'),
    button(t('이번만 허용', 'Allow this once'), 'once'),
    button(t('15분간 허용', 'Allow for 15 minutes'), 'allow'),
  );
  byId('note').textContent = t(
    '시킨 일이 아니라면 거부하세요. 15분간 허용을 누르면 이 사이트에서는 그동안 다시 묻지 않습니다.',
    'Refuse this unless it is what you asked for. "Allow for 15 minutes" stops the questions for this site for that long.',
  );
} else if (prompt.kind === 'upload') {
  byId('title').textContent = t('AI 에이전트가 이 컴퓨터의 파일을 올리려고 합니다', 'The AI agent wants to upload a file from this computer');
  const size = prompt.size < 1024 * 1024 ? `${Math.max(1, Math.round(prompt.size / 1024))} KB` : `${(prompt.size / 1024 / 1024).toFixed(1)} MB`;
  byId('body').append(element('div', `${prompt.path}  (${size})`, 'box big'), element('div', `→ ${prompt.host}   ${prompt.action}`, 'box'));
  if (prompt.hidden) byId('body').append(element('p', t('⚠ 숨김 폴더나 숨김 파일입니다. 키나 설정 파일일 수 있습니다.', '⚠ This is a hidden file or inside a hidden folder. It may hold keys or settings.'), 'warn'));
  byId('buttons').append(button(t('거부', 'Refuse'), 'deny'), button(t('이 파일 올리기 허용', 'Allow uploading this file'), 'allow'));
  byId('note').textContent = t(
    '올리라고 시킨 파일이 맞는지 경로를 확인하세요. 업로드는 매번 묻습니다.',
    'Check that this is the file you asked to upload. Uploads are asked about every time.',
  );
} else {
  byId('title').textContent = t('rules.json이 바뀌어 권한이 늘어납니다', 'rules.json changed and would give more permission');
  const list = element('div', '', 'box');
  for (const change of prompt.changes) {
    const site = change.site === 'default' ? t('목록에 없는 모든 사이트', 'every site not listed') : change.site;
    list.append(element('div', `${site}: ${LEVEL[change.from]} → ${LEVEL[change.to]}`));
  }
  byId('body').append(list);
  byId('buttons').append(button(t('거부', 'Reject'), 'reject'), button(t('승인', 'Approve'), 'approve'));
  byId('note').textContent = t(
    '직접 바꾼 것이 아니라면 거부하세요. 승인하기 전까지는 예전 규칙이 적용됩니다.',
    'Reject this unless you made the change yourself. Until you approve, the old rules stay in force.',
  );
}
});
// No button is focused on purpose: a key press meant for another window must not answer the question.

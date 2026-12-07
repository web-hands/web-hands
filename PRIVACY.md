# Privacy

web-hands has no server. It collects nothing and sends nothing to its authors or to anyone else. There is no telemetry, no analytics and no update check.

## Where page content goes

When the agent reads a page, the content (the outline, the text, a screenshot) travels from the Chrome extension to the native host to the MCP server, all on your machine, and from there to the AI tool you connected. What that tool does with it, including whether it is sent to a model provider and how long it is kept, follows that tool's policy, not this one.

Pages are read only on sites your rules allow, and only in tabs the agent opened. Values of password fields are never read.

## What is kept on your machine

Everything is under `~/.web-hands/`, readable only by your user account:

- `rules.json`: your site rules, and `rules.<name>.json` if you gave a Chrome profile rules of its own.
- `hosts/`: one socket per connected Chrome profile, for the parts of web-hands to talk to each other. Nothing is stored in it.
- `config.json`: two settings for the log.
- `log/`: the activity log, one file per day, deleted after `keepDays` days (30 by default). Each line records a tool call, a refusal, or a question you were asked and your answer. It includes the name you gave the Chrome profile, the full address of pages the agent opened or moved to, the reference of the element acted on, and the path of a file offered for upload. Typed text is recorded as a character count only, unless you turn `logText` on; then the text itself is recorded, including anything typed into password fields. Page content and screenshots are never logged.

The extension keeps the rules in force and the tabs of the current sessions in Chrome's extension storage, on this machine.

## Removing it

Remove the extension, and delete `~/.web-hands` and `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.web_hands.host.json`. Nothing else is stored.

---

# 개인정보

web-hands에는 서버가 없습니다. 아무것도 수집하지 않고, 만든 사람에게든 다른 누구에게든 아무것도 보내지 않습니다. 사용 통계 수집, 분석, 업데이트 확인이 없습니다.

## 페이지 내용이 가는 곳

에이전트가 페이지를 읽으면 그 내용(요소 목록, 본문, 스크린샷)은 크롬 확장에서 네이티브 호스트, MCP 서버로 전달됩니다. 여기까지는 전부 내 컴퓨터 안입니다. 그다음 사용자가 연결한 AI 도구로 전달됩니다. 그 도구가 내용을 어떻게 다루는지(모델 제공자에게 보내는지, 얼마나 보관하는지)는 이 문서가 아니라 그 도구의 정책을 따릅니다.

페이지는 규칙이 허용한 사이트에서, 에이전트가 연 탭에서만 읽습니다. 비밀번호 칸의 값은 읽지 않습니다.

## 내 컴퓨터에 남는 것

전부 `~/.web-hands/` 아래에 있고 내 계정만 읽을 수 있습니다.

- `rules.json`: 사이트 규칙. 크롬 프로필에 따로 규칙을 줬다면 `rules.<이름>.json`도 있습니다.
- `hosts/`: 연결된 크롬 프로필마다 소켓 하나. web-hands의 부분들이 서로 통신하는 데 쓰고, 저장되는 것은 없습니다.
- `config.json`: 기록에 관한 설정 두 가지
- `log/`: 동작 기록. 하루에 파일 하나이고 `keepDays`일(기본 30일)이 지나면 지웁니다. 한 줄에 도구 호출, 거부, 사용자에게 물은 질문과 답 중 하나가 적힙니다. 사용자가 붙인 크롬 프로필 이름, 에이전트가 열거나 이동한 페이지의 주소 전체, 조작한 요소의 번호, 업로드하려던 파일의 경로가 들어갑니다. 입력한 글자는 글자 수만 적습니다. `logText`를 켜면 내용도 적고, 비밀번호 칸에 입력한 것도 포함됩니다. 페이지 내용과 스크린샷은 기록하지 않습니다.

확장은 적용 중인 규칙과 현재 세션의 탭 목록을 크롬의 확장 저장소에 둡니다. 이것도 내 컴퓨터 안입니다.

## 지우기

확장을 삭제하고 `~/.web-hands`와 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.web_hands.host.json`을 지우면 됩니다. 다른 곳에 남는 것은 없습니다.

// coach-pwa 설정 — 공개 저장소에 올라가도 되는 값만 둔다.
// DROPBOX_APP_KEY는 PKCE 방식이라 공개돼도 된다 (App secret은 어디에도 넣지 않는다).
// REDIRECT_URI는 Dropbox App Console > Settings > Redirect URIs에 등록한 주소와 글자 하나까지 같아야 한다.
window.COACH_CONFIG = (() => {
  const local = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  return {
    DROPBOX_APP_KEY: '1uk2gejub1tqg4z',
    REDIRECT_URI: local ? `http://localhost:${location.port}/` : 'https://kwonsuhyeon.github.io/sh-coach/',
    // 앱 폴더(Apps/sh-coach) 안의 기준 경로. 개발 서버에서는 /test 아래만 써서 실제 기록과 섞이지 않게 한다.
    COACH_ROOT: local ? '/test' : '',
    DAY_CUTOFF_H: 3,   // daily-wiki와 같은 규칙: 새벽 3시 전은 어제
    WATER_GOAL: 7,     // 하루 물 목표(잔) — PC 요약 trend.waterGoal이 오면 그 값이 우선
    // 💬 코치 대화 (PRD tasks/prd-coach-chat.md) — 키는 여기 두지 않는다(폰에서 직접 넣고 암호화 저장)
    CHAT_API: 'https://api.anthropic.com/v1/messages',
    CHAT_MODEL: 'claude-sonnet-5-5',   // 호호 결정 2026-11-20
    CHAT_EFFORT: 'low',                // 짧은 대화라 low로 충분 — 생각 토큰(출력 요금)도 줄인다
    CHAT_MAX_TURNS: 12,                // 대화 하나에 요청 12번까지
    CHAT_MAX_DAILY: 60,                // 하루(새벽 3시 기준) 요청 60번까지
    // 🩺 몸 상담 (앱 v59) — 지침과 몸 기록은 요약으로만 온다. 여기에는 횟수·모델만 둔다
    FIT_MODEL: 'claude-sonnet-5-5',
    FIT_EFFORT: 'medium',              // 기록을 견주어 봐야 해서 짧은 대화보다 한 단계 높게
    FIT_MAX_TOKENS: 8000,
    FIT_MAX_TURNS: 20,                 // 상담 하나에 요청 20번까지 (하루 횟수는 CHAT_MAX_DAILY를 같이 쓴다)
    CHAT_KEEP_DAYS: 7,                 // 지난 대화를 이 폰에 두는 날 수 (PC·Dropbox로는 보내지 않는다)
    // 💬 코치가 먼저 묻기 (PRD tasks/prd-coach-nudge.md, 앱 v40)
    // (앱 v43부터 낮 알림은 예약하지 않는다 — 아래 🌱 5분 알림이 대신한다. 과업 확인 값은 코치 화면에서 계속 쓴다)
    NUDGE_CHECK_MIN: 20,               // 15분 과업을 고른 뒤 "뭐 봤어요?"를 묻기까지 (분)
    NUDGE_CHECK_MAX: 2,                // 확인 알림은 대화 하나에 이만큼까지
    TASK_MAX_LEN: 40,                  // 과업 한 줄 길이
    // 🌱 가라앉은 날에도 5분 (PRD tasks/prd-five-minute-action.md, 앱 v43)
    FIVE_HM: '14:00',                  // 이 시각까지 공부·약속·할 일 체크가 없으면 묻는다 (매일)
    FIVE_EVE_HM: '21:00',              // 저녁에 한 번 더
    NIGHT_START_H: 20, NIGHT_END_H: 6, // 🌙 하루 마감(앱 v63)을 처음 화면 맨 위에 보이는 시간. 새벽 3~6시에는 어제를 마감한다
    FIVE_MIN: 5,                       // 한 번에 재는 분
    FIVE_WEEK_MAX: 3,                  // 이번 주 일은 이만큼까지 후보로
    FIVE_WEEK_LEN: 60,                 // 이번 주 일 한 줄 길이
    VISION_WD: 0,                      // 미래 일기가 나오는 요일 (0=일)
    VISION_EVERY_WEEKS: 1,             // 미래 일기 주기 (1=매주, 2=2주에 한 번)
    VISION_SHOW_LEN: 120,              // 그림 한 대목을 화면에 보여 주는 길이
  };
})();

// SH 코치 (coach-pwa) — PC 없이 폰에서 쓰는 실행·회복 코치.
// 데이터: Dropbox 앱 폴더(Apps/sh-coach)에 이벤트 파일을 올리고, PC가 써 둔 snapshot.json을 읽는다.
// 폰 안에는 IndexedDB(kv: 토큰·스냅샷 / events: 내가 남긴 기록과 업로드 여부)만 둔다.
// PRD: sh_wiki/tasks/prd-mobile-coach-pwa.md (단계 1 기반 + 단계 2 화면: 쉬기·시작하기·정리하기)
'use strict';

const C = window.COACH_CONFIG;
const APP_VERSION = 'v63';   // sw.js의 VERSION과 함께 올린다 — 설정 창에 보여서 폰이 새 버전인지 확인할 수 있다
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const p2 = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const WD = ['일', '월', '화', '수', '목', '금', '토'];
function logicalNow() { const d = new Date(); if (d.getHours() < C.DAY_CUTOFF_H) d.setDate(d.getDate() - 1); return d; }
const today = () => ymd(logicalNow());
const nowHM = () => { const d = new Date(); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('on');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), 2200);
}

// ============ IndexedDB ============
const idb = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('sh-coach', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('events', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (store, mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction(store, mode); const s = t.objectStore(store);
      const out = fn(s);
      t.oncomplete = () => res(out && 'result' in out ? out.result : out); t.onerror = () => rej(t.error);
    });
  };
  return {
    get: k => tx('kv', 'readonly', s => s.get(k)),
    set: (k, v) => tx('kv', 'readwrite', s => s.put(v, k)),
    del: k => tx('kv', 'readwrite', s => s.delete(k)),
    putEvent: ev => tx('events', 'readwrite', s => s.put(ev)),
    events: () => tx('events', 'readonly', s => s.getAll()),
    delEvent: id => tx('events', 'readwrite', s => s.delete(id)),
  };
})();

// ============ Dropbox (OAuth PKCE) ============
const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randStr = n => b64url(crypto.getRandomValues(new Uint8Array(n)));

const dbx = {
  async login() {
    const verifier = randStr(48), state = randStr(12);
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    sessionStorage.setItem('pkce', JSON.stringify({ verifier, state }));
    const q = new URLSearchParams({ client_id: C.DROPBOX_APP_KEY, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256',
      redirect_uri: C.REDIRECT_URI, token_access_type: 'offline', state });
    location.href = 'https://www.dropbox.com/oauth2/authorize?' + q;
  },
  // 로그인에서 돌아왔을 때 (?code=…&state=…)
  async finishLogin() {
    const q = new URLSearchParams(location.search);
    if (!q.get('code') && !q.get('error')) return false;
    history.replaceState(null, '', location.pathname);
    if (q.get('error')) { toast('연결을 취소했어요'); return false; }
    let saved = null; try { saved = JSON.parse(sessionStorage.getItem('pkce')); } catch {}
    sessionStorage.removeItem('pkce');
    if (!saved || saved.state !== q.get('state')) { toast('연결을 다시 시도해 주세요'); return false; }
    const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({
      code: q.get('code'), grant_type: 'authorization_code', code_verifier: saved.verifier, client_id: C.DROPBOX_APP_KEY, redirect_uri: C.REDIRECT_URI }) });
    if (!r.ok) { toast('연결에 실패했어요'); return false; }
    const j = await r.json();
    await idb.set('auth', { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
    return true;
  },
  // 유효한 access token (만료됐으면 refresh token으로 새로 받는다). 연결이 끊겼으면 'revoked'를 던진다.
  async token() {
    const a = await idb.get('auth');
    if (!a) throw new Error('no-auth');
    if (a.access && a.exp > Date.now()) return a.access;
    const r = await fetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: a.refresh, client_id: C.DROPBOX_APP_KEY }) });
    if (r.status === 400 || r.status === 401) throw new Error('revoked');
    if (!r.ok) throw new Error('net');
    const j = await r.json();
    await idb.set('auth', { ...a, access: j.access_token, exp: Date.now() + (j.expires_in - 60) * 1000 });
    return j.access_token;
  },
  async call(url, headers, body) {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + await this.token(), ...headers }, body });
    if (r.status === 401) { await idb.set('auth', { ...(await idb.get('auth')), exp: 0 }); throw new Error('revoked'); }
    return r;
  },
  // 앱 폴더 기준 경로 (개발 서버는 /test 아래)
  path: p => (C.COACH_ROOT + p),
  async download(p) {
    const r = await this.call('https://content.dropboxapi.com/2/files/download', { 'Dropbox-API-Arg': JSON.stringify({ path: this.path(p) }) });
    if (r.status === 409) return null;   // 아직 없음 (PC가 한 번도 스냅샷을 안 씀)
    if (!r.ok) throw new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 80)}`);
    return r.text();
  },
  // mode=add: 같은 이름이 있으면 실패 → 덮어쓰지 않는다. 이미 올라간 파일이면(409 conflict) 성공으로 본다.
  async uploadNew(p, text) {
    const r = await this.call('https://content.dropboxapi.com/2/files/upload', {
      'Content-Type': 'application/octet-stream',
      'Dropbox-API-Arg': JSON.stringify({ path: this.path(p), mode: 'add', autorename: false, mute: true }),
    }, new TextEncoder().encode(text));
    if (r.ok) return true;
    if (r.status === 409 && /conflict/.test(await r.text())) return true;
    throw new Error('net');
  },
  // 클라우드 앱 폴더에 실제로 있는 파일 (설정 창 진단용 — PC Dropbox가 snapshot.json을 올렸는지 확인)
  async list(p = '') {
    const r = await this.call('https://api.dropboxapi.com/2/files/list_folder', { 'Content-Type': 'application/json' },
      JSON.stringify({ path: this.path(p) }));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()).entries.map(e => e['.tag'] === 'folder' ? e.name + '/' : `${e.name} (${(e.server_modified || '').slice(11, 16)} UTC)`);
  },
  async logout() {
    try { await this.call('https://api.dropboxapi.com/2/auth/token/revoke', {}); } catch {}
    await idb.del('auth');
  },
};

// ============ 이벤트 (폰 기록 1건 = Dropbox 파일 1개) ============
// 한 번에 여러 건(add·steps·decide)을 남겨도 시각이 겹치지 않게 1ms씩 민다 — 같은 초 + 무작위 이름이면 PC가 순서를 뒤섞었다
let lastTs = 0;
async function record(type, payload = {}, date = today()) {   // date: 🧺 어제·내일 탭에서 남기면 그 날 (ts·hm은 실제 입력 시각)
  const now = new Date(lastTs = Math.max(Date.now(), lastTs + 1));
  const id = randStr(9).replace(/[^A-Za-z0-9]/g, 'x');
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');   // 20261019T121055123Z — 이름순 = 시간순 (밀리초까지)
  const ev = { id, ts: now.getTime(), date, hm: nowHM(), type, payload, file: `/events/${stamp}-${id.slice(0, 4)}.json`, sent: false };
  await idb.putEvent(ev);
  render();
  flush();
  if (CALM_TYPES.includes(type) || FIVE_SYNC.includes(type)) syncPromisePush();   // 기록이 생긴 날의 🌱 14시 알림을 지운다
  return ev;
}

// ============ 종단간 암호화 (PC daily-wiki/server/coach-crypto.js와 같은 규칙) ============
// 열쇠 = PBKDF2-SHA256(암호 문구, "sh-coach-v1", 200,000회) → AES-GCM 256. 문구는 저장하지 않고,
// 꺼낼 수 없는(non-extractable) 열쇠 객체만 IndexedDB에 둔다. Dropbox에는 암호문만 올라간다.
const cryptoBox = {
  async derive(pass) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass.normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: new TextEncoder().encode('sh-coach-v1'), iterations: 200000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  },
  async seal(key, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
    return { v: 1, enc: 'aesgcm', iv: b64(iv), ct: b64(ct) };
  },
  async open(key, box) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct));   // 열쇠가 틀리면 예외
    return new TextDecoder().decode(pt);
  },
};
// ============ 💬 코치 대화 — Claude API 직접 호출 (앱 v38, PRD tasks/prd-coach-chat.md 단계 1) ============
// 키: 이 앱 전용 키(콘솔 워크스페이스 sh-coach, 월 한도). 암호 문구 열쇠로 AES-GCM 잠가 IndexedDB 'chatKey'에만 둔다.
//   events·snapshot·Dropbox·로그 어디에도 넣지 않는다. 화면엔 끝 4자만.
// 호출: SDK 대신 fetch — 빌드 없는 순수 JS라 SDK를 쓰려면 키가 있는 페이지에 외부 CDN 코드를 불러와야 해서 피했다.
// 제한: 대화 하나 C.CHAT_MAX_TURNS번 · 하루 C.CHAT_MAX_DAILY번. 실패해도 자동으로 다시 보내지 않는다(호호가 다시 누를 때만).
const chat = {
  turns: 0,
  async keyInfo() { const s = await idb.get('chatKey'); return s ? { tail: s.tail } : null; },
  async saveKey(raw) {
    const key = await idb.get('key'); if (!key) throw new Error('nokey');
    await idb.set('chatKey', { box: await cryptoBox.seal(key, raw), tail: raw.slice(-4) });
  },
  clearKey: () => idb.del('chatKey'),
  async apiKey() {   // 열쇠가 바뀌어 못 풀면 null — 설정에서 다시 넣게 한다
    const s = await idb.get('chatKey'), key = await idb.get('key');
    if (!s || !key) return null;
    try { return await cryptoBox.open(key, s.box); } catch { return null; }
  },
  daily() { const d = ls.get('chat.day'); return d && d.date === today() ? d.n : 0; },
  newConversation() { chat.turns = 0; },
  // 남은 횟수 확인 → 없으면 'turns' | 'daily'
  limitHit(max = C.CHAT_MAX_TURNS) { return chat.daily() >= C.CHAT_MAX_DAILY ? 'daily' : chat.turns >= max ? 'turns' : null; },
  // { system, messages, maxTokens, onText } → { text, stopReason }. 실패하면 Error(code) — code는 아래 errText의 키
  async send({ system, messages, maxTokens = 4096, onText, cache = false, model = C.CHAT_MODEL, effort = C.CHAT_EFFORT, maxTurns }) {
    const hit = chat.limitHit(maxTurns); if (hit) throw new Error(hit);
    if (!navigator.onLine) throw new Error('offline');
    const apiKey = await chat.apiKey(); if (!apiKey) throw new Error('nokey');
    chat.turns++; ls.set('chat.day', { date: today(), n: chat.daily() + 1 });   // 보내기 전에 센다 — 실패한 요청도 횟수에 든다
    let res;
    try {
      res = await fetch(C.CHAT_API, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2026-10-21',
          'anthropic-dangerous-direct-browser-access': 'true',   // 브라우저에서 직접 부를 때 필요 (공식 SDK dangerouslyAllowBrowser와 같은 헤더)
          'anthropic-beta': 'server-side-fallback-2026-07-01',    // 안전 분류기가 거절하면 서버가 다른 모델로 다시 돌린다
        },
        body: JSON.stringify({ model, max_tokens: maxTokens, stream: true, fallbacks: 'default',
          output_config: { effort }, ...(system ? { system } : {}), messages,
          ...(cache ? { cache_control: { type: 'ephemeral' } } : {}) }),   // 대화가 이어질 때 앞부분(규칙·성향·오늘 상황)을 캐시로 읽어 싸게
      });
    } catch { throw new Error('network'); }
    if (!res.ok) {
      let msg = ''; try { const j = await res.json(); msg = (j.error && (j.error.type + ' ' + j.error.message)) || ''; } catch {}
      if (res.status === 401) throw new Error('auth');
      if (res.status === 403) throw new Error('perm');
      if (res.status === 429) throw new Error('rate');
      if (/credit|spend|billing|balance|limit/i.test(msg)) throw new Error('spend');
      if (res.status >= 500) throw new Error('busy');
      throw new Error('http' + res.status);
    }
    // SSE: event/data 줄을 빈 줄 단위로 나눠 읽는다. 글자는 text_delta만 (생각 블록은 보여 주지 않는다)
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '', text = '', stopReason = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const data = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
        if (!data) continue;
        let ev; try { ev = JSON.parse(data); } catch { continue; }
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') { text += ev.delta.text; if (onText) onText(text); }
        else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) stopReason = ev.delta.stop_reason;
        else if (ev.type === 'error') throw new Error((ev.error && ev.error.type) === 'overloaded_error' ? 'busy' : 'stream');
      }
    }
    if (stopReason === 'refusal') throw new Error('refusal');
    return { text, stopReason };
  },
  // 오류 코드 → 한 줄. 키·응답 원문은 넣지 않는다
  errText(code) {
    return {
      offline: '인터넷이 연결되면 다시 눌러 주세요',
      network: '코치에게 닿지 못했어요. 인터넷을 확인하고 다시 눌러 주세요',
      nokey: '설정 > 💬 코치 대화에서 키를 넣어 주세요',
      auth: '키가 맞지 않아요. 설정에서 키를 다시 넣어 주세요',
      perm: '이 키로는 쓸 수 없어요. 콘솔에서 키를 확인해 주세요',
      rate: '잠깐 요청이 많았어요. 1분쯤 뒤에 다시 눌러 주세요',
      spend: '이번 달 한도에 닿았어요. 콘솔에서 한도를 올리면 다시 쓸 수 있어요',
      busy: '지금 Claude가 붐벼요. 조금 뒤에 다시 눌러 주세요',
      refusal: '이 이야기는 코치가 답하지 못했어요. 말을 바꿔 다시 해 볼까요?',
      stream: '답을 받다가 끊겼어요. 다시 눌러 주세요',
      daily: '오늘 대화는 여기까지예요',
      turns: '이 대화는 여기까지예요. 새로 시작할 수 있어요',
    }[code] || `코치에게 닿지 못했어요 (${String(code).replace(/^http/, '오류 ')})`;
  },
  // 한도에 닿았을 때 기쁨 목록에서 하나 (US-703)
  joyLine() { const j = (state.snap && state.snap.joys) || []; return j.length ? `대신 이건 어때요: ${pick(j).text}` : ''; },
};

function b64(buf) { let s = ''; for (const c of new Uint8Array(buf)) s += String.fromCharCode(c); return btoa(s); }
function unb64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }

let flushing = false;
async function flush() {
  // 열쇠가 없으면 올리지 않는다 (평문을 Dropbox에 남기지 않게) — 폰 안에 모아 둔다
  const key = await idb.get('key');
  if (flushing || !navigator.onLine || !(await idb.get('auth')) || !key) { renderSync(); return; }
  flushing = true;
  try {
    const all = (await idb.events()).filter(e => !e.sent).sort((a, b) => a.ts - b.ts);
    for (const ev of all) {
      const { file, sent, ...body } = ev;
      await dbx.uploadNew(file, JSON.stringify(await cryptoBox.seal(key, JSON.stringify(body))));
      await idb.putEvent({ ...ev, sent: true });
    }
    state.revoked = false;
  } catch (e) {
    if (e.message === 'revoked') state.revoked = true;
  } finally {
    flushing = false;
    renderSync();
  }
}

// 오래된 기록 정리 — 올라간 지 14일 지난 것만 지운다 (화면의 "오늘 남긴 기록"과 목표 체크 상태에 쓰인다)
async function prune() {
  const cut = Date.now() - 14 * 86400000;
  for (const e of await idb.events()) if (e.sent && e.ts < cut) await idb.delEvent(e.id);
}

// ============ 스냅샷 (PC가 써 둔 요약) ============
const state = { snap: null, events: [], revoked: false, connected: false };

async function loadSnapshot() {
  state.snap = (await idb.get('snapshot')) || null;
  if (!navigator.onLine || !state.connected) return;
  try {
    const t = await dbx.download('/snapshot.json');
    state.snapErr = t ? '' : '없음';
    if (t) {
      const box = JSON.parse(t);
      const key = await idb.get('key');
      if (box.enc !== 'aesgcm') state.snapErr = 'PC가 아직 암호화 전 (PC 암호 문구 필요)';   // 평문 요약은 쓰지 않는다
      else if (!key) state.snapErr = '암호 문구 필요';
      else {
        try { state.snap = JSON.parse(await cryptoBox.open(key, box)); await idb.set('snapshot', state.snap); }
        catch { state.snapErr = '암호 문구가 PC와 달라요'; }
      }
    }
  } catch (e) {
    if (e.message === 'revoked') state.revoked = true;
    state.snapErr = e.message || String(e);   // 화면 아래에 보여 준다 (원인 찾기용)
  }
}

// ============ 화면 공통 ============
// 궁극 목표(호호): ① 기록의 꾸준함 ② 사소한 행복·즐거움을 놓치지 않기. 메인 = 🌿 쉬기 · ▶ 시작하기 · 🧺 정리하기 (단계 2)
function ago(iso) {
  if (!iso) return '';
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 60) return `${Math.max(m, 0)}분 전`;
  if (m < 60 * 24) return `${Math.round(m / 60)}시간 전`;
  return `${Math.round(m / 1440)}일 전`;
}
const ls = {   // 이 폰에서만 쓰는 작은 편의값 (지워져도 괜찮은 것만)
  get(k) { try { return JSON.parse(localStorage.getItem('coach.' + k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem('coach.' + k, JSON.stringify(v)); } catch {} },
};
const newTid = () => 't_' + randStr(6).replace(/[^A-Za-z0-9]/g, 'x');

// ============ 알람 · 타이머 (PRD: tasks/prd-coach-log-tabs-timer-alarm.md) ============
// 웹앱은 화면에 떠 있을 때만 울릴 수 있다 → 타이머가 도는 동안 Wake Lock으로 화면을 켜 둔다. 진동은 안드로이드만.
const ALARM = { freq: 880, beepMs: 250, gapMs: 150, beeps: 3, rounds: 2, pauseMs: 1000, vibrate: [400, 200, 400, 200, 400] };
const LAUNCH = { count: 5, delaySec: 10, nudgeAfter: 3 };   // 5초 시작 카운트다운 · 미루기 10초 · 3번째 미루기부터 "더 작게" 제안
const LATE_MS = 5000;   // 앱 밖에 있다 돌아왔을 때 이만큼 지난 알람은 울리지 않고 끝난 화면만 보여 준다
const PRAISE = {
  quick: ['잘했어요! 시작이 제일 어려운 거예요', '바로 시작했네요 👏', '좋아요, 5분만 가요'],
  late: ['미뤘다가도 시작했어요. 그게 진짜예요', '돌아왔네요, 잘했어요'],
};
const pick = list => list[Math.floor(Math.random() * list.length)];

// ============ 폰 푸시 (ntfy) — PRD: tasks/prd-selfcare-promise-push.md ============
// PC·앱이 꺼져 있어도 오도록 ntfy.sh 서버에 예약 발송을 맡긴다. 알림을 보내고 지우는 일은 이 객체만 한다
// (나중에 Firebase 등으로 바꿀 때 여기만 고친다). 본문은 공용 서버를 평문으로 지나므로 종류·첫 동작만 넣는다.
// JSON 발행에서 예약 시각은 `delay` 칸(Unix 초 문자열) — `at`은 무시되고 바로 보내진다(2026-10-25 확인).
const NTFY = { base: 'https://ntfy.sh', topicLen: 24, click: 'https://kwonsuhyeon.github.io/sh-coach/' };
const push = {
  topic() { return (ls.get('ntfy.topic') || '').trim(); },
  newTopic() { const a = 'abcdefghijklmnopqrstuvwxyz0123456789', r = crypto.getRandomValues(new Uint8Array(NTFY.topicLen)); return 'shc-' + Array.from(r, b => a[b % a.length]).join(''); },
  // at: Date 또는 ms(없으면 바로) · 돌려주는 값: 메시지 id (취소에 쓴다)
  async send({ title, message, at, priority = 3, tags = [], click = NTFY.click }) {
    const topic = push.topic(); if (!topic) throw new Error('ntfy 주제 이름이 없어요');
    const body = { topic, title, message, priority, tags, click };
    if (at) body.delay = String(Math.floor(+at / 1000));
    const r = await fetch(NTFY.base + '/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('ntfy ' + r.status);
    return (await r.json()).id;
  },
  async cancel(id) {
    const topic = push.topic(); if (!topic || !id) return;
    await fetch(`${NTFY.base}/${encodeURIComponent(topic)}/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  },
};
const fmt = ms => `${Math.floor(ms / 60000)}:${p2(Math.floor(ms / 1000) % 60)}`;
const alarmOpt = () => ({ sound: ls.get('alarm.sound') !== false, vibe: ls.get('alarm.vibe') !== false });

// AudioContext는 사용자가 누른 순간에 만들어야 소리가 난다 → #main 클릭마다 unlockAudio()
let actx = null;
function unlockAudio() {
  try { actx = actx || new (window.AudioContext || window.webkitAudioContext)(); if (actx.state === 'suspended') actx.resume(); } catch {}
}
// notes: [[주파수, 시작(초), 길이(초)], …]
function chime(notes) {
  if (!alarmOpt().sound) return;
  unlockAudio(); if (!actx) return;
  const t0 = actx.currentTime + 0.02;
  for (const [freq, at, dur] of notes) {
    const o = actx.createOscillator(), g = actx.createGain();
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0 + at);
    g.gain.exponentialRampToValueAtTime(0.3, t0 + at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
    o.connect(g).connect(actx.destination); o.start(t0 + at); o.stop(t0 + at + dur + 0.02);
  }
}
function buzz(pattern) { if (alarmOpt().vibe && navigator.vibrate) navigator.vibrate(pattern); }
function alarm() {
  const step = (ALARM.beepMs + ALARM.gapMs) / 1000, round = ALARM.beeps * step + ALARM.pauseMs / 1000, notes = [];
  for (let r = 0; r < ALARM.rounds; r++) for (let b = 0; b < ALARM.beeps; b++) notes.push([ALARM.freq, r * round + b * step, ALARM.beepMs / 1000]);
  chime(notes); buzz(ALARM.vibrate);
}
const countFx = () => { chime([[660, 0, 0.05]]); buzz(60); };              // 카운트다운 숫자가 줄 때
const rewardFx = () => { chime([[660, 0, 0.15], [990, 0.15, 0.2]]); buzz([80, 60, 80]); };   // 시작 보상 (상승 두 음)

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && 'wakeLock' in navigator && !document.hidden) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });   // 화면을 벗어나면 브라우저가 푼다 → 돌아오면 clock()이 다시 요청
    } else if (!on && wakeLock) { const w = wakeLock; wakeLock = null; await w.release(); }
  } catch { wakeLock = null; }
}
const addDaysStr = (date, n) => { const d = new Date(date + 'T12:00:00'); d.setDate(d.getDate() + n); return ymd(d); };

// PC가 아직 반영하지 않은 내 기록 (스냅샷 위에 덧씌운다)
function pendingEvents(types) {
  const merged = new Set((state.snap && state.snap.merged_ids) || []);
  const since = state.snap && !state.snap.merged_ids ? new Date(state.snap.generated_at).getTime() : 0;   // 옛 스냅샷 호환
  return state.events.filter(e => types.includes(e.type) && !merged.has(e.id) && e.ts > since).sort((a, b) => a.ts - b.ts);
}

// ============ 할 일 (PC daily-wiki/server/coach-tasks.js와 같은 규칙) ============
const DECISION = { now: '진행', later: '오늘 나중에', date: '예약', hold: '보류', drop: '하지 않음' };
const RESULT_STATUS = { 완료: '완료', 일부: '열림', 못함: '열림', '의도적으로 안 함': '하지 않음' };
const OBSTACLES = ['막막함', '상대 반응 걱정', '자료 없음', '피곤함', '노트북이 필요함'];
const REVIEW_OBSTACLES = ['피로', '시간', '장소·도구', '감정', '할 일이 막연함', '기타'];
const FALLBACK_TEMPLATES = [{ id: 'other', version: 0, name: '기타', keywords: [], obstacles: {}, steps: [
  { text: '끝났을 때 모습 한 줄로 적기', min: 1 }, { text: '지금 바로 할 수 있는 가장 작은 행동 적기', min: 1 }, { text: '그 행동 5분만 하기', min: 5 }] }];
const parseStamp = s => { const m = String(s || '').match(/^(\d{4}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?/); return m ? new Date(`${m[1]}T${m[2] || '00:00'}:00`).getTime() : 0; };

function tasksNow() {
  const map = new Map(((state.snap && state.snap.tasks) || []).map(t => [t.id, { ...t, steps: t.steps.map(s => ({ ...s })), reviews: [...(t.reviews || [])],
    decidedTs: parseStamp(t.decided), reviewedTs: Math.max(0, ...(t.reviews || []).map(r => parseStamp(r.at))) }]));
  for (const e of pendingEvents(['task-add', 'task-steps', 'task-decide', 'task-step', 'task-review'])) {
    const p = e.payload; let t = map.get(p.tid);
    if (e.type === 'task-add') { if (!t) map.set(p.tid, { id: p.tid, title: p.title, kind: p.kind || '', status: '열림', steps: [], reviews: [], created: e.date, decidedTs: 0, reviewedTs: 0 }); continue; }
    if (!t) continue;
    if (e.type === 'task-steps') { t.steps = p.steps.map(s => ({ ...s })); t.template = p.template; }
    else if (e.type === 'task-decide') { t.status = DECISION[p.decision]; t.when = p.when || ''; t.decidedTs = e.ts; }
    else if (e.type === 'task-step' && t.steps[p.i]) t.steps[p.i].done = p.done;
    else if (e.type === 'task-review') { t.reviews.push({ at: `${e.date} ${e.hm}`, result: p.result }); t.reviewedTs = e.ts; t.status = RESULT_STATUS[p.result]; if (p.result === '완료') t.steps.forEach(s => { s.done = true; }); }
  }
  return [...map.values()];
}
const openTasks = () => tasksNow().filter(t => !['완료', '하지 않음'].includes(t.status));
const baseTemplates = () => (state.snap && state.snap.templates && state.snap.templates.length ? state.snap.templates : FALLBACK_TEMPLATES);
// 활동 첫 동작 사전(wiki/coach/activities.md) — 제목에 키워드가 있으면 일반 템플릿보다 먼저 쓴다
const activities = () => (state.snap && state.snap.activities) || [];
const actTemplates = () => activities().map(a => ({ id: 'a-' + a.id, version: a.version, name: a.name, keywords: a.keywords, steps: a.steps, small: a.small, obstacles: {}, act: true }));
const templates = () => [...actTemplates(), ...baseTemplates()];
const tplOf = id => templates().find(t => t.id === id) || templates().find(t => t.id === 'other') || templates()[0];
function guessKind(title) {
  const low = title.toLowerCase();
  for (const t of templates()) if ((t.keywords || []).some(k => k && low.includes(String(k).toLowerCase()))) return t.id;
  return 'other';
}
// 템플릿 → 첫 행동 목록. 장애물을 고르면 그 줄을 맨 앞에, 폰만 있으면 PC 단계는 뒤로 ("💻 PC 켤 때")
function buildSteps(kind, obstacle, device) {
  const t = tplOf(kind);
  let steps = t.steps.map(s => ({ text: s.text, min: s.min, pc: !!s.pc, done: false }));
  if (t.act && t.small && obstacle === '피곤함') steps = [{ ...t.small, pc: !!t.small.pc, done: false }];   // 피곤하면 "작게"만
  const o = obstacle && t.obstacles && t.obstacles[obstacle];
  if (o) steps.unshift({ text: o.text, min: o.min, pc: false, done: false });
  if (device === 'phone') steps = [...steps.filter(s => !s.pc), ...steps.filter(s => s.pc)];
  return steps;
}
// 이어서 할 일 — 지금 진행 중이거나, 다시 볼 날이 된 것
// 다시 보여 줄 시각 (ms). "HH:MM" = 정한 날의 그 시각 · "날짜 HH:MM" = 그때 · "날짜" = 그날(3시 컷오프) 0시부터 · 없으면 바로
function dueAt(t) {
  const w = String(t.when || '');
  if (/^\d{2}:\d{2}$/.test(w)) { const d = new Date(t.decidedTs || Date.now()); d.setHours(+w.slice(0, 2), +w.slice(3), 0, 0); return d.getTime(); }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(w)) return new Date(w.replace(' ', 'T') + ':00').getTime();
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w <= today() ? 0 : Infinity;
  return 0;
}
// 이어서 할 일 — 지금 진행 중이거나, 정한 시각·날짜가 된 것 (그 전에는 처음 화면에 띄우지 않는다)
function dueTasks() {
  const now = Date.now();
  const rank = { 진행: 0, '오늘 나중에': 1, 예약: 2, 보류: 3 };
  return openTasks().filter(t => t.status === '진행' || (t.status in rank && (t.status === '오늘 나중에' || t.when) && dueAt(t) <= now))
    .sort((a, b) => rank[a.status] - rank[b.status] || String(a.when || '').localeCompare(String(b.when || '')));
}
// 아직 때가 안 된 예약 — 처음 화면에 "다음 예약" 한 줄로만
const upcomingTasks = () => openTasks().filter(t => ['오늘 나중에', '예약', '보류'].includes(t.status) && t.when && dueAt(t) > Date.now())
  .sort((a, b) => String(a.when).localeCompare(String(b.when)));
// 오늘 남은 빈 시간 (시간표 기준) — "오늘 나중에" 제안용
function freeSlots() {
  const tt = state.snap && state.snap.timetable;
  const wd = WD[logicalNow().getDay()];
  const busy = ((tt && tt.days && tt.days[wd]) || []).map(b => [hmMin(b.start), hmMin(b.end)]);
  const now = new Date(); let t = Math.max(9 * 60, Math.ceil((now.getHours() * 60 + now.getMinutes() + 15) / 30) * 30);
  const out = [];
  for (; t <= 22 * 60 && out.length < 3; t += 30) {
    if (!busy.some(([a, b]) => t < b && t + 30 > a)) { out.push(minHm(t)); t += 60; }
  }
  return out;
}
const hmMin = s => { const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
const minHm = m => `${p2(Math.floor(m / 60))}:${p2(m % 60)}`;

// ============ 루틴 — PRD: tasks/prd-routine-manage.md (앱 v52, 2026-12-06) ============
// 루틴(운동·공부·기록·나를 아끼는 시간)은 PC wiki/coach/selfcare.md(요약 selfcare) + 아직 PC에 반영되지 않은 폰의 routine-set.
// 그날의 약속은 요일과 요일별 시각으로 저절로 정해진다 — 전날 밤 [이대로 약속하기]·셔틀/차·연구 블록은 없앴다.
// 이번 주 화면에서 하루만 바꾼 것은 routine-day { date, kind, start, end, off } (그 날짜·그 루틴의 가장 최근 것).
const PROMISE = { stepMin: 30, firstMin: 5 * 60, lastMin: 23 * 60 + 30 };
const KIND_ALIAS = { out: 'gym', research: 'study' };   // 지난 기록 묶기: 밖에 나가기 → 운동, 연구 블록 → 공부
const aliasKind = k => { const b = String(k || '').replace(/\d+$/, ''); return KIND_ALIAS[b] || k; };
function routines() {   // 쉬는 중인 것도 들어 있다
  const snap = state.snap, key = `${snap ? snap.generated_at : ''}|${state.events.length}|${state.events.length ? state.events[state.events.length - 1].id : ''}`;
  if (routines.key === key && routines.val) return routines.val;
  const list = ((snap && snap.selfcare) || []).map(c => ({ wins: {}, paused: false, ...c }));
  for (const e of pendingEvents(['routine-set'])) {
    const p = e.payload, i = list.findIndex(c => c.id === p.id);
    if (p.removed) { if (i >= 0) list.splice(i, 1); continue; }
    const old = i >= 0 ? list[i] : { id: p.id, version: 0, steps: [], act: '', first: null, small: null };
    const line = (text, was) => (text ? { text, min: was && was.text === text ? was.min : null } : was || null);
    const next = { ...old, name: p.name, emoji: p.emoji || old.emoji || '💚', days: p.days, start: p.start, end: p.end, wins: p.wins || {}, paused: !!p.paused,
      first: line(p.first, old.first), small: line(p.small, old.small) };
    if (i >= 0) list[i] = next; else list.push(next);
  }
  routines.key = key; routines.val = list;
  return list;
}
const selfcare = () => routines().filter(c => !c.paused);
const winOf = (c, wd) => (c.wins && c.wins[wd]) || { start: c.start, end: c.end };
const kindOf = id => routines().find(c => c.id === aliasKind(id));
const pName = p => ((p && kindOf(p.kind)) || {}).name || '약속';
const wdOf = date => new Date(date + 'T12:00:00').getDay();
const nowDayMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes() + (d.getHours() < C.DAY_CUTOFF_H ? 1440 : 0); };   // 새벽은 어제의 연장
function dayOverrides(date) {   // { 루틴id: { start, end, off } }
  const out = {};
  for (const e of state.events.filter(e => e.type === 'routine-day' && e.payload.date === date).sort((a, b) => a.ts - b.ts)) out[e.payload.kind] = e.payload.clear ? null : e.payload;
  return out;
}
// 그날의 약속 = 그 요일에 켜진 루틴(요일별 시각) + 하루만 바꾼 것. 뺀 것은 off:true로 남긴다(이번 주 화면의 [다시 넣기]).
// 옛 id로 남은 그날 기록(…-research · …-out)이 있으면 그 id를 써서 도장이 그대로 보이게 한다
function dayRoutines(date) {
  const wd = wdOf(date), ov = dayOverrides(date), past = date <= today() ? promiseResults().filter(r => r.date === date) : [], used = new Set();
  const list = [];
  for (const c of selfcare().filter(c => (c.days || []).includes(wd))) {
    const w = winOf(c, wd), o = ov[c.id] || null, start = (o && o.start) || w.start, end = (o && o.end) || w.end;
    if (!start) continue;
    const mine = past.find(r => r.id === `${date}-${c.id}`) || past.find(r => !used.has(r.id) && aliasKind(r.kind) === c.id);
    if (mine) used.add(mine.id);
    list.push({ id: mine ? mine.id : `${date}-${c.id}`, kind: c.id, date, start, end, firstStep: (c.first && c.first.text) || '', small: (c.small && c.small.text) || '',
      off: !!(o && o.off) && !mine, dayOnly: !!(o && o.start && (o.start !== w.start || o.end !== w.end)) });
  }
  for (const r of past) if (!used.has(r.id) && !list.some(p => p.id === r.id)) list.push({ id: r.id, kind: r.kind, date, start: r.start || '', end: r.end || '', firstStep: '', small: '' });   // 지금은 없는 루틴의 지난 기록
  return list.sort((a, b) => (a.start || '99').localeCompare(b.start || '99'));
}
const dayPromises = date => dayRoutines(date).filter(p => !p.off);
function timeOptions(cur) {
  const list = []; for (let m = PROMISE.firstMin; m <= PROMISE.lastMin; m += PROMISE.stepMin) list.push(minHm(m));
  if (cur && !list.includes(cur)) list.push(cur), list.sort();   // 17:15처럼 적혀 있어도 그대로 고를 수 있게
  return list.map(t => `<option ${t === cur ? 'selected' : ''}>${t}</option>`).join('');
}
// 주제 이름이 없으면 약속 알림이 하나도 안 걸린다 → 확정한 카드에 늘 보이게 (2026-10-28 폰 저장소가 비어 알림이 안 왔다)
const pushOffNote = () => (push.topic() ? '' : `<p class="small p-pushoff">폰 알림이 꺼져 있어요 · <button class="link small" data-act="open-settings">설정에서 ntfy 주제 넣기</button></p>`);
// 길 위의 동그라미 (앱 v44 도장 길) — 마친 정거장은 스마일 도장
const node = done => (done ? `<i class="node done">${SMILE}</i>` : '<i class="node"></i>');
// 루틴 칸 (앱 v44, tasks/coach-ui/decisions.md 4차) — 약속을 2×2 도장 칸으로. 동그라미 = 바로 완료, 이름 = 아래에 펼침.
// 저장되는 기록(promise-result·promise-end)과 알림은 예전 그대로다. 정리하기 화면은 promiseCard를 그대로 쓴다
function rtTile(p) {
  const name = esc(pName(p));
  if (p.date > today()) return `<div class="st wait"><span class="st-name"><b>${name}</b><small>${p.start}</small></span><i class="st-stamp" aria-hidden="true"></i></div>`;
  const st = promiseStatus(p), id = esc(p.id), open = state.rtOpen === p.id, done = st.s === 'done';
  const sub = done ? '완료' : st.s === 'skip' ? '안 했어요' : st.s === 'doing' ? '하는 중' : `${st.s === 'open' ? '지금 · ' : ''}${p.start}`;
  return `<div class="st ${st.s}${open ? ' on' : ''}"><button class="st-name" data-act="rt-open" data-id="${id}" aria-expanded="${open}"><b>${name}</b><small>${esc(sub)}</small></button>
    <button class="st-stamp" data-act="${done || st.s === 'doing' ? 'rt-open' : 'rt-done'}" data-id="${id}" aria-label="${name} ${done ? '완료함' : '완료'}">${done ? SMILE : ''}</button></div>`;
}
const rtPanel = ps => { const p = ps.find(x => x.id === state.rtOpen && x.date <= today()); return p ? `<div class="rt-panel">${withHist(promiseRow(p, true), promiseHist(p))}</div>` : ''; };
function routineBlock(date) {
  const ps = dayPromises(date);
  const title = ps.length ? `오늘의 약속 ${ps.filter(p => promiseStatus(p).s === 'done').length}/${ps.length} · 지키면 도장` : '오늘은 루틴이 없는 날이에요';
  return `<div class="rt-head"><span class="sub">${esc(title)}</span></div>`
    + (ps.length ? `<div class="pair">${ps.map(rtTile).join('')}</div>` : '') + rtPanel(ps) + (ps.length ? pushOffNote() : '')
    + '';
}
// 🧺 정리하기의 약속 카드 — 오늘은 줄마다 ✓ 했어요, 내일은 한 줄 요약
function promiseCard(date, grass = false) {
  const ps = dayPromises(date); if (!ps.length) return '';
  const line = date === today() ? `오늘 약속 ${ps.filter(p => promiseStatus(p).s === 'done').length}/${ps.length}` : `내일 약속 ${ps.length}개 · 첫 ${ps[0].start}`;
  return `<section class="card promise folded"><div class="next-head"><span class="hd">${esc(line)}</span></div>${promiseRows(date, ps, grass)}${pushOffNote()}</section>`;
}
// 처음 화면 루틴 정거장 — 하루 종일 오늘의 루틴 칸
function drawPromises() {
  autoSavePrun();
  const box = $('#promise-box');
  if (!routines().length) { box.innerHTML = ''; box.hidden = true; $('#week-top').innerHTML = ''; $('#node-routine').innerHTML = node(false); return; }
  const t = today();
  const tp = dayPromises(t);
  const body = prunBanner() + stepsLine() + routineBlock(t);
  box.hidden = !body;
  box.innerHTML = body;
  $('#node-routine').innerHTML = node(tp.length > 0 && tp.every(p => promiseStatus(p).s === 'done'));
  $('#week-top').innerHTML = `<a class="wk-link" href="#week" aria-label="이번 주 보기">${promiseGrass()}</a>`;
  if (view() === 'log') drawLogPromises();
}
// clock()이 15초마다 바뀌었는지 본다 — 시간이 지나 창이 열리거나 닫히면 줄이 바뀐다
function promiseHomeKey() {
  const t = today();
  return dayPromises(t).map(p => `${p.id}:${p.start}:${promiseStatus(p).s}`).join();
}
// ============ 루틴 관리 화면 (#routine) — PRD US-605·606 ============
// 2×2 칸 → 누르면 아래에 설정 칸(이름·요일·요일별 시각·첫 동작·작게). 저장 = routine-set 이벤트(루틴 하나의 전체 값) → PC가 selfcare.md에 반영한다.
const WD_ORDER = [1, 2, 3, 4, 5, 6, 0];
function daysText(days) {
  if (days.length === 7) return '매일';
  if (days.length === 6) return `${WD[WD_ORDER.find(d => !days.includes(d))]} 빼고 매일`;
  return WD_ORDER.filter(d => days.includes(d)).map(d => WD[d]).join(' ');
}
function timesText(c) {
  const other = {};
  for (const d of WD_ORDER.filter(d => c.days.includes(d))) { const w = winOf(c, d); if (w.start !== c.start) (other[w.start] = other[w.start] || []).push(WD[d]); }
  const base = c.days.some(d => winOf(c, d).start === c.start) ? [c.start] : [];
  return [...base, ...Object.entries(other).map(([t, ds]) => `${ds.join('')} ${t}`)].filter(Boolean).join(' · ');
}
const RM_NEW = { start: '09:00', end: '10:00' };
function rmDraft(id) {
  const c = routines().find(x => x.id === id);
  if (!c) return { id: 'new', isNew: true, name: '', emoji: '💚', days: [], times: {}, first: '', small: '', paused: false };
  const times = {}; for (const d of c.days) times[d] = { ...winOf(c, d) };
  return { id: c.id, name: c.name, emoji: c.emoji, days: [...c.days], times, first: (c.first && c.first.text) || '', small: (c.small && c.small.text) || '', paused: !!c.paused };
}
// 기본 시각 = 가장 많은 요일이 쓰는 시각. 나머지 요일은 wins(요일별 시각)로 간다
function rmBase(d) {
  const n = {}; let best = null;
  for (const wd of WD_ORDER.filter(x => d.days.includes(x))) { const k = `${d.times[wd].start}~${d.times[wd].end}`; n[k] = (n[k] || 0) + 1; if (!best || n[k] > n[best]) best = k; }
  if (!best) return { ...RM_NEW };
  const [start, end] = best.split('~'); return { start, end };
}
function rmRead() {   // 다시 그리기 전에 쓰던 글을 옮겨 둔다
  const d = state.rm, el0 = $('.rm-panel'); if (!d || !el0 || el0.dataset.rid !== d.id) return;   // 다른 루틴의 칸에 쓰던 글을 옮기지 않는다
  for (const [k, sel] of [['name', '#rm-name'], ['first', '#rm-first'], ['small', '#rm-small']]) { const el = $(sel); if (el) d[k] = el.value.trim(); }
}
function rmPanel(d) {
  const base = rmBase(d), on = WD_ORDER.filter(x => d.days.includes(x));
  const rows = on.map(wd => { const w = d.times[wd], bad = hmMin(w.end) <= hmMin(w.start);
    return `<div class="rm-time${w.start !== base.start || w.end !== base.end ? ' diff' : ''}"><b>${WD[wd]}</b><select class="field" data-rmstart="${wd}" aria-label="${WD[wd]}요일 시작">${timeOptions(w.start)}</select><span>~</span><select class="field" data-rmend="${wd}" aria-label="${WD[wd]}요일 끝">${timeOptions(w.end)}</select></div>${bad ? '<p class="small rm-err">끝이 시작보다 늦어야 해요</p>' : ''}`; }).join('');
  return `<div class="rt-panel rm-panel" data-rid="${esc(d.id)}">
    <label class="rm-lab" for="rm-name">이름</label><input class="field line" id="rm-name" maxlength="20" value="${esc(d.name)}" placeholder="예) 스트레칭" autocomplete="off">
    <p class="rm-lab">요일</p><div class="rm-wds">${WD_ORDER.map(wd => `<button class="chip-btn ${d.days.includes(wd) ? 'on' : ''}" data-rmwd="${wd}" aria-pressed="${d.days.includes(wd)}">${WD[wd]}</button>`).join('')}</div>
    <p class="rm-lab">시각 <span>켜 둔 요일만</span></p>${rows || '<p class="muted small">요일을 하나 이상 켜 주세요</p>'}
    <label class="rm-lab" for="rm-first">첫 동작</label><input class="field line" id="rm-first" maxlength="60" value="${esc(d.first)}" placeholder="예) 운동복부터 갈아입기" autocomplete="off">
    <label class="rm-lab" for="rm-small">작게 <span>가라앉은 날엔 이것만</span></label><input class="field line" id="rm-small" maxlength="60" value="${esc(d.small)}" placeholder="예) 10분만 걷고 오기" autocomplete="off">
    ${d.err ? `<p class="small rm-err">${esc(d.err)}</p>` : ''}
    <button class="btn primary wide rm-save" data-act="rm-save">${d.paused ? '저장하고 다시 켜기' : '저장'}</button>
    ${d.isNew ? '' : `<div class="rm-acts">${d.paused ? '<span></span>' : '<button class="link" data-act="rm-pause">쉬는 중으로</button>'}<button class="link" data-act="rm-remove">없애기</button></div>`}</div>`;
}
function drawRoutine() {
  rmRead();   // 다른 일로 화면이 다시 그려져도 쓰던 글이 남게
  const box = $('#routine-box'), list = routines();
  if (state.rmOpenDemo) { state.rm = rmDraft(state.rmOpenDemo); state.rmOpenDemo = null; }
  const d = state.rm;
  const tile = c => `<button class="st rm-tile${d && d.id === c.id ? ' on' : ''}${c.paused ? ' paused' : ''}" data-act="rm-open" data-id="${esc(c.id)}" aria-expanded="${!!(d && d.id === c.id)}"><span class="st-name"><b>${esc(c.name)}</b><small>${c.paused ? '쉬는 중' : esc(daysText(c.days))}</small><small>${c.paused ? '눌러서 다시 켜기' : esc(timesText(c))}</small></span></button>`;
  box.innerHTML = `<p class="sub">칸을 누르면 아래에 설정 · 정한 요일과 시각에 알림이 와요</p>
    ${list.length ? `<div class="pair">${list.map(tile).join('')}</div>` : '<p class="muted small">아직 루틴이 없어요.</p>'}
    ${d ? rmPanel(d) : ''}
    ${d && d.isNew ? '' : '<button class="btn wide rm-new" data-act="rm-new">+ 루틴 만들기</button>'}${pushOffNote()}`;
}
async function rmSave(extra = {}) {
  rmRead();
  const d = state.rm, on = WD_ORDER.filter(x => d.days.includes(x));
  const fail = msg => { d.err = msg; drawRoutine(); };
  if (!extra.removed) {
    if (!d.name) return fail('이름을 적어 주세요');
    if (!on.length) return fail('요일을 하나 이상 켜 주세요');
    if (on.some(wd => hmMin(d.times[wd].end) <= hmMin(d.times[wd].start))) return fail('끝이 시작보다 늦어야 해요');
  }
  const base = rmBase(d), wins = {};
  for (const wd of on) if (d.times[wd].start !== base.start || d.times[wd].end !== base.end) wins[wd] = { ...d.times[wd] };
  const id = d.isNew ? 'r' + Date.now().toString(36) : d.id, paused = extra.paused !== undefined ? extra.paused : false;
  state.rm = null;
  await record('routine-set', { id, name: d.name, emoji: d.emoji, days: [...d.days].sort(), start: base.start, end: base.end, wins, first: d.first, small: d.small, paused, removed: !!extra.removed });
  state.events = await idb.events();   // record의 다시 그리기는 조금 뒤에 온다 — 바로 새 값으로 그린다
  toast(extra.removed ? `${d.name} 루틴을 없앴어요. 지난 도장은 그대로예요` : paused ? `${d.name} · 쉬는 중이에요` : push.topic() ? `${d.name} 저장 · 알림을 다시 걸었어요` : `${d.name} 저장 · 폰 알림은 꺼져 있어요`);
  syncPromisePush();
  if (view() === 'routine') drawRoutine();
}
async function routineClick(d) {   // 눌림 — 처리했으면 true
  if (d.act === 'rm-open') { rmRead(); state.rm = state.rm && state.rm.id === d.id ? null : rmDraft(d.id); drawRoutine(); return true; }
  if (d.act === 'rm-new') { state.rm = rmDraft('new'); drawRoutine(); $('#rm-name').focus(); return true; }
  if (d.rmwd !== undefined) {
    rmRead(); const r = state.rm, wd = +d.rmwd; r.err = '';
    if (r.days.includes(wd)) { r.days = r.days.filter(x => x !== wd); delete r.times[wd]; } else { r.times[wd] = rmBase(r); r.days.push(wd); }
    drawRoutine(); return true;
  }
  if (d.act === 'rm-save') { await rmSave(); return true; }
  if (d.act === 'rm-pause') { await rmSave({ paused: true }); return true; }
  if (d.act === 'rm-remove') { if (confirm(`${state.rm.name} 루틴을 없앨까요? 지난 도장과 기록은 남아요.`)) await rmSave({ removed: true }); return true; }
  // 이번 주 화면
  if (d.act === 'wk-open') {
    const k = `${d.date}:${d.kind}`, p = dayRoutines(d.date).find(x => x.kind === d.kind);
    state.wk = state.wk && state.wk.key === k ? null : p ? { key: k, date: d.date, kind: d.kind, start: p.start, end: p.end } : null;
    drawWeek(); return true;
  }
  if (d.act === 'wk-save' || d.act === 'wk-off' || d.act === 'wk-clear') {
    const w = state.wk; if (!w) return true;
    if (d.act === 'wk-save' && hmMin(w.end) <= hmMin(w.start)) { toast('끝이 시작보다 늦어야 해요'); return true; }
    state.wk = null;
    await record('routine-day', d.act === 'wk-save' ? { date: w.date, kind: w.kind, start: w.start, end: w.end } : d.act === 'wk-off' ? { date: w.date, kind: w.kind, off: true } : { date: w.date, kind: w.kind, clear: true });
    state.events = await idb.events();
    toast(d.act === 'wk-save' ? `${WD[wdOf(w.date)]}요일만 ${w.start}~${w.end}로 바꿨어요` : d.act === 'wk-off' ? `${WD[wdOf(w.date)]}요일은 뺐어요` : '루틴대로 되돌렸어요');
    syncPromisePush();
    if (view() === 'week') drawWeek();
    return true;
  }
  return false;
}
function routineChange(e) {   // 시각 고르기 — 시작을 바꾸면 길이를 지키고, 끝이 시작보다 이르면 한 칸 뒤로
  const t = e.target.dataset;
  const fix = (w, isStart, v) => {
    const len = hmMin(w.end) - hmMin(w.start);
    if (isStart) { w.start = v; w.end = minHm(Math.min(hmMin(v) + (len > 0 ? len : 60), 24 * 60 - 1)); } else w.end = v;
  };
  if (t.rmstart !== undefined || t.rmend !== undefined) {
    rmRead(); const r = state.rm; if (!r) return; r.err = '';
    fix(r.times[+(t.rmstart ?? t.rmend)], t.rmstart !== undefined, e.target.value); drawRoutine();
  } else if (t.wkstart !== undefined || t.wkend !== undefined) {
    if (!state.wk) return;
    fix(state.wk, t.wkstart !== undefined, e.target.value); drawWeek();
  } else weekChange(e);
}

// ============ 이번 주 화면 (#week) — PRD US-608·609 ============
// 월~일 세로 일곱 줄: 그날의 루틴(도장 자리) + PC 📅 주간 플래너 일정(요약 weekBlocks, 보기만).
// 오늘과 앞날의 루틴을 누르면 그날만 시각 바꾸기·빼기(routine-day). 매주 바꾸는 것은 루틴 관리에서.
// 일정 = 시각이 있는 것(PC 📅 주간 계획 한 줄) · 할 일 = 시각 없는 것(그날 노트 🎯 목표 — 처음 화면 "오늘 할 일"과 같은 목록).
// 폰에서 넣기·고치기·지우기: plan-add · plan-set · plan-del, 할 일은 기존 quick("목표 …") · goal-set + goal-del
function plansFor(date) {
  const list = ((state.snap && state.snap.weekBlocks) || []).filter(b => b.date === date).map(b => ({ start: b.start, end: b.end || '', text: b.text }));
  for (const e of pendingEvents(['plan-add', 'plan-set', 'plan-del'])) {
    const p = e.payload; if (p.date !== date) continue;
    const key = e.type === 'plan-set' ? p.was : p, i = list.findIndex(b => b.start === key.start && b.text === key.text);
    if (e.type === 'plan-add') { if (i < 0) list.push({ start: p.start, end: p.end || '', text: p.text }); }
    else if (i >= 0) { if (e.type === 'plan-set') list[i] = { start: p.start, end: p.end || '', text: p.text }; else list.splice(i, 1); }
  }
  return list.sort((a, b) => a.start.localeCompare(b.start));
}
// 일정 완료 체크 (앱 v56) — plan-done {date, start, text, done}. PC는 적지 않고(주 노트의 일정 줄에는 체크 칸이 없다) 폰의 기록으로만 안다
const planKey = b => `${b.start}|${b.text}`;
function planDone(date) {
  const m = new Map();
  for (const e of state.events.filter(e => e.type === 'plan-done' && e.payload.date === date).sort((a, b) => a.ts - b.ts)) m.set(planKey(e.payload), !!e.payload.done);
  return new Set([...m].filter(([, v]) => v).map(([k]) => k));
}
const wpOptions = (cur, blank, extra = []) => `<option value="" ${cur ? '' : 'selected'}>${blank}</option>` + timeOptions(cur || undefined)
  + extra.filter(t => t !== cur).map(t => `<option>${t}</option>`).join('');
function wpRead() { const el = $('#wp-text'), f = state.wp; if (el && f) f.text = el.value; }
function wpForm(f) {
  const todo = f.mode === 'todo', isNew = f.mode === 'new';
  return `<div class="rt-panel wk-panel wp"><label class="rm-lab" for="wp-text">${todo ? '할 일' : '내용'}</label>
    <input class="field line" id="wp-text" maxlength="${todo ? 100 : 60}" value="${esc(f.text)}" ${isNew ? 'placeholder="예) 보고서 내기"' : ''} autocomplete="off" enterkeyhint="done">
    <p class="rm-lab">시각 <span>없으면 할 일로</span></p>
    <div class="p-edit"><select class="field" data-wpstart="1" aria-label="시작">${wpOptions(f.start, '시각 없이', ['23:59'])}</select><span>~</span>
      <select class="field" data-wpend="1" aria-label="끝" ${f.start ? '' : 'disabled'}>${wpOptions(f.end, '끝 없음')}</select></div>
    <div class="wk-acts">${isNew ? '<button class="link" data-act="wp-close">닫기</button>' : '<button class="link" data-act="wp-del">지우기</button>'}<button class="btn primary" data-act="wp-save">${!isNew ? '고치기' : f.start ? '일정 넣기' : '할 일 넣기'}</button></div></div>`;
}
function drawWeek() {
  wpRead();
  const box = $('#week-box'), t = today(), mon = mondayOf(t), results = promiseResults();
  if (state.wkDemo) { const [date, kind] = state.wkDemo.split(':'), p = dayRoutines(date).find(x => x.kind === kind); state.wkDemo = null; if (p) { state.wk = { key: `${date}:${kind}`, date, kind, start: p.start, end: p.end }; (state.wkOpen = state.wkOpen || new Set()).add(date); } }
  if (state.wpDemo) { state.wp = { date: state.wpDemo, mode: 'new', text: '', start: '', end: '' }; state.wpDemo = null; }
  const open = state.wkOpen || (state.wkOpen = new Set()), w = state.wk, f = state.wp, md = d => `${+d.slice(5, 7)}월 ${+d.slice(8)}일`;
  const dayHtml = i => {
    const date = addDaysStr(mon, i), wd = wdOf(date), ov = dayOverrides(date), locked = dayLocked(date);
    const rts = dayRoutines(date), on = rts.filter(p => !p.off), stOf = p => (date <= t && !p.off ? promiseStatus(p).s : '');
    const doneN = on.filter(p => stOf(p) === 'done').length, isOpen = open.has(date);
    const rtLine = p => {
      const st = stOf(p), fixed = st === 'done' || st === 'skip', can = date >= t && !fixed && kindOf(p.kind) && !locked, sel = w && w.key === `${date}:${p.kind}`;
      const mark = p.off ? '<em>뺌</em>' : st === 'done' ? `<i class="wk-dot on">${SMILE}</i>` : st === 'skip' ? '<em>안 함</em>' : '<i class="wk-dot"></i>';
      const inner = `<time>${esc(p.start)}</time><span>${esc(pName(p))}${p.dayOnly ? ' <small>이날만</small>' : ''}</span>${mark}`;
      const cls = `wk-it${p.off ? ' off' : ''}${st === 'done' ? ' done' : ''}${st === 'skip' ? ' skip' : ''}${sel ? ' sel' : ''}`;
      return can ? `<button class="${cls}" data-act="wk-open" data-date="${date}" data-kind="${esc(p.kind)}" aria-expanded="${!!sel}">${inner}</button>` : `<div class="${cls}">${inner}</div>`;
    };
    let panel = '';
    if (w && w.date === date && isOpen) {
      const o = ov[w.kind], k = kindOf(w.kind) || { name: '루틴' };
      panel = `<div class="rt-panel wk-panel"><div class="p-head"><b>${esc(k.name)}</b><span class="muted small">${WD[wd]}요일 하루만</span></div>
        ${o && o.off ? '' : `<div class="p-edit"><select class="field" data-wkstart="1" aria-label="시작">${timeOptions(w.start)}</select><span>~</span><select class="field" data-wkend="1" aria-label="끝">${timeOptions(w.end)}</select></div>`}
        <div class="wk-acts">${o && o.off ? '<span></span><button class="btn" data-act="wk-clear">다시 넣기</button>' : `<button class="link" data-act="wk-off">이날은 빼기</button><button class="btn" data-act="wk-save">이날만 바꾸기</button>`}</div>
        ${o && !o.off ? '<p class="wk-back"><button class="link small" data-act="wk-clear">루틴대로 되돌리기</button></p>' : ''}
        <p class="muted small wk-note">매주 바꾸려면 <a href="#routine">루틴 관리</a>에서</p></div>`;
    }
    const rtRow = rts.length ? `<button class="wk-rt" data-act="wk-fold" data-date="${date}" aria-expanded="${isOpen}"><b>루틴</b><span class="wk-ds">${on.map((p, k) => `<i class="${k < doneN ? 'on' : ''}"></i>`).join('')}</span><span>${doneN}/${on.length}</span><span class="wk-fold">${isOpen ? '접기 ⌃' : '펼치기 ⌄'}</span></button>${isOpen ? `<div class="wk-sub">${rts.map(rtLine).join('')}${panel}</div>` : ''}` : '';
    const plans = plansFor(date), pdone = planDone(date), goals = state.snap && state.snap.days && state.snap.days[date] || date >= t ? goalsFor(date).map((g, gi) => ({ ...g, gi })) : [];
    const planRow = b => { const sel = f && f.mode === 'plan' && f.date === date && f.was.start === b.start && f.was.text === b.text;
      const inner = `<time>${esc(b.start)}${b.end ? `~${esc(b.end)}` : ''}</time><span><i>${esc(b.text)}</i></span>`;
      return date >= t ? `<button class="wk-it plan${sel ? ' sel' : ''}${pdone.has(planKey(b)) ? ' done' : ''}" data-act="wp-plan" data-date="${date}" data-start="${esc(b.start)}" data-text="${esc(b.text)}">${inner}</button>` : `<div class="wk-it plan${pdone.has(planKey(b)) ? ' done' : ''}">${inner}</div>`; };
    const goalRow = g => `<div class="wk-it todo${g.done ? ' done' : ''}${g.depth ? ' sub' : ''}"><time><input type="checkbox" data-wkgoal="${g.gi}" data-date="${date}" ${g.done ? 'checked' : ''} ${locked ? 'disabled' : ''} aria-label="${esc(g.text)}"></time>
      ${date >= t && !locked ? `<button class="wk-todo-t" data-act="wp-todo" data-date="${date}" data-text="${esc(g.text)}">${esc(g.text)}</button>` : `<span>${esc(g.text)}</span>`}</div>`;
    const stamped = results.some(r => r.date === date), canAdd = date >= t && !locked;
    return `<section class="wk-day${date === t ? ' today' : ''}"><div class="wk-day-h"><b>${WD[wd]}</b><span>${+date.slice(8)}일${date === t ? ' · 오늘' : ''}</span>${stamped ? `<i class="wk-day-s">${SMILE}</i>` : ''}${canAdd ? `<button class="wk-add" data-act="wp-new" data-date="${date}">+ 넣기</button>` : ''}</div>
      ${rtRow}${plans.map(planRow).join('')}${goals.map(goalRow).join('')}${!plans.length && !goals.length ? '<p class="muted small wk-none">일정 · 할 일 없음</p>' : ''}${f && f.date === date ? wpForm(f) : ''}</section>`;
  };
  box.innerHTML = `<div class="wk-top"><span class="date">${md(mon)} ~ ${md(addDaysStr(mon, 6))}</span><a class="btn wk-rm" href="#routine">루틴 관리</a></div>
    ${[0, 1, 2, 3, 4, 5, 6].map(dayHtml).join('')}`;
}
async function weekClick(d) {   // 이번 주 화면의 일정 · 할 일 눌림 — 처리했으면 true
  if (d.act === 'wk-fold') { const o = state.wkOpen || (state.wkOpen = new Set()); if (o.has(d.date)) { o.delete(d.date); if (state.wk && state.wk.date === d.date) state.wk = null; } else o.add(d.date); drawWeek(); return true; }
  if (d.act === 'wp-new') { state.wp = state.wp && state.wp.mode === 'new' && state.wp.date === d.date ? null : { date: d.date, mode: 'new', text: '', start: '', end: '' }; drawWeek(); if (state.wp) $('#wp-text').focus(); return true; }
  if (d.act === 'wp-plan') { const b = plansFor(d.date).find(x => x.start === d.start && x.text === d.text); state.wp = b ? { date: d.date, mode: 'plan', text: b.text, start: b.start, end: b.end, was: { start: b.start, text: b.text } } : null; drawWeek(); return true; }
  if (d.act === 'wp-todo') { state.wp = state.wp && state.wp.mode === 'todo' && state.wp.was === d.text && state.wp.date === d.date ? null : { date: d.date, mode: 'todo', text: d.text, was: d.text, start: '', end: '' }; drawWeek(); return true; }
  if (d.act === 'wp-close') { state.wp = null; drawWeek(); return true; }
  if (d.act === 'wp-save' || d.act === 'wp-del') {
    wpRead(); const f = state.wp; if (!f) return true;
    const text = String(f.text || '').replace(/#/g, '').replace(/\s+/g, ' ').trim();
    if (d.act === 'wp-del') {
      if (!confirm(`"${f.mode === 'todo' ? f.was : f.was.text}" 지울까요?`)) return true;
      state.wp = null;
      if (f.mode === 'todo') await record('goal-del', { text: f.was }, f.date); else await record('plan-del', { date: f.date, start: f.was.start, text: f.was.text });
      toast('지웠어요');
    } else {
      if (!text) { toast('내용을 적어 주세요'); return true; }
      if (f.start && f.end && hmMin(f.end) <= hmMin(f.start)) { toast('끝이 시작보다 늦어야 해요'); return true; }
      const wasTodo = f.mode === 'todo', wasPlan = f.mode === 'plan';
      if (wasTodo && !f.start && text === f.was) { state.wp = null; drawWeek(); return true; }
      if (!f.start && goalsFor(f.date).some(g => g.text === text)) { toast('이미 있는 할 일이에요'); return true; }
      if (f.start && plansFor(f.date).some(b => b.start === f.start && b.text === text && !(wasPlan && f.was.start === b.start && f.was.text === b.text))) { toast('같은 일정이 이미 있어요'); return true; }
      state.wp = null;
      const plan = { date: f.date, start: f.start, end: f.end || '', text };
      if (wasTodo && !f.start) await record('goal-edit', { text: f.was, to: text }, f.date);
      else if (wasTodo) {   // 할 일에 시각을 넣음 → 일정으로 (체크해 둔 것은 일정에도 체크)
        const g = goalsFor(f.date).find(x => x.text === f.was);
        await record('goal-del', { text: f.was }, f.date); await record('plan-add', plan, f.date);
        if (g && g.done) await record('plan-done', { date: f.date, start: f.start, text, done: true }, f.date);
      } else if (wasPlan) {
        const done = planDone(f.date).has(planKey(f.was));
        if (f.start) {
          await record('plan-set', { ...plan, was: f.was }, f.date);
          if (done && planKey(plan) !== planKey(f.was)) await record('plan-done', { date: f.date, start: f.start, text, done: true }, f.date);
        } else {   // 일정의 시각을 지움 → 할 일로
          await record('plan-del', { date: f.date, start: f.was.start, text: f.was.text }, f.date); await record('quick', { text: `목표 ${text}` }, f.date);
          if (done) await record('goal-set', { text, done: true }, f.date);
        }
      } else if (f.start) await record('plan-add', plan, f.date);
      else await record('quick', { text: `목표 ${text}` }, f.date);
      toast(f.mode !== 'new' ? '고쳤어요' : `${WD[wdOf(f.date)]}요일에 넣었어요`);
    }
    state.events = await idb.events();
    if (view() === 'week') drawWeek();
    return true;
  }
  return false;
}
function weekChange(e) {   // 일정 시각 고르기 · 할 일 체크
  const t = e.target.dataset, f = state.wp;
  if (t.wpstart !== undefined && f) { wpRead(); f.start = e.target.value; if (!f.start || (f.end && hmMin(f.end) <= hmMin(f.start))) f.end = ''; drawWeek(); }
  else if (t.wpend !== undefined && f) { wpRead(); f.end = e.target.value; drawWeek(); }
  else if (t.wkgoal !== undefined) { const g = goalsFor(t.date)[+t.wkgoal]; if (g) record('goal-set', { text: g.text, index: +t.wkgoal, done: e.target.checked }, t.date); }
}

// ============ 💚 약속 푸시 예약 — PRD US-005 ============
// 약속 하나에 ntfy 예약 4건: 창 열림 · 창 중간(창이 1시간 이상일 때) · 마감 30분 전 · 마감 10분 전.
// localStorage promisePush = { 약속id: { sig: '날짜 시작-끝', ids: [ntfy 메시지 id] } }.
// 확정한 약속과 맞춰 보는 방식(reconcile)이라 시간을 바꾸거나 빼면 옛 예약을 지우고 다시 건다.
// 오프라인이거나 보내기에 실패하면 저장하지 않고 두었다가 online·앱 열림 때 다시 맞춘다. 지난 시각은 걸지 않는다.
const PUSH_LEAD_MS = 15 * 1000;   // ntfy 예약은 최소 10초 뒤부터 받는다
const PUSH_MAX_MS = 71 * 3600 * 1000;   // ntfy 예약은 최대 3일 뒤까지 — 앱을 열 때마다 앞으로 3일 치를 다시 맞춘다
function promiseAlarms(p) {
  const c = kindOf(p.kind) || {}, emo = c.emoji || '💚', name = pName(p);
  const at = hm => new Date(`${p.date}T${hm}:00`).getTime();
  const s = at(p.start), e = at(p.end), win = (e - s) / 60000;
  const first = p.firstStep || (c.first && c.first.text) || '', small = p.small || (c.small && c.small.text) || first;
  const fMin = c.first && c.first.min ? ` (${c.first.min}분)` : '', sMin = c.small && c.small.min ? ` (${c.small.min}분)` : '';
  const list = [{ t: s, priority: 3, title: `${emo} ${name} 창이 열렸어요`, message: `첫 동작: ${first}${fMin} · ${p.end}까지` }];
  if (win >= 60) list.push({ t: s + (e - s) / 2, priority: 3, title: `${emo} ${name} · ${p.end}까지`, message: `첫 동작: ${first}${fMin}` });
  list.push({ t: e - 30 * 60000, priority: 4, title: `${emo} ${name} · 30분 남았어요`, message: `작게: ${small}${sMin}` });
  list.push({ t: e - 10 * 60000, priority: 5, title: `${emo} ${name} · 10분 남았어요`, message: `작게: ${small}${sMin}` });
  // 창이 짧으면 중간·30분 전이 겹친다(60분 창은 둘 다 30분 지점) → 10분 안에 뒤 알림이 있으면 앞 것을 뺀다
  return list.filter((a, i) => (i === 0 || a.t > s) && !list.slice(i + 1).some(b => b.t - a.t < 10 * 60000)
    && a.t > Date.now() + PUSH_LEAD_MS && a.t < Date.now() + PUSH_MAX_MS);
}
function quietAlarm(p, startedAt) {   // US-006: 시작한 뒤 남는 알림 한 건
  const k = kindOf(p.kind) || {}, t = Math.max(new Date(`${p.date}T${p.end}:00`).getTime(), startedAt + 90 * 60000);
  if (t <= Date.now() + PUSH_LEAD_MS || t >= Date.now() + PUSH_MAX_MS) return [];
  return [{ t, priority: 2, title: `${k.emoji || '💚'} ${pName(p)} 하는 중`, message: '끝났으면 [종료했어요]만 눌러 주세요' }];
}
// 기록이 생기면 알림 예약을 다시 맞춘다 (앱 v35 조용한 날 알림에서 쓰던 목록 — 지금은 🌱 14시 알림을 지우는 데 쓴다)
const CALM_TYPES = ['did', 'memo', 'quick', 'joy', 'body', 'rest-choose', 'rest-done', 'promise-start', 'promise-result', 'research-step'];
const NUDGE_FREE_WD = [5, 6, 0];   // 금·토·일 = 학교에 가지 않는 날 (💬 코치 첫 화면 인사에 쓴다)
const STUDY_RE = /연구|논문|공부|스터디|독서|코딩|복습/;
const NUDGE_DONE_RE = /^💬 코치: (.* · (했어요|조금)( — .*)?$|이미 하고 있어요|오늘은 쉬는 날)/;   // 그날 코치와 이미 닫은 이야기 — 다시 묻지 않는다
function hasStudy(events, date) {   // 공부 기록(약속·박사 한 걸음·한 일) 또는 그날 코치와 이미 이야기한 메모
  const d = state.snap && state.snap.days && state.snap.days[date];
  const undone = id => events.some(u => u.type === 'promise-undo' && u.payload.id === id);
  return events.some(e => (e.type === 'promise-result' && e.payload.date === date && isStudyKind(e.payload.kind) && !undone(e.payload.id))
      || (e.date === date && (e.type === 'research-step' || (e.type === 'did' && STUDY_RE.test(e.payload.act || ''))
        || (e.type === 'memo' && NUDGE_DONE_RE.test(e.payload.text || '')))))
    || ((state.snap && state.snap.promises) || []).some(r => (r.date || String(r.id).slice(0, 10)) === date && /-(study|research\d*)$/.test(String(r.id)))
    || !!(d && ((d.did || []).some(x => STUDY_RE.test(x.act || '')) || (/📄 박사 한 걸음:/.test(String(d.memo || '')) || String(d.memo || '').split(/\r?\n/).some(l => NUDGE_DONE_RE.test(l.replace(/^\(\d{2}:\d{2}[^)]*\)\s*/, ''))))));
}
let pushSyncing = null;
function syncPromisePush() {
  if (pushSyncing) return pushSyncing.then(() => syncPromisePush());   // 겹쳐 돌면 같은 알림이 두 번 걸린다
  return (pushSyncing = (async () => {
    if (!push.topic() || !navigator.onLine || state.demo) return;
    const t = today(), events = await idb.events();
    // want = { 예약id: { date, sig, alarms, click } } — 오늘~사흘 뒤 루틴(요일별 시각 + 하루만 바꾼 것). 누르지 않아도 걸린다.
    // want에 없는 옛 예약(전날 밤 셔틀/차 알림 move-…, 없앤 루틴)은 아래에서 지워진다
    state.events = events;
    const want = {};
    for (const date of [0, 1, 2, 3].map(n => addDaysStr(t, n))) {
      for (const p of dayPromises(date)) {
        if (promiseEvIn(events, 'promise-result', p.id) || promiseEvIn(events, 'promise-skip', p.id)) continue;   // 이미 남긴 약속
        const byId = type => promiseEvIn(events, type, p.id);
        const st = byId('promise-start');
        if (byId('promise-end')) continue;   // 끝낸 약속 — 남은 알림을 모두 지운다
        want[p.id] = st ? { date, sig: 'started', alarms: () => quietAlarm(p, st.payload.at), click: `#promise/${p.id}` }
          : { date, sig: `${p.date} ${p.start}-${p.end}`, alarms: () => promiseAlarms(p), click: `#promise/${p.id}` };
      }
    }
    // 🌱 14시(그때까지 한 것이 없는 날만) · 🌙 21시(매일). 예약 범위에서 가장 늦은 한 건은 "앱을 한 번만 열어 주세요"로 보낸다.
    // 옛 nudge-·calm- 예약은 want에 없으므로 아래에서 지워진다
    const fiveList = [];
    for (const date of [0, 1, 2, 3].map(n => addDaysStr(t, n))) {
      if (fiveQuiet(events, date)) fiveList.push({ id: `five-${date}`, date, hm: C.FIVE_HM, click: '#five' });
      if (ls.get('night.done') !== date) fiveList.push({ id: `eve-${date}`, date, hm: C.FIVE_EVE_HM, click: '#eve' });
    }
    const fiveAt = x => new Date(`${x.date}T${x.hm}:00`).getTime();
    const fiveLive = fiveList.filter(x => fiveAt(x) > Date.now() + PUSH_LEAD_MS && fiveAt(x) < Date.now() + PUSH_MAX_MS);
    const fiveLast = fiveLive.reduce((a, b) => (a && fiveAt(a) > fiveAt(b) ? a : b), null);
    for (const x of fiveLive) {
      const last = x === fiveLast;
      want[x.id] = { date: x.date, sig: `${x.id.slice(0, 4)} ${x.hm}${last ? ' last' : ''}`, alarms: () => fiveAlarms(x, fiveAt(x), last), click: x.click };
    }
    const saved = ls.get('promisePush') || {};
    for (const id of Object.keys(saved)) {
      const w = want[id];
      if (w && saved[id].sig === w.sig) continue;
      if (!w && (saved[id].date || id.slice(0, 10)) < t) { delete saved[id]; continue; }   // 지난 날 알림은 ntfy가 이미 보냈다
      for (const mid of saved[id].ids) await push.cancel(mid);
      delete saved[id]; ls.set('promisePush', saved);
    }
    for (const [id, w] of Object.entries(want)) {
      if (saved[id]) continue;
      const alarms = w.alarms();
      if (!alarms.length) continue;   // 다 지났거나 아직 3일 밖 — 다음에 열 때 다시 본다
      const ids = [];
      try {
        for (const x of alarms) ids.push(await push.send({ title: x.title, message: x.message, at: x.t, priority: x.priority, tags: x.tags || ['green_heart'], click: NTFY.click + w.click }));
      } catch (err) {
        for (const mid of ids) await push.cancel(mid);   // 반쯤 걸린 예약은 지우고 다음에 통째로 다시
        console.warn('약속 푸시 예약 실패', err); return;
      }
      saved[id] = { date: w.date, sig: w.sig, ids }; ls.set('promisePush', saved);
    }
    ls.set('promisePush', saved);
  })().finally(() => { pushSyncing = null; }));
}

// ============ 🌱 가라앉은 날에도 5분 — PRD tasks/prd-five-minute-action.md (앱 v43) ============
// 14:00·21:00 알림(위 syncPromisePush) → #five · #eve. 화면에는 그림 한 대목 · 행동 하나 · [5분 할게요]만 — 시작하는 방법은 안내하지 않는다
// (▶ 시작하기는 단계가 늘 같아서 그때 있는 자리와 맞지 않았다). 5분만 해도 성공이고, 앱은 더 하라고 권하지 않는다.
// 이벤트: five-start {fid, act, kind}(PC는 적지 않는다) · five-end {fid, act, result} → 메모 `🌱 5분: 행동 · 결말` · vision-add {text} → wiki/coach/vision.md
// 이번 주 일 = 기존 week-goal-add(주간 계획 🎯 이번 주 목표). 그림·늘 있는 행동은 요약 vision으로만 온다(암호화) — 이 파일에는 내용을 두지 않는다.
// 알림 글에는 일의 이름·그림 문장을 넣지 않는다(ntfy 공용 서버를 평문으로 지난다).
const FIVE_OK = ['성공', '더 나아가기'];
const FIVE_SYNC = ['five-start', 'five-end', 'goal-set', 'promise-undo'];   // 14시 알림을 걸지 말지가 바뀌는 기록 (CALM_TYPES에 없는 것)
const FIVE_MEMO_RE = /🌱 5분: (.+) · (성공|더 나아가기)\s*$/m;
const fiveMs = () => (state.demoSec || (C.FIVE_MIN || 5) * 60) * 1000;
const vision = () => (state.snap && state.snap.vision) || { lines: [], always: [] };
// 그날의 5분 행동: none(없음) · open(시작만 함) · done(성공·더 나아가기) · missed(못 했어요·답 없음)
function fiveOf(events, date) {
  const evs = events.filter(e => e.date === date && (e.type === 'five-start' || e.type === 'five-end')).sort((a, b) => a.ts - b.ts);
  const ends = evs.filter(e => e.type === 'five-end'), ok = ends.filter(e => FIVE_OK.includes(e.payload.result)).pop();
  if (ok) return { state: 'done', act: ok.payload.act };
  const d = state.snap && state.snap.days && state.snap.days[date], m = d && String(d.memo || '').match(FIVE_MEMO_RE);
  if (m) return { state: 'done', act: m[1] };
  const open = evs.filter(e => e.type === 'five-start' && !ends.some(x => x.payload.fid === e.payload.fid)).pop();
  if (open) return { state: 'open', fid: open.payload.fid, act: open.payload.act, kind: open.payload.kind };
  return { state: ends.length ? 'missed' : 'none' };
}
// 14시 알림을 둘 날인가 — 그때까지 공부 기록·약속 ✓·오늘 할 일 체크·5분 행동이 하나도 없는 날
function fiveQuiet(events, date) {
  const d = state.snap && state.snap.days && state.snap.days[date];
  if (hasStudy(events, date) || fiveOf(events, date).state !== 'none') return false;
  if (events.some(e => e.type === 'promise-result' && e.payload.date === date && promiseEvIn(events, 'promise-result', e.payload.id))) return false;
  if (((state.snap && state.snap.promises) || []).some(r => (r.date || String(r.id).slice(0, 10)) === date)) return false;
  const lastGoal = {};
  for (const e of events.filter(x => x.type === 'goal-set' && x.date === date).sort((a, b) => a.ts - b.ts)) lastGoal[e.payload.text] = !!e.payload.done;
  return !Object.values(lastGoal).some(Boolean) && !(d && (d.goals || []).some(g => g.done && lastGoal[g.text] !== false));
}
function fiveAlarms(x, t, last) {
  if (last) return [{ t, priority: 3, title: '🌱 앱을 한 번만 열어 주세요', message: '며칠 못 봤어요. 열기만 해도 돼요', tags: ['seedling'] }];
  return [x.click === '#eve' ? { t, priority: 3, title: '🌙 오늘을 마감할까요?', message: '한 화면에서 적은 것만 남겨요', tags: ['crescent_moon'] }
    : { t, priority: 3, title: '🌱 지금 5분만 해 볼까요?', message: '눌러서 하나만 골라요', tags: ['seedling'] }];
}
const isVisionDay = date => wdOf(date) === (C.VISION_WD || 0) && Math.floor(dayNum(mondayOf(date)) / 7) % (C.VISION_EVERY_WEEKS || 1) === 0;
// 이번 주 일 — 주간 계획 🎯 이번 주 목표 중 남은 것. 폰에서 뺀 이름은 이 폰에서만 숨긴다(주간 계획 파일은 PC에서 고친다)
const fiveHidden = () => { const h = ls.get('five.hide'); return h && h.week === isoWeek(today()) ? h.texts || [] : []; };
const fiveWeek = () => { const hide = fiveHidden(); return weekGoalsNow().filter(g => !g.done && !g.depth && !hide.includes(g.text)).map(g => g.text); };
// 행동 후보: (미래 일기 요일이면) 미래 일기 → 이번 주 일 → 늘 있는 행동. 이번 주 일이 없으면 계획 세우기가 먼저
function fiveCands(date) {
  const week = fiveWeek().slice(0, C.FIVE_WEEK_MAX || 3), out = [];
  if (isVisionDay(date) && !state.events.some(e => e.type === 'vision-add' && e.date === date)) out.push({ kind: 'vision', text: '미래 일기 한 단락 쓰기' });
  if (!week.length) out.push({ kind: 'plan', text: '계획 세우기' });
  for (const t of week) out.push({ kind: 'week', text: t });
  for (const t of vision().always || []) out.push({ kind: 'always', text: t });
  return out;
}
const fiveEndBtns = () => FIVE_OK.map(r => `<button class="btn five-end" data-act="five-end" data-r="${r}">${r}</button>`).join('');
function fiveVisionLine() {
  const lines = vision().lines || [];
  if (!lines.length) return '';
  if (state.fiveVi == null) { state.fiveVi = ((ls.get('five.vi') ?? -1) + 1) % lines.length; ls.set('five.vi', state.fiveVi); }   // 열 때마다 다음 대목
  const t = lines[state.fiveVi % lines.length], n = C.VISION_SHOW_LEN || 120;
  return `<p class="five-vision">${esc(t.length > n ? t.slice(0, n) + '…' : t)}</p>`;
}
function fiveWeekBox() {
  return `<div class="five-sec"><h2>이번 주 일</h2><p class="muted small">이름만 적어요. 주간 계획에도 들어가요</p>
    <ul class="five-wl">${fiveWeek().map(t => `<li><span>${esc(t)}</span><button class="link small" data-act="five-week-hide" data-t="${esc(t)}">빼기</button></li>`).join('')}</ul>
    <div class="inline"><input class="field" id="five-week-in" data-keep placeholder="예) 발표 자료 초안" maxlength="${C.FIVE_WEEK_LEN || 60}" enterkeyhint="done" autocomplete="off"><button class="btn" data-act="five-week-add">추가</button></div></div>`;
}
function drawFiveHome() {
  const box = $('#five-home'), date = today();
  if (dayLocked(date)) { box.innerHTML = ''; box.hidden = true; return; }
  const f = fiveOf(state.events, date), run = ls.get('five');
  const head = done => `${node(done)}<h2>${C.FIVE_MIN}분</h2>`;
  box.hidden = false; box.classList.toggle('here', f.state !== 'done');
  if (f.state === 'open' && run && run.fid === f.fid && run.endAt > Date.now()) box.innerHTML = `${head()}<a class="btn wide" href="#five">${esc(f.act)} · ${C.FIVE_MIN}분 하는 중</a>`;
  else if (f.state === 'open') box.innerHTML = `${head()}<div class="five-q">${esc(f.act)} ${C.FIVE_MIN}분, 했나요?</div><div class="row two">${fiveEndBtns()}</div>`;
  else if (f.state === 'done') box.innerHTML = `${head(true)}<p class="five-done-line">오늘 ${C.FIVE_MIN}분 했어요 · <b>${esc(f.act)}</b></p>`;
  else box.innerHTML = `${head()}<a class="btn wide" href="#five">지금 ${C.FIVE_MIN}분만 해 볼까요?</a>`;
}
const fiveStepN = left => Math.max(0, Math.floor((fiveMs() - left) / (fiveMs() / (C.FIVE_MIN || 5))));
// 다섯 걸음 (앱 v44) — 지난 분만큼 채워지고 끝에 스마일
const fiveSteps = n => { const min = C.FIVE_MIN || 5; return `<div class="steps5" id="five-steps" data-n="${n}" role="img" aria-label="${min}분 가운데 ${n}분 지남">${
  Array.from({ length: min }, (_, i) => (i ? '<s></s>' : '') + (i === min - 1 ? `<i class="end ${n >= min ? 'on' : ''}">${SMILE}</i>` : `<i class="${i < n ? 'on' : ''}"></i>`)).join('')}<span>${min}분</span></div>`; };
function drawFive() {
  const box = $('#five'), date = today(), keep = {};
  for (const el of box.querySelectorAll('[data-keep]')) keep[el.id] = el.value;   // 다시 그려도 쓰던 글은 남긴다
  const f = fiveOf(state.events, date), run = ls.get('five'), eve = !!state.fiveEve, min = C.FIVE_MIN || 5;
  const diary = `<div class="five-sec"><h2>한 줄 일기</h2><textarea id="five-diary" data-keep rows="2" placeholder="지금 마음 한 줄"></textarea><button class="btn mt" data-act="five-diary-save">남기기</button></div>`;
  let html;
  if (state.fiveWhy) {   // 기분 1~2를 남긴 직후 — 한 줄(건너뛰기 가능, AI 답 없음) → 5분 화면
    html = `<h2>무슨 일이 있었나요?</h2><input class="field" id="five-why" data-keep maxlength="200" placeholder="한 줄만. 안 적어도 돼요" enterkeyhint="done" autocomplete="off">
      <div class="row two"><button class="btn" data-act="five-why-skip">건너뛰기</button><button class="btn primary" data-act="five-why-save">남기기</button></div>`;
  } else if (f.state === 'open') {
    const left = run && run.fid === f.fid ? run.endAt - Date.now() : 0;
    const extra = f.kind === 'vision' ? `<div class="five-sec"><textarea id="five-vision" data-keep rows="5" placeholder="되고 싶은 어느 하루를 일기처럼 한 단락"></textarea><button class="btn mt" data-act="five-vision-save">그림에 더하기</button></div>`
      : f.kind === 'plan' ? fiveWeekBox() : '';
    html = `<div class="five-act">${esc(f.act)}</div>` + (left > 0
      ? `${fiveSteps(fiveStepN(left))}<div class="timer" id="five-timer">${fmt(left)}</div><p class="muted small">화면을 닫아도 ${min}분 뒤에 알려 줘요</p>`
      : `<p class="five-q">${eve ? '했나요?' : `${min}분 지났어요`}</p><div class="row ${eve ? 'three' : 'two'}">${fiveEndBtns()}${eve ? '<button class="btn" data-act="five-end" data-r="못 했어요">못 했어요</button>' : ''}</div>`) + extra;
  } else if (f.state === 'done') {
    html = `${fiveSteps(min)}<p class="five-done">오늘 ${min}분 했어요</p><div class="five-act">${esc(f.act)}</div>${diary}`;
  } else if (f.state === 'missed' && eve && !state.fiveRetry) {
    html = `${diary.replace('<div class="five-sec">', '<div>')}<button class="btn wide mt" data-act="five-again">지금 ${min}분만 해 볼래요</button>`;
  } else {
    const cands = fiveCands(date), c = cands[(state.fiveIdx || 0) % cands.length];
    html = `${fiveVisionLine()}<div class="five-act">${esc(c.text)}</div>${fiveSteps(0)}
      <button class="btn primary wide big" data-act="five-go">${min}분 할게요</button>
      ${cands.length > 1 ? '<button class="btn wide mt" data-act="five-other">다른 것</button>' : ''}<div class="five-fix"><button class="link small" data-act="five-week-open">이번 주 일 고치기</button></div>
      ${state.fiveEdit ? fiveWeekBox() : ''}${eve ? diary : ''}`;
  }
  box.innerHTML = html;
  for (const [id, v] of Object.entries(keep)) { const el = id && document.getElementById(id); if (el && v) el.value = v; }
}
async function fiveStart(c) {
  const now = Date.now(), fid = 'f' + now.toString(36), endAt = now + fiveMs();
  let pushId = null;   // 끝을 한 번 알리는 보통 알림 — 꺼야 하는 알람이 아니다. 못 걸어도 화면의 남은 시간은 흐른다
  try { if (push.topic() && navigator.onLine && !state.demo) pushId = await push.send({ title: `🌱 ${C.FIVE_MIN}분 지났어요`, message: '했다는 것만 남겨요', at: endAt, tags: ['seedling'], click: NTFY.click + '#five' }); } catch {}
  ls.set('five', { date: today(), fid, endAt, pushId });
  state.fiveEdit = false;
  await record('five-start', { fid, act: c.text, kind: c.kind });
}
async function fiveEnd(result) {
  const f = fiveOf(state.events, today()), run = ls.get('five');
  if (f.state !== 'open') return;
  const el = $('#five-vision'), text = el ? el.value.replace(/\s+/g, ' ').trim() : '';
  if (text) { el.value = ''; await record('vision-add', { text: text.slice(0, 600) }); }   // 쓰던 미래 일기는 같이 남긴다
  if (run && run.pushId && Date.now() < run.endAt) push.cancel(run.pushId);
  ls.set('five', null);
  await record('five-end', { fid: f.fid, act: f.act, result });
  toast(FIVE_OK.includes(result) ? '🌱 남겼어요' : '남겨 둘게요');
}
// 시작만 하고 답 없이 날이 바뀐 5분 행동을 "답 없음"으로 닫는다 (그날 노트에 남는다)
async function fiveSweep() {
  const t = today(), evs = await idb.events();
  for (const e of evs.filter(x => x.type === 'five-start' && x.date < t))
    if (!evs.some(x => x.type === 'five-end' && x.payload.fid === e.payload.fid)) await record('five-end', { fid: e.payload.fid, act: e.payload.act, result: '답 없음' }, e.date);
}
async function fiveClick(d) {
  const date = today(), el = id => document.getElementById(id), val = id => (el(id) ? el(id).value.replace(/\s+/g, ' ').trim() : ''), clear = id => { if (el(id)) el(id).value = ''; };
  switch (d.act) {
    case 'five-go': { const cands = fiveCands(date); await fiveStart(cands[(state.fiveIdx || 0) % cands.length]); return; }
    case 'five-other': state.fiveIdx = (state.fiveIdx || 0) + 1; drawFive(); return;
    case 'five-again': state.fiveRetry = true; drawFive(); return;
    case 'five-end': await fiveEnd(d.r); return;
    case 'five-week-open': state.fiveEdit = !state.fiveEdit; drawFive(); if (el('five-week-in')) el('five-week-in').focus(); return;
    case 'five-week-add': {
      const text = val('five-week-in').slice(0, C.FIVE_WEEK_LEN || 60), wk = isoWeek(date); if (!text) return;
      clear('five-week-in'); ls.set('five.hide', { week: wk, texts: fiveHidden().filter(t => t !== text) });
      if (weekGoalsNow().some(g => g.text === text)) drawFive(); else await record('week-goal-add', { week: wk, text });
      return;
    }
    case 'five-week-hide': ls.set('five.hide', { week: isoWeek(date), texts: [...fiveHidden(), d.t] }); drawFive(); return;
    case 'five-vision-save': {
      const text = val('five-vision'); if (!text) { toast('한 문장만 적어도 돼요'); return; }
      clear('five-vision'); await record('vision-add', { text: text.slice(0, 600) }); toast('🔮 그림에 더했어요'); return;
    }
    case 'five-diary-save': {
      const text = val('five-diary'); if (!text) { toast('한 줄만 적어 주세요'); return; }
      clear('five-diary'); await record('memo', { text }); toast('✍️ 남겼어요'); return;
    }
    case 'five-why-save': case 'five-why-skip': {
      const text = d.act === 'five-why-save' ? val('five-why') : '';
      clear('five-why'); state.fiveWhy = false;
      if (text) await record('memo', { text: `💭 ${text}` }); else drawFive();
      return;
    }
  }
}

// ============ 화면 그리기 ============
// ============ 나의 그림 (앱 v57, 2026-12-21) ============
// 요약 board(PC의 wiki/coach/vision-board.md)를 점선 길 위의 정거장으로 위에서부터 그대로 그린다.
// 내용은 요약으로만 온다(암호화) — 이 파일에는 글을 두지 않는다. 정거장 형태: stamps · cards · table · todo · day.
// 체크는 이 폰에만 둔다(ls 'board.checks', 글이 열쇠) — PC로 보내지 않는다.
function boardStop(s) {
  const done = s.mark === '도장', goal = s.mark === '도착', checks = ls.get('board.checks') || {};
  const dot = done ? node(true) : `<i class="node${goal ? ' goal' : ''}"></i>`;
  const tag = s.mark && !done ? `<span class="bd-mark${goal ? ' goal' : ''}">${esc(s.mark)}</span>` : '';
  const body = {
    stamps: () => `<div class="bd-stamps">${s.items.map(c => `<span>${esc(c[0])}</span>`).join('')}</div>`,
    cards: () => `<ul class="bd-cards">${s.items.map(c => `<li><b>${esc(c[0])}</b>${c[1] ? `<small>${esc(c[1])}</small>` : ''}</li>`).join('')}</ul>`,
    table: () => `<ul class="bd-rows">${s.items.map(c => `<li><b>${esc(c[0])}</b>${c.slice(1).map((x, i) => `<span><em>${esc((s.head || [])[i + 1] || '')}</em>${esc(x)}</span>`).join('')}</li>`).join('')}</ul>`,
    todo: () => `<ul class="goals bd-todo">${s.items.map(c => `<li class="${checks[c[0]] ? 'done' : ''}"><input type="checkbox" id="bd-${esc(c[0])}" data-board="${esc(c[0])}"${checks[c[0]] ? ' checked' : ''}><label for="bd-${esc(c[0])}"><span>${esc(c[0])}</span></label></li>`).join('')}</ul>`,
    day: () => `<ul class="bd-day">${s.items.map(c => { const t = c[1] || '', hi = t.startsWith('!'); return `<li class="${hi ? 'hi' : ''}"><b>${esc(c[0])}</b><span>${esc(hi ? t.slice(1) : t)}</span></li>`; }).join('')}</ul>`,
  }[s.kind];
  return `<section class="stop">${dot}<h2>${esc(s.name)}${tag}</h2>${s.sub ? `<p class="bd-sub">${esc(s.sub)}</p>` : ''}${body ? body() : ''}</section>`;
}
function drawBoard() {
  const box = $('#board-box'), b = state.snap && state.snap.board;
  if (!b || !(b.stops || []).length) { box.innerHTML = '<p class="muted">아직 그림이 오지 않았어요. PC가 요약을 새로 쓰면 여기에 보여요.</p>'; return; }
  box.innerHTML = `<div class="bd-head"><h2>${esc(b.title)}</h2>${b.sub ? `<p>${esc(b.sub)}</p>` : ''}</div><div class="trail">${b.stops.map(boardStop).join('')}</div>`;
}
$('#board-box').addEventListener('change', e => {
  const k = e.target.dataset && e.target.dataset.board; if (!k) return;
  ls.set('board.checks', { ...(ls.get('board.checks') || {}), [k]: e.target.checked });
  drawBoard();
});

const VIEWS = { '': '지금 무엇이 필요할까?', routine: '루틴 관리', week: '이번 주 일정', rest: '쉬기', start: '시작하기', paper: '오늘의 논문', log: '정리하기', run: '지금 5분', prun: '약속', coach: '코치', night: '하루 마감', fit: '운동 코치', five: '5분', board: '나의 그림' };
const view = () => { const v = location.hash.replace('#', ''); return v in VIEWS ? v : ''; };

async function renderSync() {
  const events = await idb.events();
  const waiting = events.filter(e => !e.sent).length;
  const chip = $('#sync');
  chip.hidden = !state.connected;
  if (!navigator.onLine) { chip.className = 'chip off'; chip.textContent = waiting ? `오프라인 · 올릴 기록 ${waiting}건` : '오프라인'; }
  else if (waiting) { chip.className = 'chip wait'; chip.textContent = state.hasKey ? `올릴 기록 ${waiting}건` : `암호 문구 정하면 올림 ${waiting}건`; }
  else { chip.className = 'chip'; chip.textContent = '모두 올림'; }
  $('#reconnect').hidden = !state.revoked;
}

// 오늘 목표 = 스냅샷 목표 + 폰에서 바꾼 체크 상태 (PC가 아직 병합하지 않았어도 내가 누른 대로 보이게)
// ⚡ 기록 탭 — 고른 탭의 접두어를 줄 앞에 붙여 quick 이벤트로 보낸다 (PC applyQuick이 접두어로 섹션을 고른다)
const QUICK_TABS = {
  한: { label: '한 일', ph: '목록에 없는 것 — 연구 30', hint: '체크하고 분을 고르거나, 없는 건 적어요' },
  밥: { label: '밥', ph: '점심 김치찌개', hint: '끼니와 메뉴' },
  몸: { label: '몸', ph: '', hint: '누르고 남기기 — 바꾼 값만 저장돼요' },
  목표: { label: '목표', ph: '산책 20분', hint: '🎯 이 날 목표에 바로 추가돼요' },
  메모: { label: '메모', ph: '오늘 있었던 일', hint: '하루 노트 메모에 남아요' },
};
const QUICK_RE = /^(한|밥|몸|목표|메모)\s*[:：]?\s+(.+)$/;   // server.js applyQuick과 같은 규칙
const quickTab = () => (logOffset() > 0 ? '목표' : ls.get('quickTab') in QUICK_TABS ? ls.get('quickTab') : '한');   // 내일은 목표만

// 🧺 어제 | 오늘 | 내일 (US-210) — 들어올 때마다 오늘. 날짜는 3시 컷오프 today() 기준
const logOffset = () => state.logOffset || 0;
const logDate = () => addDaysStr(today(), logOffset());
const LOG_DAYS = [[-1, '어제'], [0, '오늘'], [1, '내일']];
const logLabel = () => LOG_DAYS.find(([n]) => n === logOffset())[1];
const dayLocked = date => !!(state.snap && state.snap.days && state.snap.days[date] && state.snap.days[date].locked);
function drawLogDay() {
  const off = logOffset(), date = logDate();
  $('#log-day').innerHTML = `<div class="log-day ${off ? 'off' : ''}"><div class="log-seg" role="tablist" aria-label="기록할 날">${LOG_DAYS.map(([n, l]) =>
    `<button role="tab" aria-selected="${n === off}" class="${n === off ? 'on' : ''}" data-logday="${n}">${l}</button>`).join('')}</div>
    ${off ? `<p class="log-now">${logLabel()}(${+date.slice(5, 7)}.${+date.slice(8)})에 기록 중</p>` : ''}
    ${dayLocked(date) ? `<p class="log-lock">🔒 잠긴 날이라 내용은 보이지 않아요. 여기서 남기면 PC의 늦은 기록(mobile-late.md)으로 모여요.</p>` : ''}</div>`;
}
function pastPromiseCard(date) {
  const ps = dayPromises(date);
  if (!ps.length) return '';
  return `<section class="card promise folded"><div class="next-head"><span class="hd">어제 약속 ${ps.filter(p => promiseStatus(p).s === 'done').length}/${ps.length}</span></div>${promiseRows(date, ps)}</section>`;
}
function drawLogPromises() {
  const date = logDate(), box = $('#log-promises');
  if (dayLocked(date) || !routines().length) { box.innerHTML = ''; return; }
  box.innerHTML = logOffset() < 0 ? pastPromiseCard(date) : promiseCard(date, true);
}
// 이 날 먹은 것·메모 = PC 반영분 + 아직 반영되지 않은 폰 기록 (US-211)
function dayRecords(date) {
  const day = (state.snap && state.snap.days && state.snap.days[date]) || {};
  const rows = [];
  for (const l of String(day.meals || '').split(/\r?\n/)) { const t = l.replace(/^\s*-\s*/, '').trim(); if (t) rows.push({ kind: '밥', text: t }); }
  for (const b of String(day.memo || '').split(/\r?\n\s*\r?\n/)) { const t = b.trim(); if (t && !t.includes('💚 약속:')) rows.push({ kind: '메모', text: t }); }   // 약속은 위 카드에 있다
  for (const e of pendingEvents(['quick', 'memo']).filter(e => e.date === date)) {
    if (e.type === 'memo') rows.push({ kind: '메모', text: e.payload.text, wait: true });
    else for (const l of quickLines(e.payload.text)) if (l.kind === '밥' || l.kind === '메모') rows.push({ kind: l.kind, text: l.text, wait: true });
  }
  return rows;
}
function quickLines(text) {
  return String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .map(l => { const m = l.match(QUICK_RE); return m ? { kind: m[1], text: m[2].trim() } : { kind: '메모', text: l }; });
}

// ✅ 한 일 체크리스트 (앱 v20, 호호 "한 일 입력이 불편해") — 오늘 약속·자주 한 활동을 체크로 남긴다.
// 체크 → 분 버튼 → did {act, min} · 체크 풀기 → did-undo {act} (PC가 같은 활동명의 마지막 줄을 지운다)
const PROMISE_ACT = { log: '기록', gym: '운동', study: '공부', research: '논문' };
const promiseActOf = r => PROMISE_ACT[r.kind] || PROMISE_ACT[aliasKind(r.kind)] || (r.kind === 'care' ? '나를 아끼는 시간' : (kindOf(r.kind) || {}).name || '약속');   // server coach-promises.js와 같은 이름
const DID_MINS = [15, 30, 60, 90, 120];
function didNow(date) {   // 스냅샷의 한 일 + PC가 아직 반영하지 않은 내 기록
  const day = state.snap && state.snap.days && state.snap.days[date];
  const list = ((day && day.did) || []).map(x => ({ ...x }));
  for (const e of pendingEvents(['did', 'did-undo', 'quick']).filter(e => e.date === date)) {
    if (e.type === 'did') list.push({ act: e.payload.act, min: e.payload.min || null });
    else if (e.type === 'did-undo') { const i = list.map(x => x.act).lastIndexOf(e.payload.act); if (i >= 0) list.splice(i, 1); }
    else for (const l of quickLines(e.payload.text)) if (l.kind === '한') {
      const m = l.text.match(/^(.*\S)\s+(\d{1,4})$/); list.push(m ? { act: m[1], min: +m[2] } : { act: l.text, min: null });
    }
  }
  return list;
}
function drawDidList() {
  const el = $('#did-list');
  el.hidden = quickTab() !== '한'; if (el.hidden) return;
  const date = logDate(), done = didNow(date);
  const fromPromises = dayPromises(date).map(x => PROMISE_ACT[aliasKind(x.kind)]).filter(Boolean);
  // 끝낸 약속은 한 일에 체크된 채 보이기만 한다 — did를 만들지 않아 같은 시간이 두 번 집계되지 않는다 (US-208)
  const kept = promiseResults().filter(r => r.date === date), keptActs = kept.map(promiseActOf);
  const acts = [...new Set([...done.map(x => x.act), ...fromPromises, ...((state.snap && state.snap.acts) || [])])]
    .filter(a => !keptActs.includes(a) || done.some(x => x.act === a) || state.didPick === a);
  el.innerHTML = kept.map(r => `<li class="done p-kept"><input type="checkbox" checked data-pact="1" aria-label="${esc(promiseActOf(r))} 약속 기록">
    <span>${esc(promiseActOf(r))}${r.min ? ` <span class="muted small">${r.min}분</span>` : ''} ✓ 💚</span></li>`).join('') + acts.map(act => {
    const mine = done.filter(x => x.act === act), mins = mine.map(x => x.min).filter(Boolean);
    return `<li class="${mine.length ? 'done' : ''}"><input type="checkbox" data-did="${esc(act)}" ${mine.length || state.didPick === act ? 'checked' : ''} aria-label="${esc(act)}">
      <span>${esc(act)}${mins.length ? ` <span class="muted small">${mins.map(m => m + '분').join(' · ')}</span>` : ''}</span>
      ${state.didPick === act ? `<div class="chips small-chips did-mins">${['', ...DID_MINS].map(m =>
        `<button class="chip-btn" data-didmin="${m}" data-act-name="${esc(act)}">${m ? m + '분' : '분 없이'}</button>`).join('')}</div>` : ''}</li>`;
  }).join('');
}

// 💪 몸 탭 — 입력할 값이 정해져 있어서 글 대신 버튼·숫자 칸으로 받고, 바뀐 값만 body 이벤트로 보낸다 (PC는 op set)
const BODY_KEYS = ['energy', 'mood', 'weight', 'water', 'steps', 'bed', 'wake'];   // bed = 전날 밤 취침, wake = 이 날 기상 (앱 v61)
const BODY_OK = { weight: /^\d{2,3}(\.\d)?$/, steps: /^\d{1,6}$/ };   // server.js BODY_FIELDS와 같은 규칙
function parseBodyText(text) {   // server.js parseBody와 같은 규칙 (quick의 "몸 …" 줄)
  const out = {};
  for (const [re, k] of [[/(?:체력|에너지)\s*([1-5])/, 'energy'], [/기분\s*([1-5])/, 'mood'], [/(?:몸무게|체중)\s*(\d{2,3}(?:\.\d)?)/, 'weight'], [/물\s*(\d{1,2})/, 'water'], [/걸음\s*(\d{1,6})/, 'steps']]) {
    const m = String(text).match(re); if (m) out[k] = m[1];
  }
  return out;
}
// 오늘 몸 상태 = 스냅샷 값 + PC가 아직 반영하지 않은 내 기록
function bodyNow(date) {
  const day = state.snap && state.snap.days && state.snap.days[date];
  const b = Object.fromEntries(BODY_KEYS.map(k => [k, String((day && day.body && day.body[k]) || '')]));
  for (const e of pendingEvents(['body', 'quick']).filter(e => e.date === date)) {
    if (e.type === 'body') { for (const k of e.payload.clear || []) b[k] = ''; for (const k of BODY_KEYS) if (e.payload[k] != null && e.payload[k] !== '') b[k] = String(e.payload[k]); }
    else for (const l of quickLines(e.payload.text)) if (l.kind === '몸') Object.assign(b, parseBodyText(l.text));
  }
  return b;
}
const bodyText = p => [p.energy && `체력 ${p.energy}`, p.mood && `기분 ${p.mood}`, p.weight && `몸무게 ${p.weight}kg`, p.water && `물 ${p.water}잔`, p.steps && `걸음 ${p.steps}`, p.bed && `취침 ${p.bed}`, p.wake && `기상 ${p.wake}`, (p.clear || []).length && `지움 ${p.clear.map(k => ({ weight: '몸무게', steps: '걸음', bed: '취침', wake: '기상' }[k])).join('·')}`].filter(Boolean).join(' · ');
function readBodyInputs() {
  if (!state.body) return;
  for (const k of ['weight', 'steps', 'bed', 'wake', 'bedNext']) { const el = $('#body-' + k); if (el) state.body[k] = el.value.trim(); }
}
// 자정~새벽 3시에는 오늘이 아직 어제 날짜라, 지금 자러 가는 시각은 다음 날 노트의 취침으로 보낸다 (앱 v62)
const lateNight = () => logOffset() === 0 && new Date().getHours() < C.DAY_CUTOFF_H;
function drawBodyForm() {
  if (!state.body) { state.body = bodyNow(logDate()); state.bodyBase = { ...state.body }; if (lateNight()) state.body.bedNext = bodyNow(addDaysStr(today(), 1)).bed; }
  const b = state.body;
  const scale = (k, label) => `<div class="body-row"><span class="body-k">${label}</span><div class="chips">${[1, 2, 3, 4, 5].map(n =>
    `<button class="chip-btn num ${b[k] === String(n) ? 'on' : ''}" data-body="${k}" data-n="${n}">${n}</button>`).join('')}</div></div>`;
  const time = (k, label, when) => `<div class="body-row"><span class="body-k">${label}</span><input class="field body-in time" id="body-${k}" type="time" aria-label="${when} ${label} 시각" value="${esc(b[k] || '')}"><span class="muted small">${when}</span></div>`;
  $('#body-form').innerHTML = `${lateNight() ? time('bedNext', '취침', '오늘 밤') : ''}${time('bed', '취침', '전날 밤')}${time('wake', '기상', '아침')}${scale('energy', '체력')}${scale('mood', '기분')}
    <div class="body-row"><span class="body-k">몸무게</span><input class="field body-in" id="body-weight" inputmode="decimal" placeholder="68.5" value="${esc(b.weight)}"><span class="muted small">kg</span></div>
    <div class="body-row"><span class="body-k">물</span><button class="chip-btn num" data-water="-1" aria-label="물 한 잔 빼기">−</button>
      <b class="water">${+b.water || 0}잔</b><button class="chip-btn num" data-water="1" aria-label="물 한 잔 더">+</button></div>
    <div class="body-row"><span class="body-k">걸음</span><input class="field body-in" id="body-steps" inputmode="numeric" placeholder="8000" value="${esc(b.steps)}"></div>`;
}
// 처음 값(base)에서 바꾼 것만 고른다. 적혀 있던 칸을 비우면 clear. 형식이 틀리면 안내하고 null — 몸 탭과 하루 마감이 같이 쓴다
function bodyDiff(b, base, cur) {
  const diff = {};
  for (const k of BODY_KEYS) if (b[k] !== '' && b[k] !== cur[k] && b[k] !== (base || {})[k]) diff[k] = b[k];   // 손대지 않은 칸은 그 사이 바뀐 값을 덮지 않는다
  const clear = ['weight', 'steps', 'bed', 'wake'].filter(k => b[k] === '' && (base || {})[k] && cur[k]);
  if (clear.length) diff.clear = clear;
  for (const [k, re] of Object.entries(BODY_OK)) if (diff[k] && !re.test(diff[k])) { toast(k === 'weight' ? '몸무게는 68.5처럼 적어 주세요' : '걸음은 숫자로 적어 주세요'); return null; }
  return diff;
}
async function saveBody() {
  readBodyInputs();
  const date = logDate(), cur = bodyNow(date), b = state.body || cur, diff = bodyDiff(b, state.bodyBase, cur);
  if (!diff) return;
  const next = addDaysStr(today(), 1), bedNext = lateNight() && b.bedNext && b.bedNext !== bodyNow(next).bed ? b.bedNext : '';
  if (!Object.keys(diff).length && !bedNext) { toast('바꾼 값이 없어요'); return; }
  state.body = null;
  if (bedNext) await record('body', { bed: bedNext }, next);
  if (Object.keys(diff).length) await record('body', diff, date); toast('💪 남겼어요');
  // 기분 1~2를 남기면 한 줄 칸 → 5분 화면 (앱 v43). 버튼 자리는 그대로 둔다
  if (date === today() && (diff.mood === '1' || diff.mood === '2')) { state.fiveWhy = true; location.hash = '#five'; }
}

// 📉 몸 탭 그래프 (앱 v36, 2026-11-20) — 요약 trend(PC가 계산)만 그린다. 하루 숫자는 그리지 않고 주 평균 점 + 목표까지 가는 점선.
// 아래 세 줄 = 이번 주 물·걸음·운동을 채운 날. 색·크기는 style.css의 .bt-* (인라인 style은 CSP가 막는다)
const TREND = { w: 320, h: 150, l: 30, r: 14, t: 12, b: 22 };
const dayNum = date => Math.round(new Date(date + 'T12:00:00').getTime() / 86400000);
function drawBodyTrend() {
  const box = $('#body-trend'), tr = state.snap && state.snap.trend;
  if (!tr) { box.innerHTML = ''; return; }
  const t = today(), pts = (tr.weeks || []).filter(w => w.avg != null).map(w => ({ x: dayNum(w.mon) + 3, y: w.avg, mon: w.mon }));
  let svg = '';
  if (pts.length) {
    const p = tr.path, x0 = dayNum(tr.weeks[0].mon), x1 = Math.max(p ? dayNum(p.to) : 0, dayNum(t)) + 2;
    const ys = pts.map(q => q.y).concat(p ? [p.fromKg, p.toKg] : []), y0 = Math.floor(Math.min(...ys) - 0.3), y1 = Math.ceil(Math.max(...ys) + 0.3);
    const X = x => TREND.l + (x - x0) / (x1 - x0) * (TREND.w - TREND.l - TREND.r), Y = y => TREND.t + (y1 - y) / (y1 - y0) * (TREND.h - TREND.t - TREND.b);
    const f = n => n.toFixed(1), md = date => `${+date.slice(5, 7)}/${+date.slice(8)}`;
    for (let y = y0; y <= y1; y++) svg += `<line class="bt-grid" x1="${TREND.l}" x2="${TREND.w - TREND.r}" y1="${f(Y(y))}" y2="${f(Y(y))}"/><text class="bt-tick" x="${TREND.l - 5}" y="${f(Y(y) + 3.5)}" text-anchor="end">${y}</text>`;
    const ticks = [tr.weeks[0].mon, tr.weeks[Math.floor(tr.weeks.length / 2)].mon, mondayOf(t)].concat(p ? [p.to] : []);
    for (const d of [...new Set(ticks)]) svg += `<text class="bt-tick" x="${f(X(dayNum(d)))}" y="${TREND.h - 6}" text-anchor="middle">${md(d)}</text>`;
    if (p) svg += `<line class="bt-path" x1="${f(X(dayNum(p.from)))}" y1="${f(Y(p.fromKg))}" x2="${f(X(dayNum(p.to)))}" y2="${f(Y(p.toKg))}"/>`
      + `<circle class="bt-goal" cx="${f(X(dayNum(p.to)))}" cy="${f(Y(p.toKg))}" r="5"/><text class="bt-goal-t" x="${f(X(dayNum(p.to)) - 8)}" y="${f(Y(p.toKg) + 4)}" text-anchor="end">${p.toKg}</text>`;
    svg += `<polyline class="bt-line" points="${pts.map(q => `${f(X(q.x))},${f(Y(q.y))}`).join(' ')}"/>` + pts.map((q, i) => `<circle class="bt-pt${i === pts.length - 1 ? ' now' : ''}" cx="${f(X(q.x))}" cy="${f(Y(q.y))}" r="${i === pts.length - 1 ? 4.5 : 3}"/>`).join('');
    const last = pts[pts.length - 1];
    svg += `<text class="bt-now-t" x="${f(X(last.x))}" y="${f(Y(last.y) - 9)}" text-anchor="middle">${last.y.toFixed(1)}</text>`;
  }
  const cur = (tr.weeks || []).find(w => w.mon === mondayOf(t)), p = tr.path, bits = [];
  if (cur && cur.avg != null) {
    bits.push(`이번 주 <b>${cur.avg.toFixed(1)}</b>`);
    if (tr.floor7 != null) bits.push(`7일 바닥 ${tr.floor7.toFixed(1)}`);
    if (p && t >= p.from && t <= p.to) {
      const want = p.fromKg + (p.toKg - p.fromKg) * (dayNum(t) - dayNum(p.from)) / (dayNum(p.to) - dayNum(p.from)), gap = Math.round((cur.avg - want) * 10) / 10;
      bits.push(gap > 0 ? `가는 길보다 ${gap.toFixed(1)} 위` : gap < 0 ? `가는 길보다 ${(-gap).toFixed(1)} 아래 👏` : '가는 길 위 👏');
    }
  } else bits.push('이번 주 몸무게 기록이 아직 없어요');
  // 이번 주 행동 — 오늘 값은 PC가 아직 반영하지 않은 내 기록까지
  const now = bodyNow(t), week = (tr.week || []).map(d => (d.date === t && !d.locked ? { ...d, water: +now.water || d.water || 0, steps: +now.steps || d.steps || 0, ex: d.ex || movedOn(t) || (tr.stepGoal > 0 && +now.steps >= tr.stepGoal) } : d));
  const row = (label, ok, tail) => {
    const n = week.filter(d => d.date <= t && !d.locked && ok(d)).length;
    return `<div class="bt-row"><span class="bt-k">${label}</span><span class="bt-dots">${week.map(d => `<i class="bt-dot ${d.date > t ? 'fut' : !d.locked && ok(d) ? 'on' : ''}" title="${d.date}"></i>`).join('')}</span><b class="bt-n">${tail(n)}</b></div>`;
  };
  box.innerHTML = `<h3 class="bt-h">📉 몸무게 · 주 평균</h3>${p ? `<p class="muted small bt-legend">점선 = ${+p.to.slice(5, 7)}월 말 ${p.toKg}까지 가는 길</p>` : ''}
    ${svg ? `<svg class="bt-svg" viewBox="0 0 ${TREND.w} ${TREND.h}" role="img" aria-label="몸무게 주 평균 그래프">${svg}</svg>` : ''}
    <p class="bt-sum small">${bits.join(' · ')}</p>
    <div class="bt-rows"><div class="bt-row bt-head"><span class="bt-k"></span><span class="bt-dots">${week.map(d => `<i class="bt-wd${d.date === t ? ' today' : ''}">${WD[wdOf(d.date)]}</i>`).join('')}</span><b class="bt-n"></b></div>
    ${row(`💧 물 ${tr.waterGoal}잔`, d => d.water >= tr.waterGoal, n => `${n}일`)}${row('👟 걸음', d => d.steps > 0, n => `${n}일`)}${row('🏃 움직임', d => d.ex, n => `${n}/${tr.exGoal}일`)}</div>`;
}

// 목표 탭으로 남긴 목표(quick의 "목표 …" 줄)도 PC 병합 전에 바로 보이게 덧붙인다
function goalsFor(date) {
  const day = state.snap && state.snap.days && state.snap.days[date];
  const goals = (day ? day.goals : []).map(g => ({ ...g }));
  const cut = text => {   // 그 줄과 하위 줄을 뺀다
    const i = goals.findIndex(g => g.text === text); if (i < 0) return;
    let j = i + 1; while (j < goals.length && (goals[j].depth || 0) > (goals[i].depth || 0)) j++;
    goals.splice(i, j - i);
  };
  const add = text => { if (!goals.some(g => g.text === text)) goals.push({ text, done: false }); };
  // 남긴 순서대로 덧씌운다(앱 v58, PC 병합과 같은 순서) — 종류별로 모아 하면 "내일로" 보낸 일을 지우거나 고쳐도 되살아나고, 지웠다 다시 넣은 일은 안 보인다
  for (const e of pendingEvents(['quick', 'goal-edit', 'goal-set', 'goal-del', 'goal-move'])) {
    const p = e.payload;
    if (e.type === 'goal-move' && p.to === date && e.date !== date) { add(p.text); continue; }   // 내일로(앱 v36): 받는 날
    if (e.date !== date) continue;
    if (e.type === 'quick') { for (const l of quickLines(p.text)) if (l.kind === '목표') add(l.text); }
    else if (e.type === 'goal-edit') { const g = goals.find(x => x.text === p.text); if (g && !goals.some(x => x.text === p.to)) g.text = p.to; }
    else if (e.type === 'goal-set') { const g = goals.find(x => x.text === p.text); if (g) g.done = !!p.done; }
    else cut(p.text);   // goal-del · goal-move(보낸 날)
  }
  return goals;
}
const todays = type => state.events.filter(e => e.type === type && e.date === today()).sort((a, b) => b.ts - a.ts);

function render() {
  idb.events().then(ev => { state.events = ev; draw(); });
}
function draw() {
  const v = view();
  const d = logicalNow();
  $('#date').textContent = `${d.getMonth() + 1}월 ${d.getDate()}일 ${WD[d.getDay()]}요일`;
  $('#title').textContent = VIEWS[v];
  $('#btn-back').hidden = v === '';
  $('#connect').hidden = state.connected;
  $('#keycard').hidden = !state.connected || (state.hasKey && !state.rekey);
  for (const k of Object.keys(VIEWS)) $('#v-' + (k || 'home')).hidden = k !== v;
  ({ '': drawHome, routine: drawRoutine, week: drawWeek, rest: drawRest, start: drawStart, paper: drawReading, log: drawLog, run: drawRun, prun: drawPrun, coach: drawCoach, night: drawNight, fit: drawFit, five: drawFive, board: drawBoard })[v]();

  const s = state.snap;
  const err = state.snapErr && state.snapErr !== '없음' ? ` · 요약 받기 실패: ${state.snapErr}` : '';
  $('#pc-sync').textContent = (s ? `PC 동기화: ${ago(s.generated_at)}` : (state.connected ? 'PC가 아직 요약을 쓰지 않았어요' : '')) + err +
    (state.connected ? ' · 눌러서 다시 받기' : '');
  renderSync();
}

// ----- 처음 -----
// 🎯 오늘 할 일 (앱 v36, 2026-11-20) — 하루 노트 🎯 목표를 처음 화면 맨 위에. ▶ 시작하기 메뉴 자리를 대신한다
// (10/19~11/19 기록: 시작하기는 11/9부터 0건, 목표는 🧺 안에 있어 안 보였다). 입력 칸은 index.html에 두어 다시 그려도 쓰던 글이 남는다
function drawToday() {
  const box = $('#today-card'), date = today();
  box.hidden = dayLocked(date); if (box.hidden) return;
  const goals = goalsFor(date).map((g, i) => ({ ...g, i })), groups = [];
  for (const g of goals) { if (!g.depth || !groups.length) groups.push({ top: g, kids: [] }); else groups[groups.length - 1].kids.push(g); }
  const pdone = planDone(date), plans = plansFor(date).map((b, i) => ({ ...b, i, done: pdone.has(planKey(b)) }));   // 시각이 있는 오늘 일정 (앱 v56)
  const left = groups.filter(x => !x.top.done).length + plans.filter(b => !b.done).length, focus = focusGoal();
  groups.sort((a, b) => (b.top.text === focus) - (a.top.text === focus));   // 코치와 고른 "이것 하나만"은 맨 위로 (앱 v40)
  $('#today-count').textContent = groups.length + plans.length ? (left ? `${left}개 남음` : '다 했어요') : '';
  $('#node-today').innerHTML = node(groups.length + plans.length > 0 && !left);
  const li = (g, move) => `<li class="${g.done ? 'done' : ''} ${g.depth ? 'sub' : ''} ${focus === g.text && !g.done ? 'focus' : ''}"><input type="checkbox" data-ti="${g.i}" ${g.done ? 'checked' : ''} aria-label="${esc(g.text)}"><span>${esc(g.text)}</span>${
    g.done ? `<em class="did${state.todayPop === g.text ? ' pop' : ''}">완료</em>` : ''}${move ? `<button class="link small t-move" data-tmove="${g.i}">내일로</button>` : ''}</li>`;
  const planLi = b => `<li class="plan ${b.done ? 'done' : ''}"><input type="checkbox" data-tp="${b.i}" ${b.done ? 'checked' : ''} aria-label="${esc(b.text)}"><span><time>${esc(b.start)}${b.end ? `~${esc(b.end)}` : ''}</time>${esc(b.text)}</span>${b.done ? '<em class="did">완료</em>' : ''}</li>`;
  const goalLi = x => li(x.top, !x.top.done) + x.kids.map(k => li(k, false)).join('');
  // 끝낸 일은 아래로 — 남은 일이 먼저 보이게. 일정은 시각 순으로 할 일 앞에
  $('#today-list').innerHTML = [...plans.filter(b => !b.done).map(planLi), ...groups.filter(x => !x.top.done).map(goalLi), ...plans.filter(b => b.done).map(planLi), ...groups.filter(x => x.top.done).map(goalLi)].join('') || '<li class="muted small">오늘 할 일을 한 줄씩 적어 두면 여기서 체크해요.</li>';
  state.todayPop = null;
}
// 💧 물 한 줄 — 누르면 한 잔. 몸무게는 처음 화면에 두지 않는다(호호 2026-11-20) → 🧺 몸 탭의 그래프
const waterGoal = () => (state.snap && state.snap.trend && state.snap.trend.waterGoal) || C.WATER_GOAL || 7;
function drawWater() {
  const el = $('#water-line'), date = today();
  el.hidden = dayLocked(date); if (el.hidden) return;
  const n = +bodyNow(date).water || 0, goal = waterGoal();
  el.innerHTML = `<b>물</b><small>${n}/${goal}잔</small><div class="cups" aria-hidden="true">${
    Array.from({ length: Math.max(goal, n) }, (_, i) => `<i class="${i < n ? 'on' : ''}"></i>`).join('')}</div><button class="btn" data-act="water-plus" aria-label="물 한 잔 더">+ 한 잔</button>`;
}
function drawHome() {
  drawNightHome(); drawToday(); drawWater(); drawFiveHome();
  drawPromises();
  // 돌아보기: "지금 시작"을 누른 지 30분이 지났는데 아직 돌아보지 않은 할 일 하나
  const rv = openTasks().find(t => t.status === '진행' && t.decidedTs && t.decidedTs < Date.now() - 30 * 60000 &&
    t.reviewedTs < t.decidedTs && !ls.get('dismiss.' + t.id + '.' + t.decidedTs));
  const rc = $('#review-card');
  rc.hidden = !rv;
  if (rv) reviewUI(rc, rv, `‘${rv.title}’ 어떻게 됐어요?`, () => render());

  const nx = dueTasks().filter(t => t !== rv)[0];
  const nc = $('#next-card');
  nc.hidden = !nx;
  if (nx) {
    const step = nx.steps.find(s => !s.done);
    // 폰 폭(약 340px)에 버튼 셋은 글자가 꺾인다 → "다시 정하기"는 위 줄 오른쪽 링크, 아래는 두 버튼
    nc.innerHTML = `<div class="next-head"><span class="muted small">이어서 할 첫 행동 · ${esc(nx.status)}${nx.when ? ' ' + esc(nx.when) : ''}</span>
        <button class="link small" data-act="redo" data-tid="${nx.id}">다시 정하기</button></div>
      <div class="next-title">${esc(nx.title)}</div>
      ${step ? `<div class="next-step">${step.pc ? 'PC · ' : ''}${esc(step.text)}${step.min ? ` <span class="muted">(${step.min}분)</span>` : ''}</div>` : ''}
      <div class="row two"><button class="btn" data-act="task-done" data-tid="${nx.id}">✓ 했어요</button><button class="btn primary" data-act="run" data-tid="${nx.id}">▶ 5분 시작</button></div>`;
  }
  const up = upcomingTasks();
  $('#plan-line').innerHTML = up.length ? `<a href="#start">예약 ${up.length}개 · 다음 ${esc(up[0].when)} ${esc(up[0].title)}</a>` : '';
  $('#menu-paper-sub').textContent = readingSub();
  // 루틴 정거장의 즐거움 칸 (앱 v44) — + 한 줄을 누르면 입력 칸이 펼쳐진다
  const joys = todays('joy');
  $('#rec-wrap').hidden = dayLocked(today());
  $('#joy-tile').innerHTML = `<b>즐거움</b><small>${joys.length ? `${joys.length}개` : ''}</small><div class="hearts" role="img" aria-label="오늘 남긴 즐거움 ${joys.length}개">${joys.length ? '<i>♥</i>'.repeat(joys.length) : '<i class="off">♡</i>'}</div><button class="btn" data-act="joy-open">+ 한 줄</button>`;
  $('#joy-row').hidden = !state.joyOpen;
}

// 돌아보기 카드 (처음 화면·실행 화면 공용) — 1~2번 터치. "나중에"는 한 번으로 닫히고 다시 묻지 않는다
// extra: 회고에 같이 실을 값 (실행 화면은 미룬 횟수 delays)
function reviewUI(box, t, question, done, extra = {}) {
  const st = box._rv && box._rv.tid === t.id ? box._rv : (box._rv = { tid: t.id, result: '', obstacle: '' });
  box.innerHTML = `<h2>${esc(question)}</h2>
    <div class="chips">${['완료', '일부', '못함', '의도적으로 안 함'].map(r => `<button class="chip-btn ${st.result === r ? 'on' : ''}" data-r="${r}">${r}</button>`).join('')}</div>
    ${st.result === '못함' ? `<p class="muted small mt">무엇 때문이었을까요? (골라도, 안 골라도 돼요)</p>
      <div class="chips">${REVIEW_OBSTACLES.map(o => `<button class="chip-btn ${st.obstacle === o ? 'on' : ''}" data-o="${o}">${o}</button>`).join('')}</div>
      <input class="field" data-note placeholder="다음엔 이렇게 (선택)" maxlength="120">` : ''}
    <div class="row"><button class="btn" data-later>나중에</button><button class="btn primary" data-save ${st.result ? '' : 'disabled'}>남기기</button></div>`;
  box.onclick = async e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.r) { st.result = b.dataset.r; reviewUI(box, t, question, done, extra); return; }
    if (b.dataset.o) { st.obstacle = st.obstacle === b.dataset.o ? '' : b.dataset.o; const note = box.querySelector('[data-note]'); st.note = note ? note.value : ''; reviewUI(box, t, question, done, extra); if (st.note) box.querySelector('[data-note]').value = st.note; return; }
    if (b.hasAttribute('data-later')) { ls.set('dismiss.' + t.id + '.' + t.decidedTs, 1); box._rv = null; done(); return; }
    if (b.hasAttribute('data-save')) {
      const note = box.querySelector('[data-note]');
      await record('task-review', { tid: t.id, result: st.result, obstacle: st.obstacle, note: note ? note.value.trim() : '', ...extra });
      box._rv = null;
      toast(st.result === '완료' ? '잘했어요 ✓' : '남겼어요. 다음 방식에 반영할게요');
      done();
    }
  };
}

// ----- 🌿 쉬기 -----
const REST_TABLE = {
  low: { 5: ['눈 감고 쉬기', '물 한 잔 마시기'], 10: ['아무것도 안 하기', '짧은 산책'], 30: ['낮잠', '좋아하는 영상 보기'] },
  mid: { 5: ['창밖 보기', '스트레칭'], 10: ['음악 듣기', '산책'], 30: ['책 읽기', '걷기·가벼운 러닝'] },
  refresh: { 5: ['책 펼치기', '좋아하는 노래 한 곡'], 10: ['관심 개념 하나 찾아보기', '산책'], 30: ['흥미로운 논문 읽기', '가벼운 외출'] },
};
// 사전에서 쉼 고르기: 에너지가 맞고 시간 안에 드는 것 → 회복 응답·기록 횟수 순. 길면 "작게"로 줄여서
const restScore = (a, time) => (a.recover ? a.recover['그렇다'] * 3 + a.recover['조금'] - a.recover['아니다'] : 0) + Math.log1p(a.count || 0) + ((a.min || 0) * 2 >= time ? 1 : 0);
function restCands(energy, time) {
  const acts = activities().filter(a => a.type === '쉼' && a.id !== 'phone' && (a.energy || []).includes(energy));
  const by = (x, y) => restScore(y, time) - restScore(x, time);
  const fit = acts.filter(a => (a.min || 0) <= time).sort(by).map(a => ({ a, steps: a.steps, short: false }));
  const short = acts.filter(a => (a.min || 0) > time && a.small && (a.small.min || 0) <= time).sort(by).map(a => ({ a, steps: [a.small], short: true }));
  // 시간 안에 드는 것 2 + 긴 쉼을 작게 줄인 것 2 (산책처럼 좋아하는 쉼이 짧은 시간에도 보이게), 모자라면 서로 채운다
  const nShort = Math.min(short.length, Math.max(2, 4 - fit.length));
  return [...fit.slice(0, 4 - nShort), ...short.slice(0, nShort)];
}
const actByText = text => { const t = tplOf(guessKind(text)); return t.act ? activities().find(a => 'a-' + a.id === t.id) : null; };
function restPickBtn(c) {
  const rc = c.a.recover && c.a.recover['그렇다'] ? ` · 회복됐던 쉼 ${c.a.recover['그렇다']}번` : '';
  return `<button class="pick-btn" data-rest-act="${esc(c.a.id)}" data-short="${c.short ? 1 : ''}"><b>${esc(c.a.name)}${c.short ? ' · 작게' : ''}</b>
    <span class="pick-sub">${esc(c.steps[0].text)}부터${c.short ? '' : c.a.min ? ` · ${c.a.min}분` : ''}${rc}</span></button>`;
}
// ✨ 기쁨 목록 (앱 v34, wiki/coach/joys.md → 요약 joys) — 에너지·시간을 고르기 전에도 보인다. 누르면 그 줄이 쉼 이름으로 시작
const JOY_SHOW = 4;
function drawRestJoys() {
  const box = $('#rest-joys'), r = state.rest;
  const all = (state.snap && state.snap.joys) || [];
  if (all.length && (!r.joys || r.joys.some(i => !all[i]))) {
    const idx = all.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    r.joys = idx.slice(0, JOY_SHOW);
  }
  const old = $('#calm-memo'), draft = old ? old.value : '';   // 칩을 눌러 다시 그려도 쓰던 글은 남긴다
  // ✍️ 한 줄 일기 (앱 v35) — 기쁨을 고를 기운도 없는 날의 가장 낮은 문턱. 🌿 조용한 날 알림(#calm)으로 오면 펼쳐져 있다
  const diary = r.diary ? `<h2>한 줄 일기</h2><p class="muted small">한 줄이면 오늘은 기록한 날이에요</p><textarea id="calm-memo" rows="2" placeholder="지금 마음 한 줄"></textarea>
    <button class="btn primary mt" data-act="calm-save">남기기</button><hr class="joy-sep">` : '';
  const list = all.length ? `<h2>기쁨 목록</h2><p class="muted small">하나 골라서 지금 하기</p><div class="pick">
    ${r.joys.map(i => `<button class="pick-btn" data-label="${esc(all[i].text)}"><b>${esc(all[i].text)}</b>${all[i].group ? `<span class="pick-sub">${esc(all[i].group)}</span>` : ''}</button>`).join('')}
    </div>${all.length > JOY_SHOW ? '<div class="mt"><button class="link" data-act="joy-shuffle">다른 기쁨 보기</button></div>' : ''}` : '';
  const ask = r.diary ? '' : '<div class="mt"><button class="link" data-act="calm-open">고르기 어려우면 일기라도 한 줄 써 봐요</button></div>';
  box.innerHTML = `${diary}${list}${ask}<hr class="joy-sep">`;
  if (draft && $('#calm-memo')) $('#calm-memo').value = draft;
}
function drawRest() {
  const r = state.rest;
  const now = ls.get('resting');
  $('#rest-pick').hidden = !!now;
  $('#rest-now').hidden = !now;
  if (now && now.back) { $('#rest-now').innerHTML = backToWork(); return; }
  if (now) {
    const counting = now.endAt && !now.ending;
    $('#rest-now').innerHTML = `<div class="muted small">${esc(now.hm)}부터</div><div class="resting-label">🌿 ${esc(now.label)}${now.min ? ` <span class="muted">${now.min}분</span>` : ''}</div>
      ${counting ? `<div class="timer" id="rest-timer">${fmt(Math.max(0, now.endAt - Date.now()))}</div><p class="muted small">타이머 동안 화면을 켜 둘게요</p>`
        : now.ending ? '' : '<p class="muted">쉬는 동안엔 다른 건 신경 쓰지 않아도 돼요.</p>'}
      ${now.steps && now.steps.length ? `<ol class="rsteps">${now.steps.map((s, i) => `<li><button class="rstep ${s.done ? 'done' : ''}" data-rstep="${i}"><span class="ck">${s.done ? '✓' : ''}</span>${esc(s.text)}${s.min ? ` <small>${s.min}분</small>` : ''}</button></li>`).join('')}</ol>` : ''}
      ${now.ending ? `${now.timeUp ? `<div class="time-up">⏰ ${now.min}분 다 쉬었어요</div>` : ''}<h2 class="mt">회복됐나요?</h2>
        <div class="chips">${['그렇다', '조금', '아니다'].map(f => `<button class="chip-btn" data-felt="${f}">${f}</button>`).join('')}</div>
        ${now.timeUp ? '<button class="link mt" data-act="rest-more">5분 더 쉬기</button>' : ''}`
        : `<div class="row"><button class="btn" data-act="rest-close">그냥 닫기</button><button class="btn primary" data-act="rest-end">끝났어요</button></div>`}`;
    return;
  }
  drawRestJoys();
  document.querySelectorAll('#rest-energy .chip-btn').forEach(b => b.classList.toggle('on', b.dataset.v === r.energy));
  document.querySelectorAll('#rest-time .chip-btn').forEach(b => b.classList.toggle('on', b.dataset.v === String(r.time)));
  const box = $('#rest-suggest');
  if (!r.energy || !r.time) { box.innerHTML = ''; return; }
  const day = state.snap && state.snap.days && state.snap.days[today()];
  const reserved = day && day.rest;
  const cands = restCands(r.energy, r.time);
  const items = cands.length ? cands.map(restPickBtn) : REST_TABLE[r.energy][r.time].map(x => `<button class="pick-btn" data-label="${esc(x)}">${esc(x)}</button>`);
  box.innerHTML = `<h2 class="mt">이건 어때요?</h2><p class="muted small">첫 동작 하나만 하면 시작이에요.</p><div class="pick">
    ${reserved ? `<button class="pick-btn reserved" data-label="${esc(reserved)}">예약해 둔 쉼: ${esc(reserved)}</button>` : ''}
    ${items.join('')}
    </div><button class="link mt" ${activities().some(a => a.id === 'phone') ? 'data-rest-act="phone"' : 'data-label="휴대폰으로 쉬기"'}>📱 휴대폰으로 쉴래요</button>`;
}

// 쉼 → 일 전환: 쉼은 끝내기가 어렵다. "회복됐나요?"에 답하면 이어서 할 일의 첫 동작을 5초 카운트다운으로 바로 잇는다
const BACK_MS = 30 * 60000;   // 이 시간이 지나면 전환 카드를 접고 다시 쉼 고르기 화면으로
function backToWork() {
  const nx = dueTasks()[0];
  const step = nx && nx.steps.find(s => !s.done);
  return `<h2>잘 쉬었어요 🌿</h2>
    <p class="muted">쉼에서 일로 넘어가는 게 제일 어려워요. 첫 동작 하나만 해 볼까요?</p>
    ${nx ? `<div class="next-title">${esc(nx.title)}</div>
      ${step ? `<div class="next-step">${step.pc ? '💻 ' : ''}${esc(step.text)}${step.min ? ` <span class="muted">(${step.min}분)</span>` : ''}</div>` : ''}
      <div class="row"><button class="btn" data-act="back-home">나중에</button><button class="btn primary" data-act="run" data-tid="${nx.id}">▶ 5초 뒤 시작</button></div>`
    : `<div class="row"><button class="btn" data-act="back-home">처음으로</button><a class="btn primary" href="#start" data-act="back-start">▶ 시작하기</a></div>`}`;
}

// ----- ▶ 시작하기 -----
function drawStart() {
  const f = state.flow;
  const box = $('#flow');
  if (!f) {
    box.innerHTML = `<h2>무엇을 시작할까요?</h2>
      <div class="inline"><input class="field" id="flow-title" placeholder="예) 교수님께 메일, 논문 읽기" maxlength="120"><button class="btn primary" data-act="flow-new">나누기</button></div>
      <p class="muted small">크게 적어도 괜찮아요. 1~5분짜리 첫 행동으로 나눠 드릴게요.</p>
      ${quickActs().length ? `<h2 class="mt">자주 하던 일</h2><div class="chips small-chips">${quickActs().map(a => `<button class="chip-btn" data-quick-act="${esc(a.id)}">${esc(a.name)}</button>`).join('')}</div>` : ''}`;
  } else {
    const tpl = tplOf(f.kind);
    box.innerHTML = `<div class="muted small">${f.isNew ? '새 할 일' : '이어서'}</div><h2>${esc(f.title)}</h2>
      <div class="chips small-chips">${[...(tpl.act ? [tpl] : []), ...baseTemplates()].map(t => `<button class="chip-btn ${t.id === f.kind ? 'on' : ''}" data-kind="${t.id}">${esc(t.name)}</button>`).join('')}</div>
      <p class="muted small mt">걸리는 게 있다면 (선택)</p>
      <div class="chips small-chips">${OBSTACLES.map(o => `<button class="chip-btn ${o === f.obstacle ? 'on' : ''}" data-obstacle="${o}">${o}</button>`).join('')}</div>
      <div class="chips small-chips mt"><button class="chip-btn ${f.device === 'phone' ? 'on' : ''}" data-device="phone">폰만</button><button class="chip-btn ${f.device === 'pc' ? 'on' : ''}" data-device="pc">PC 있음</button></div>
      <h2 class="mt">첫 행동</h2>
      <ol class="steps">${f.steps.map((s, i) => `<li class="${s.done ? 'done' : ''}">
        <textarea class="field step-text" data-step="${i}" rows="1" aria-label="단계 ${i + 1}">${esc(s.text)}</textarea>
        <span class="step-meta">${s.pc ? '💻 PC' : ''}<input class="field step-min" data-min="${i}" value="${s.min || ''}" inputmode="numeric" aria-label="분">분
        <button class="x" data-del="${i}" aria-label="지우기">×</button></span></li>`).join('')}</ol>
      <button class="link" data-act="step-add">+ 단계 추가</button>
      ${f.choosing ? decideExtra(f) : `<h2 class="mt">언제 할까요?</h2>
      <div class="decide">
        <button class="btn primary" data-decide="now">▶ 지금 5분 시작</button>
        <button class="btn" data-decide="later">오늘 나중에</button>
        <button class="btn" data-decide="date">날짜 정하기</button>
        <button class="btn done" data-decide="done">✓ 이미 했어요</button>
        <button class="btn" data-decide="drop">하지 않기</button>
      </div>`}
      <div class="row"><span class="muted small">${esc(tpl.name)} ${tpl.act ? '첫 동작 사전' : '템플릿'} v${tpl.version}${f.edited ? ' · 고침' : ''}</span><button class="link" data-act="flow-cancel">취소 (나중에 정하기)</button></div>`;
  }
  const list = openTasks().filter(t => !state.flow || t.id !== state.flow.tid);
  $('#tasks-card').hidden = !list.length;
  $('#tasks').innerHTML = list.map(t => `<li class="task-li"><button class="task" data-open-task="${t.id}"><b>${esc(t.title)}</b>
    <span class="badge">${esc(t.status)}${t.when ? ' · ' + esc(t.when) : ''}</span></button>
    <button class="chip-btn done-chip" data-act="task-done" data-tid="${t.id}" aria-label="${esc(t.title)} 완료">✓ 완료</button></li>`).join('');
  document.querySelectorAll('.step-text').forEach(fitText);
}
// 단계 칸 높이를 문장 길이에 맞춘다 (field-sizing을 모르는 브라우저용)
function fitText(el) { el.style.height = 'auto'; el.style.height = el.scrollHeight + 2 + 'px'; }
// 시작하기 빈 화면의 "자주 하던 일" — 사전의 일·생활 중 최근 기록이 많은 것
const quickActs = () => activities().filter(a => a.type !== '쉼').sort((x, y) => (y.count || 0) - (x.count || 0)).slice(0, 6);
function decideExtra(f) {
  if (f.choosing === 'later') {
    const slots = freeSlots();
    return `<h2 class="mt">몇 시쯤?</h2><div class="chips">${slots.map(s => `<button class="chip-btn" data-when="${s}">${s}</button>`).join('')}</div>
      <div class="inline mt"><input class="field" type="time" id="when-time"><button class="btn primary" data-act="when-ok" data-kind-when="later">정하기</button></div>
      <button class="link mt" data-when="">시간은 안 정할래요</button> · <button class="link" data-act="choose-back">돌아가기</button>`;
  }
  const label = f.choosing === 'date' ? '언제 다시 볼까요?' : '다시 볼 날 (선택)';
  // 내일·모레는 3시 컷오프 기준 — 새벽 1시에 "내일"을 누르면 자고 일어난 날
  const dayChip = n => { const v = addDaysStr(today(), n), d = new Date(v + 'T12:00:00');
    return `<button class="chip-btn" data-pick-date="${v}">${n === 1 ? '내일' : '모레'} ${d.getMonth() + 1}/${d.getDate()} ${WD[d.getDay()]}</button>`; };
  return `<h2 class="mt">${label}</h2><div class="chips">${dayChip(1)}${dayChip(2)}</div>
    <div class="when-grid mt"><input class="field" type="date" id="when-date" value="${addDaysStr(today(), 1)}" aria-label="날짜">
      <input class="field" type="time" id="when-date-time" aria-label="시각 (선택)"></div>
    <p class="muted small">시각은 비워도 돼요. 정하면 그 시각부터, 비우면 그날 하루 동안 처음 화면에 떠요.</p>
    <div class="row"><span></span><button class="btn primary" data-act="when-ok">정하기</button></div>
    ${f.choosing === 'hold' ? '<button class="link mt" data-when="">날짜 없이 보류</button> · ' : ''}<button class="link" data-act="choose-back">돌아가기</button>`;
}
async function decide(decision, when = '') {
  const f = state.flow;
  if (!f.steps.length) { toast('첫 행동을 하나 이상 남겨 주세요'); return; }
  const tpl = tplOf(f.kind);
  if (f.isNew) await record('task-add', { tid: f.tid, title: f.title, kind: f.kind });
  await record('task-steps', { tid: f.tid, steps: f.steps, template: tpl.id, version: tpl.version, kind: f.kind, edited: !!f.edited });
  state.flow = null;
  if (decision === 'done') { await markDone(f.tid); location.hash = ''; return; }   // 이미 해 버린 일 — 결정 대신 완료 회고
  await record('task-decide', { tid: f.tid, decision, when });
  if (decision === 'now') { startCount(f.tid); location.hash = '#run'; return; }
  toast({ later: '오늘 나중에 다시 보여 드릴게요', date: `${when}에 다시 보여 드릴게요`, hold: '보류함에 넣어 뒀어요', drop: '하지 않기로 정했어요. 그것도 결정이에요' }[decision]);
  location.hash = '';
}
// ✓ 완료 — 이어서 할 일을 이미 해 버렸을 때 (처음 화면·할 일 목록·결정 화면·머릿속 비우기 공용). PC coach-tasks가 단계까지 모두 끝으로 바꾼다
async function markDone(tid) {
  const run = getRun();
  if (run && run.tid === tid) saveRun(null);
  await record('task-review', { tid, result: '완료', obstacle: '', note: '' });
  toast('완료로 남겼어요 ✓');
}
// 📚 오늘의 논문 — 처음 화면 메뉴에서 여는 화면 (v12, 예전엔 ▶ 시작하기 위쪽 카드)
// 📄 논문 먼저 (앱 v36) — 공부 약속을 적을 때 [📄 논문 먼저 읽었어요]를 누르면 한 일 앞에 이 꼬리표가 붙는다(PC 표·메모에도 그대로).
// 이번 주 읽은 날 = 꼬리표가 붙은 공부 약속의 날 + 오늘의 논문 [읽었어요]를 누른 날. 처음 화면에는 숫자를 늘리지 않고 논문 화면 안에서만 센다
const PAPER_TAG = '📄 논문 먼저';
const isStudyKind = kind => aliasKind(kind) === 'study';
const withPaperTag = (note, on) => (on ? PAPER_TAG + (note ? ` · ${note}` : '') : note);
function paperDays() {
  const t = today(), mon = mondayOf(t), set = new Set();
  for (const r of promiseResults()) if (r.date >= mon && r.date <= t && String(r.note || '').includes(PAPER_TAG)) set.add(r.date);
  for (const e of state.events) if (e.type === 'reading-done' && e.date >= mon && e.date <= t) set.add(e.date);
  if (state.snap && state.snap.reading && state.snap.reading.readToday) set.add(t);
  return set;
}
function paperWeek() {
  const t = today(), mon = mondayOf(t), days = paperDays();
  const cells = Array.from({ length: 7 }, (_, i) => { const d = addDaysStr(mon, i); return `<i class="bt-dot ${days.has(d) ? 'on' : d > t ? 'fut' : ''}" title="${d}"></i>`; }).join('');
  return `<div class="bt-row paper-week" role="img" aria-label="이번 주 논문 읽은 날 ${days.size}일"><span class="bt-k">📄 이번 주 논문 읽은 날</span><span class="bt-dots">${cells}</span><b class="bt-n">${days.size}일</b></div>`;
}
function readingSub() {
  const r = state.snap && state.snap.reading, n = paperDays().size, wk = n ? ` · 이번 주 ${n}일` : '';
  if (!(r && r.papers && r.papers.length)) return '오늘 읽을 논문' + wk;
  if (r.readToday || todays('reading-done').length) return '오늘 읽음 ✓' + wk;
  const p = r.papers[0];
  return `오늘 p.${p.from}~${p.to}${wk || (r.progress ? ` · ${r.progress.done}/${r.progress.total}편` : '')}`;
}
function drawReading() {
  $('#paper-week').innerHTML = paperWeek();
  const r = state.snap && state.snap.reading;
  if (!(r && r.papers && r.papers.length)) { $('#reading').innerHTML = '<p class="muted">오늘 읽을 논문이 아직 없어요. PC papers-wiki에서 이달의 계보를 정하면 여기에 떠요.</p>'; return; }
  const readEv = todays('reading-done').length > 0;
  $('#reading').innerHTML = r.papers.map((p, i) => `<div class="paper">
    <div class="title">${esc(p.title)}</div>
    <div class="meta">${esc(p.authors || '')} ${esc(p.year || '')} · 오늘 p.${p.from}~${p.to}</div>
    ${p.question ? `<div class="q">❓ ${esc(p.question)}</div>` : ''}
    <div class="row">
      ${p.pdfUrl ? `<a class="btn soft" href="${esc(p.pdfUrl)}" target="_blank" rel="noopener" data-open="${i}">PDF 열기</a>` : ''}
      ${i === 0 ? `<button class="btn" id="btn-read" ${r.readToday || readEv ? 'disabled' : ''}>${r.readToday || readEv ? '오늘 읽음 ✓' : '읽었어요'}</button>` : ''}
    </div></div>`).join('') + `<p class="muted small" style="margin:8px 0 0">${esc(r.lineageTitle || '')}${r.progress ? ` · ${r.progress.done}/${r.progress.total}편` : ''}</p>`;
}

// ----- 실행 (지금 5분) -----
// run = { tid, phase: 'count'(5초 시작 카운트다운) | 'run'(5분), countAt, endAt, delays(이 단계에서 미룬 횟수), delaysTotal, rang, startedAt, praise, reviewing }
const getRun = () => state.run || ls.get('run');
const saveRun = r => { state.run = r; ls.set('run', r); };
const runMs = () => (state.demoSec || 5 * 60) * 1000;   // 데모 &sec=N 이면 N초
const phaseOf = r => r.phase || 'run';                  // v9에서 남은 실행 상태는 바로 5분 단계
function startCount(tid, prev = {}) {
  unlockAudio();
  saveRun({ tid, phase: 'count', countAt: Date.now() + LAUNCH.count * 1000, delays: 0, delaysTotal: prev.delaysTotal || 0 });
}
function startRun(r) {
  const now = Date.now();
  saveRun({ ...r, phase: 'run', endAt: now + runMs(), rang: false, startedAt: now, praise: pick(r.delays ? PRAISE.late : PRAISE.quick) });
  rewardFx();
}
function drawRun() {
  const run = getRun();
  const t = run && tasksNow().find(x => x.id === run.tid);
  const box = $('#run');
  if (!t) { box.innerHTML = '<p class="muted">진행 중인 일이 없어요.</p><a class="btn" href="#">처음으로</a>'; return; }
  saveRun(run);
  const i = t.steps.findIndex(s => !s.done);
  if (run.reviewing || i < 0) {
    reviewUI(box, t, i < 0 ? `‘${t.title}’ 단계를 다 했어요! 어땠어요?` : `‘${t.title}’ 여기까지 어땠어요?`,
      () => { saveRun(null); location.hash = ''; }, { delays: run.delaysTotal || 0 });
    return;
  }
  const s = t.steps[i];
  const head = `<div class="muted small">${esc(t.title)} · ${i + 1}/${t.steps.length}단계</div>
    <div class="run-step">${s.pc ? '💻 ' : ''}${esc(s.text)}</div>`;
  if (phaseOf(run) === 'count') {
    box.innerHTML = `${head}
      <div class="count" id="count">${Math.max(1, Math.ceil((run.countAt - Date.now()) / 1000))}</div>
      <p class="muted small center">0이 되면 시작이에요</p>
      <div class="row"><button class="btn" data-act="count-delay">⏳ ${LAUNCH.delaySec}초 미루기</button><button class="btn primary" data-act="count-go">지금 바로</button></div>
      ${run.delays >= LAUNCH.nudgeAfter - 1 ? `<button class="link mt" data-act="redo" data-tid="${t.id}">첫 동작을 더 작게 바꿔 볼까요?</button>` : ''}`;
    return;
  }
  const left = run.endAt - Date.now();
  const since = Date.now() - (run.startedAt || 0);
  box.innerHTML = `${head}
    ${run.praise && since < 2500 ? `<div class="praise" style="animation-delay:-${since}ms">${esc(run.praise)}</div>` : ''}
    <div class="timer${left > 0 ? "" : " over"}" id="timer">${left > 0 ? fmt(left) : `${Math.round(runMs() / 60000) || 5}분 지났어요. <button class="link" data-act="run-more">5분 더</button>`}</div>
    ${left > 0 ? '<p class="muted small">타이머 동안 화면을 켜 둘게요</p>' : ''}
    <div class="row"><button class="btn" data-act="run-stop">여기까지</button><button class="btn primary" data-act="step-done" data-i="${i}">✓ 이 단계 끝</button></div>`;
}

// ----- 💚 약속 실행 — PRD tasks/prd-selfcare-promise-push.md US-006 -----
// 알림(#promise/<id>)이나 약속 카드 ▶에서 연다 → 5초 카운트다운(v10 LAUNCH) → "하는 중" 화면. 시작만 센다:
// 남은 시간·진행 막대·끝 알람이 없다(호호 2026-10-25). 시작 = promise-start, 끝 = promise-end 이벤트 →
// syncPromisePush가 이걸 보고 남은 재촉 알림을 지우고, 조용한 알림 한 건(마감 또는 시작 90분 뒤 중 늦은 쪽)만 다시 건다.
// 하는 중 = 단계 체크가 중심, 종료는 작은 링크 → 마지막 단계를 체크하면 큰 버튼. 지난 시간은 눌렀을 때만 5초(PRD tasks/prd-promise-flow-daybar.md US-201·202).
// prun = { id, phase: 'count' | 'doing' | 'step' | 'result', countAt, delays, useSmall, startedAt, praise, stepsDone, endedAt, late, rPick, rCustom, rSize }
const getPrun = () => state.prun || ls.get('prun');
const savePrun = r => { state.prun = r; ls.set('prun', r); };
const hmOf = ms => { const d = new Date(ms); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
function findPromise(id) {
  return dayPromises(String(id).slice(0, 10)).find(x => x.id === id) || null;
}
const lastEv = (events, type, id) => events.filter(e => e.type === type && e.payload.id === id).sort((a, b) => b.ts - a.ts)[0];
// [다시] 이전의 시작·결과·종료는 없던 일로 친다
const promiseEvIn = (events, type, id) => { const e = lastEv(events, type, id), u = lastEv(events, 'promise-undo', id); return e && u && u.ts >= e.ts ? undefined : e; };
const promiseEv = (type, id) => promiseEvIn(state.events, type, id);
async function openPromise(id) {
  const evs = await idb.events();   // 알림으로 막 열렸으면 아직 기록을 안 읽었다 → 합친다
  state.events = [...state.events.filter(e => !evs.some(x => x.id === e.id)), ...evs];
  const p = findPromise(id);
  if (!p) { toast('이 약속을 찾지 못했어요'); location.hash = ''; return; }
  if (promiseEv('promise-end', id)) { toast('이미 끝낸 약속이에요 👏'); location.hash = ''; return; }
  const cur = getPrun(), st = promiseEv('promise-start', id);
  // 알림이 울렸다는 건 하겠다는 뜻이라 바로 시작한다. 연구 블록만 카운트다운을 둔다 (호호 2026-11-01)
  const direct = p.kind !== 'research' && !st && !(cur && cur.id === id);
  if (direct && p.date !== today()) { toast('지난 약속이에요. 기록 화면에서 남겨 주세요'); location.hash = ''; return; }
  if (!(cur && cur.id === id)) savePrun(st ? { id, phase: 'doing', startedAt: st.payload.at, delays: 0 } : { id, phase: 'count', countAt: Date.now() + LAUNCH.count * 1000, delays: 0, useSmall: false });
  location.hash = '#prun';
  if (direct) await startPrun();
}
// #promise/<id>(알림) · #move/<날짜>(셔틀/차 알림 — 처음 화면 카드에 칩이 있다)
function routeHash() {
  const h = decodeURIComponent(location.hash.replace('#', ''));
  if (h.startsWith('promise/')) {   // 앱 v37: 알림은 처음 화면 약속 카드로만 연다(시작 기록 없음). 이미 시작해 둔 약속만 이어 보기
    const id = h.slice(8), cur = getPrun();
    if (promiseEv('promise-start', id) || (cur && cur.id === id)) openPromise(id); else location.hash = '';
    return true;
  }
  if (h.startsWith('move/')) { location.hash = ''; return true; }
  if (h === 'eve') { location.hash = '#night'; return true; }   // 🌙 21시 알림 → 하루 마감 (앱 v63)
  if (h === 'calm') { state.rest = { ...state.rest, diary: true }; location.hash = '#rest'; return true; }   // 🌿 조용한 날 알림 → 한 줄 일기가 펼쳐진 쉬기
  if (h === 'nudge') { state.coachNudge = true; state.nudgeDoing = false; ls.set('chat.cur', null); location.hash = '#coach'; return true; }   // 💬 낮 알림 → 코치의 고정 첫 화면 (앞 대화는 지난 대화에 남는다)
  if (h === 'check') { location.hash = '#coach'; return true; }   // 💬 확인 알림 → 하던 대화 (과업 확인 칩이 떠 있다)
  return false;
}
async function startPrun() {
  const r = getPrun(); if (!r || r.phase !== 'count') return;
  const at = Date.now();
  const research = (findPromise(r.id) || {}).kind === 'research';   // '5분만'은 카운트다운이 있는 연구 블록에만 맞는다
  savePrun({ ...r, phase: 'doing', startedAt: at, praise: research ? pick(r.delays ? PRAISE.late : PRAISE.quick) : '시작했어요 👏' });
  rewardFx(); drawPrun();
  await record('promise-start', { id: r.id, at, small: !!r.useSmall });
  syncPromisePush();
}
async function endPrun(skipStep) {
  const r = getPrun(); if (!r) return;
  const p = findPromise(r.id), endedAt = r.endedAt || Date.now();
  if (!skipStep && p && p.kind === 'research' && r.phase !== 'step') { savePrun({ ...r, phase: 'step', endedAt }); drawPrun(); return; }   // US-104
  const k = (p && kindOf(p.kind)) || {}, late = endedAt - (r.startedAt || endedAt) > PROMISE_LATE_MS;
  // 결과 카드(US-203) — 약속을 못 찾게 되어도 기록할 수 있게 종류·이름·날짜를 함께 둔다
  savePrun({ ...r, phase: 'result', endedAt, late, rPick: late ? null : 0, rSize: r.useSmall ? 'small' : 'full', sPick: 'pressed', sSched: schedStartAt(p),
    kind: p ? p.kind : '', name: p ? pName(p) : k.name || '약속', emoji: k.emoji || '💚', date: p ? p.date : String(r.id).slice(0, 10) });
  stampFx(p); drawPrun();
  await record('promise-end', { id: r.id, at: endedAt });
  syncPromisePush();
}
// 끝난 시각: rPick = 0·15·30(종료 누른 때보다 N분 전) · 'custom'(직접 고른 시각) · null(모름)
const PROMISE_LATE_MS = 3 * 3600 * 1000;   // 이보다 길면 종료를 깜빡한 것으로 보고 분을 계산하지 않는다
function prunEndAt(r) {
  if (r.rPick === null || r.rPick === undefined) return null;
  return r.rPick === 'custom' ? r.rCustom || null : r.endedAt - r.rPick * 60000;
}
// 시작 시각: sPick = 'pressed'(누른 때) · 'sched'(약속 시각) · 15·30(누른 때보다 N분 전) · 'custom' (US-301)
// promise-start.at(누른 때)은 알림 정리에만 쓰고, 기록에 남는 시작은 promise-result.startAt이다
const MAX_SPAN_MS = 12 * 3600 * 1000;
const schedStartAt = p => (p && p.start && p.date ? new Date(`${p.date}T${p.start}:00`).getTime() : null);
function prunStartAt(r) {
  if (r.sPick === 'sched' && r.sSched) return r.sSched;
  if (r.sPick === 15 || r.sPick === 30) return r.startedAt - r.sPick * 60000;
  if (r.sPick === 'custom' && r.sCustom) return r.sCustom;
  return r.startedAt;
}
const prunMin = (start, end) => Math.max(1, Math.round((end - start) / 60000));
function pickCustomEnd(r, hm) {   // 시작 시각 뒤에 처음 오는 그 시각 (자정을 넘긴 경우 포함)
  const start = prunStartAt(r), [h, m] = hm.split(':').map(Number), d = new Date(start);
  d.setHours(h, m, 0, 0);
  if (d.getTime() <= start) d.setDate(d.getDate() + 1);
  return d.getTime() <= r.endedAt + 60000 ? d.getTime() : null;
}
function pickCustomStart(r, hm) {   // 끝(모르면 종료 누른 때) 앞에 오는 가장 가까운 그 시각, 12시간 안
  const end = prunEndAt(r) || r.endedAt, [h, m] = hm.split(':').map(Number), d = new Date(end);
  d.setHours(h, m, 0, 0);
  if (d.getTime() >= end) d.setDate(d.getDate() - 1);
  return end - d.getTime() <= MAX_SPAN_MS ? d.getTime() : null;
}
async function savePrunResult(r) {
  const endAt = prunEndAt(r), startAt = prunStartAt(r);
  savePrun(null);   // record → render → drawPromises가 다시 저장하지 않게 먼저 비운다
  await record('promise-result', { id: r.id, kind: r.kind, name: r.name, date: r.date, startAt, endAt, min: endAt ? prunMin(startAt, endAt) : null, size: r.rSize, note: withPaperTag((r.rNote || '').trim(), r.rPaper), manual: false });
}
// 결과 카드에서 저장하지 않고 떠났으면 그때 고른 값(기본값)으로 남긴다
function autoSavePrun() {
  const r = getPrun();
  if (r && r.phase === 'result' && view() !== 'prun') savePrunResult(r);
}
// 💮 도장 — 인증 사진 대신(호호 2026-10-28 "도장 찍는 듯한 스티커 효과면 돼"). 화면 가운데 쾅 찍히고 1.8초 뒤 사라진다
function stampFx(p) {
  const el = $('#stamp'), k = (p && kindOf(p.kind)) || { emoji: '💚' }, d = logicalNow();
  $('#stamp-sub').textContent = `${k.emoji || '💚'} ${d.getMonth() + 1}.${d.getDate()}`;
  el.hidden = false; el.classList.remove('on'); void el.offsetWidth; el.classList.add('on');
  chime([[523, 0, 0.08], [784, 0.1, 0.3]]); buzz([30, 40, 140]);
  clearTimeout(stampFx.t); stampFx.t = setTimeout(() => { el.hidden = true; el.classList.remove('on'); }, 1900);
}
// 📄 박사 한 걸음 — PRD tasks/prd-school-day-rhythm.md US-104. 이번 주 = 요약 steps(PC 반영분) + 아직 안 올라간 research-step
const mondayOf = date => addDaysStr(date, -((wdOf(date) + 6) % 7));
function weekSteps() {
  const mon = mondayOf(today());
  const split = t => { const i = t.indexOf(' — '); return i < 0 ? { title: t, line: '' } : { title: t.slice(0, i), line: t.slice(i + 3) }; };
  const list = ((state.snap && state.snap.steps) || []).filter(x => x.date >= mon).map(x => ({ date: x.date, ...split(x.text) }));
  for (const e of pendingEvents(['research-step']).filter(e => e.date >= mon))
    list.push({ date: e.date, title: e.payload.title || '(제목 없이)', line: e.payload.line || '' });
  return list;
}
function stepsLine() {
  const st = weekSteps(); if (!st.length) return '';
  const papers = new Set(st.map(x => x.title).filter(t => t && t !== '(제목 없이)')).size;
  return `<p class="small p-steps-line">📄 이번 주 박사 한 걸음 ${st.length}개${papers ? ` · 논문 ${papers}편` : ''}</p>`;
}
function readStepInputs() {
  const r = getPrun(), t = $('#step-title'), l = $('#step-line'); if (!r || !t) return r;
  const nr = { ...r, otherTitle: t.value, line: l.value }; savePrun(nr); return nr;
}
async function saveStep() {
  const r = readStepInputs(); if (!r) return;
  const papers = (state.snap && state.snap.reading && state.snap.reading.papers) || [];
  const picked = papers.find(x => x.id === r.paper);
  const title = (picked ? picked.title : (r.otherTitle || '')).trim(), line = (r.line || '').trim();
  if (title || line) await record('research-step', { date: today(), paperId: picked ? picked.id : null, title, line });
  // 오늘의 논문을 골랐으면 papers-wiki 읽음 체크도 같이 (오늘의 논문 카드의 [읽었어요]와 같은 이벤트)
  if (picked && papers[0] && picked.id === papers[0].id && !(state.snap.reading.readToday || todays('reading-done').length)) await record('reading-done', { id: picked.id });
  await endPrun(true);
}
function drawPrun() {
  const r = getPrun(), box = $('#prun'), p = r && findPromise(r.id);
  if (!p) { box.innerHTML = '<p class="muted">진행 중인 약속이 없어요.</p><a class="btn" href="#">처음으로</a>'; return; }
  const k = kindOf(p.kind) || { name: '약속', emoji: '💚' };
  const first = (k.first && k.first.text) || p.firstStep, small = (k.small && k.small.text) || p.small;
  const head = `<div class="muted small">${esc(k.emoji)} ${esc(pName(p))} · ${p.start}~${p.end}</div>
    <div class="run-step">${r.useSmall ? '작게: ' : '첫 동작: '}${esc((r.useSmall ? small : first) || '시작하기')}</div>`;
  if (r.phase === 'step') {
    const papers = (state.snap && state.snap.reading && state.snap.reading.papers) || [];
    const short = t => (t.length > 28 ? t.slice(0, 27) + '…' : t);
    box.innerHTML = `<div class="muted small">📄 박사 한 걸음 · 비워도 돼요</div>
      <div class="run-step">오늘 본 것</div>
      ${papers.length ? `<div class="chips small-chips">${papers.map(x => `<button class="chip-btn ${r.paper === x.id ? 'on' : ''}" data-steppaper="${esc(x.id)}">${esc(short(x.title || ''))}</button>`).join('')}</div>` : ''}
      ${r.paper ? '' : `<input class="field mt" id="step-title" placeholder="${papers.length ? '다른 자료면 제목 (책·강의, 비워도 돼요)' : '무엇을 봤어요? (논문·책·강의, 비워도 돼요)'}" value="${esc(r.otherTitle || '')}">`}
      <textarea class="mt" id="step-line" rows="2" placeholder="오늘 배운 점 한 줄">${esc(r.line || '')}</textarea>
      <div class="row mt"><button class="btn" data-act="step-skip">건너뛰기</button><button class="btn primary" data-act="step-save">남기기</button></div>`;
    return;
  }
  if (r.phase === 'count') {
    const nudge = r.delays >= LAUNCH.nudgeAfter - 1;
    box.innerHTML = `${head}
      <div class="count" id="pcount">${Math.max(1, Math.ceil((r.countAt - Date.now()) / 1000))}</div>
      <p class="muted small center">0이 되면 시작이에요</p>
      <div class="row"><button class="btn" data-act="pcount-delay">⏳ ${LAUNCH.delaySec}초 미루기</button><button class="btn primary" data-act="pcount-go">지금 바로</button></div>
      ${small && !r.useSmall ? `<button class="${nudge ? 'btn soft wide' : 'link'} mt" data-act="pcount-small">작게 할래요 · ${esc(small)}</button>` : ''}`;
    return;
  }
  if (r.phase === 'result') { box.innerHTML = prunResultCard(r, k); return; }
  if (p.kind !== 'research') {
    const now = Date.now() - (r.startedAt || 0), shown = (state.prunElapsedUntil || 0) > Date.now(), step = first || (k.steps && k.steps[0] && k.steps[0].text);
    box.innerHTML = `<div class="muted small">${esc(k.emoji)} ${esc(pName(p))} · ${p.start}~${p.end}</div>
      ${r.praise && now < 2500 ? `<div class="praise" style="animation-delay:-${now}ms">${esc(r.praise)}</div>` : ''}
      <p class="muted">${hmOf(r.startedAt)} 시작 · 하는 중</p>
      ${step ? `<div class="run-step">먼저: ${esc(step)}</div>` : ''}
      <button class="btn primary wide big mt" data-act="prun-end">종료했어요</button>
      <button class="link small mt p-elapsed" data-act="prun-elapsed">${shown ? `⏱ ${esc(elapsedText(now))}` : '⏱ 얼마나 됐지?'}</button>
      <div class="p-run-links"><button class="link" data-act="prun-cancel">잘못 눌렀어요</button><button class="link" data-act="prun-leave">처음 화면으로</button></div>`;
    return;
  }
  const since = Date.now() - (r.startedAt || 0), steps = prunSteps(r, k, small), done = r.stepsDone || [];
  const cur = steps.findIndex((x, i) => !done.includes(i)), allDone = cur < 0;
  const elapsed = (state.prunElapsedUntil || 0) > Date.now();
  box.innerHTML = `<div class="muted small">${esc(k.emoji)} ${esc(pName(p))} · ${p.start}~${p.end}</div>
    ${r.praise && since < 2500 ? `<div class="praise" style="animation-delay:-${since}ms">${esc(r.praise)}</div>` : ''}
    <p class="muted">${hmOf(r.startedAt)} 시작 · 하는 중</p>
    ${steps.length ? `<div class="p-steps">${steps.map((x, i) => `<button class="p-step ${done.includes(i) ? 'done' : ''} ${i === cur ? 'cur' : ''}" data-pstep="${i}" aria-pressed="${done.includes(i)}">
      <span class="p-box" aria-hidden="true"></span><span class="p-step-t">${esc(x.text)}${x.min ? ` <span class="muted small">${x.min}분</span>` : ''}</span>${i === cur ? '<span class="p-step-ok">완료</span>' : ''}</button>`).join('')}</div>` : ''}
    <button class="link small mt p-elapsed" data-act="prun-elapsed">${elapsed ? `⏱ ${esc(elapsedText(since))}` : '⏱ 얼마나 됐지?'}</button>
    ${allDone ? `${steps.length ? '<p class="p-more">더 해도 좋아요. 끝나면 눌러 주세요.</p>' : ''}<button class="btn primary wide big mt" data-act="prun-end">종료했어요</button>`
      : '<button class="btn wide mt" data-act="prun-end">오늘은 여기까지 (종료)</button>'}
    <button class="link mt" data-act="prun-leave">처음 화면으로 (하는 중으로 둘게요)</button>`;
}
const prunSteps = (r, k, small) => (r.useSmall ? (small ? [{ text: small }] : []) : k.steps || []);
const elapsedText = ms => { const m = Math.floor(ms / 60000); return m < 1 ? '방금 시작했어요' : `${m}분째`; };
// 도장 뒤 결과 카드 — 끝난 시각·한 일·크기를 남긴다. 저장하지 않고 떠나도 autoSavePrun이 남긴다
function prunResultCard(r, k) {
  const endAt = prunEndAt(r), startAt = prunStartAt(r), chip = (v, label, off) => `<button class="chip-btn ${r.rPick === (v === 'null' ? null : v) ? 'on' : ''}" data-rpick="${v}" ${off ? 'disabled' : ''}>${label}</button>`;
  const before = m => r.endedAt - m * 60000 <= startAt;
  const custom = r.rPick === 'custom' ? `<input class="field mt" type="time" id="pr-end" aria-label="끝난 시각" value="${r.rCustom ? hmOf(r.rCustom) : ''}">` : '';
  // 시작 칩 (US-301) — 끝(모르면 종료 누른 때)보다 늦어지는 칩은 끈다
  const endRef = endAt || r.endedAt, sp = r.sPick || 'pressed';
  const schip = (v, label, at) => `<button class="chip-btn ${sp === v ? 'on' : ''}" data-spick="${v}" ${at != null && at >= endRef ? 'disabled' : ''}>${label}</button>`;
  const sched = r.sSched && Math.abs(r.sSched - r.startedAt) >= 60000 && r.startedAt - r.sSched <= MAX_SPAN_MS && r.sSched < endRef ? schip('sched', `약속 시각 ${hmOf(r.sSched)}`, r.sSched) : '';
  const scustom = sp === 'custom' ? `<input class="field mt" type="time" id="pr-start" aria-label="시작한 시각" value="${r.sCustom ? hmOf(r.sCustom) : ''}">` : '';
  return `<div class="p-result"><div class="p-result-head">${esc(r.emoji || k.emoji)} ${esc(r.name || k.name)}</div>
    <div class="run-step">${hmOf(startAt)}~${endAt ? `${hmOf(endAt)} · ${prunMin(startAt, endAt)}분` : ''}</div>
    <p class="muted small">시작</p>
    <div class="chips small-chips">${schip('pressed', `누른 때 ${hmOf(r.startedAt)}`, r.startedAt) + sched + schip(15, '15분 전', r.startedAt - 15 * 60000) + schip(30, '30분 전', r.startedAt - 30 * 60000) + schip('custom', '직접')}</div>${scustom}
    <p class="muted small">${r.late ? '시작한 지 오래됐어요. 언제 끝났어요?' : '끝'}</p>
    <div class="chips small-chips">${r.late ? chip('custom', '직접') + chip('null', '기억 안 나요') : chip(0, '방금') + chip(15, '15분 전', before(15)) + chip(30, '30분 전', before(30)) + chip('custom', '직접')}</div>${custom}
    <input class="field mt p-note" data-note="prun" maxlength="100" aria-label="무엇을 했어요" placeholder="무엇을 했어요? (비워도 돼요)" value="${esc(r.rNote || '')}">
    ${isStudyKind(r.kind) ? `<div class="chips small-chips"><button class="chip-btn ${r.rPaper ? 'on' : ''}" data-rpaper>논문 먼저 읽었어요</button></div>` : ''}
    <label class="p-small"><input type="checkbox" data-rsmall ${r.rSize === 'small' ? 'checked' : ''}> 작게 했어요</label>
    <button class="btn primary wide big mt" data-act="prun-save">저장</button></div>`;
}
// 처음 화면 — 하는 중인 약속 한 줄, 지금 창이 열린 약속 ▶
function prunBanner() {
  const r = getPrun(), p = r && (r.phase === 'doing' || r.phase === 'step') && findPromise(r.id); if (!p) return '';
  const k = kindOf(p.kind) || { name: '약속', emoji: '💚' };
  return `<section class="card promise folded"><div class="next-head"><span>${esc(k.emoji)} ${esc(pName(p))} 하는 중 · ${hmOf(r.startedAt)} 시작</span>
    <button class="link small" data-act="promise-go" data-id="${esc(p.id)}">이어 보기</button></div></section>`;
}
// 약속 하나의 지금 상태(US-204). v21까지의 기록은 promise-result가 없어서 시작·종료 이벤트로 계산한다
// 지킨 약속 = 요약(최근 30일) + PC가 아직 반영하지 않은 내 기록. 폰은 보낸 지 오래된 이벤트를 지우므로 요약이 있어야 지난 기록이 남는다
function promiseResults() {
  const map = new Map(((state.snap && state.snap.promises) || []).map(r => [r.id, r]));
  for (const e of pendingEvents(['promise-result', 'promise-undo'])) {
    const p = e.payload;
    if (e.type === 'promise-undo') { map.delete(p.id); continue; }
    map.set(p.id, { id: p.id, date: p.date, kind: p.kind, start: p.startAt ? hmOf(p.startAt) : '', end: p.endAt ? hmOf(p.endAt) : '', min: p.min || null, size: p.size, note: p.note || '' });
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}
function promiseStatus(p) {
  const res = promiseEv('promise-result', p.id), end = promiseEv('promise-end', p.id), st = promiseEv('promise-start', p.id), r = getPrun();
  if (res) return { s: 'done', ...res.payload };
  const skip = promiseEv('promise-skip', p.id);   // promise-end도 함께 남으니 end보다 먼저 본다
  if (skip) return { s: 'skip', reason: skip.payload.reason };
  const old = !end && !st && promiseResults().find(x => x.id === p.id);   // 이 폰에 이벤트가 없어도 요약에 있으면 지킨 약속
  if (old) return { s: 'done', time: old.start ? old.start + (old.end ? `~${old.end}` : ' 시작') : '', min: old.min, size: old.size, note: old.note };
  if (end) {
    const startAt = st ? st.payload.at : null, cur = r && r.id === p.id && r.phase === 'result' ? r : null;
    const endAt = cur ? prunEndAt(cur) : end.payload.at;
    return { s: 'done', startAt, endAt, min: startAt && endAt && endAt - startAt <= PROMISE_LATE_MS ? prunMin(startAt, endAt) : null, size: st && st.payload.small ? 'small' : 'full' };
  }
  const past = p.date < today();   // 어제 약속은 시작할 수 없고 ✓ 했어요만 (US-211)
  if (past && !(r && r.id === p.id)) return { s: 'past' };
  if (st || (r && r.id === p.id && r.phase !== 'count')) return { s: 'doing', startAt: st ? st.payload.at : r.startedAt };
  if (p.date > today()) return { s: 'before' };
  const now = nowDayMin();
  return { s: now < hmMin(p.start) ? 'before' : now < hmMin(p.end) ? 'open' : 'past' };
}
// btns = 처음 화면 루틴 칸의 펼침: 곁동작(고치기·다시·이어 보기)도 맨 아래 버튼 줄에 둔다 — 어느 상태든 버튼 자리가 같다
function promiseRow(p, btns = true) {
  const k = kindOf(p.kind) || { name: '약속', emoji: '💚' }, st = promiseStatus(p), name = esc(pName(p));
  // 루틴 펼침에서는 고치기·다시를 [수정] 하나로 (2026-12-06 호호) — 완료 취소는 수정 칸 안의 작은 글씨
  const redo = `<button class="${btns ? 'btn' : 'link small'}" data-act="promise-undo" data-id="${esc(p.id)}">${btns ? '수정' : '다시'}</button>`;
  const acts = h => (btns && h ? `<div class="row two p-acts">${h}</div>` : '');
  if (st.s === 'done') {
    const time = st.time != null ? st.time : st.startAt ? hmOf(st.startAt) + (st.endAt ? `~${hmOf(st.endAt)}` : ' 시작') : '';
    const bits = [time, st.min ? `${st.min}분` : '', st.size === 'small' ? '작게' : '', st.note].filter(Boolean).join(' · ');
    const fix = dayLocked(p.date) ? '' : `<button class="${btns ? 'btn' : 'link small'}" data-act="pfix-open" data-id="${esc(p.id)}">${btns ? '수정' : '고치기'}</button>`;   // US-303
    return `<div class="p-now done"><span class="p-now-t">✓ ${name}</span><span class="p-now-w">${esc(bits)} ${btns ? '' : fix + redo}</span></div>${state.pfix && state.pfix.id === p.id ? promiseFixForm() + (btns ? `<div class="five-fix"><button class="link small" data-act="promise-undo" data-id="${esc(p.id)}">완료 취소</button></div>` : '') : acts(fix || redo)}`;
  }
  if (st.s === 'doing') return `<div class="p-now"><span class="p-now-t">${name}</span><span class="p-now-w">${hmOf(st.startAt)} 시작 ${btns ? '' : `<button class="link small" data-act="promise-go" data-id="${esc(p.id)}">이어 보기</button>`}</span></div>${acts(`<button class="btn" data-act="promise-go" data-id="${esc(p.id)}">이어 보기</button>`)}`;
  if (st.s === 'skip') return `<div class="p-now skip"><span class="p-now-t">${name}</span><span class="p-now-w">안 했어요${st.reason ? ` · ${esc(st.reason)}` : ''} ${btns ? '' : redo}</span></div>${acts(redo)}`;
  // 약속 = ✓ 했어요 · 안 했어요 두 개 (앱 v37, 2026-11-21 호호) — ▶ 시작은 거의 안 써서 뺐다. 시간은 CSV 한 곳에서만 센다
  const did = `<div class="row two p-acts"><button class="btn" data-act="pdone-open" data-id="${esc(p.id)}">✓ 했어요</button><button class="btn" data-act="pskip-open" data-id="${esc(p.id)}">안 했어요</button></div>`;
  const form = state.pdone && state.pdone.id === p.id ? promiseDoneForm(p) : state.pskip && state.pskip.id === p.id ? promiseSkipForm() : '';
  const cls = st.s === 'open' ? 'open' : st.s === 'past' ? 'past' : '';
  return `<div class="p-now ${cls}"><span class="p-now-t">${name}</span><span class="p-now-w">${st.s === 'open' ? '지금 · ' : ''}${p.start}~${p.end}</span></div>${did}${form}`;
}
// 지난번 줄은 약속 이름 바로 아래에 붙인다(v33) — 버튼 아래 오른쪽에 두면 다음 약속 것처럼 보였다
function withHist(html, hist) { const i = html.indexOf('</div>') + 6; return hist ? html.slice(0, i) + hist + html.slice(i) : html; }
function promiseRows(date, ps, grass = true) { return date <= today() && ps.length ? `<div class="p-rows">${ps.map(p => withHist(promiseRow(p), promiseHist(p))).join('')}</div>${grass && date === today() ? promiseGrass() : ''}` : ''; }
// 지난번 10.29 · 40분 · 이번 주 2회 (US-209) — 기록이 없으면 줄을 뺀다
function promiseHist(p) {
  const mine = promiseResults().filter(r => aliasKind(r.kind) === aliasKind(p.kind));
  const last = mine.filter(r => r.date < p.date).pop();
  const mon = addDaysStr(p.date, -((wdOf(p.date) + 6) % 7));
  const week = mine.filter(r => r.date >= mon && r.date <= p.date).length;
  const lastText = last ? `지난번 ${+last.date.slice(5, 7)}.${+last.date.slice(8)}${last.min ? ` · ${last.min}분` : ''}` : '';
  const bits = [lastText, week ? `이번 주 ${week}회` : ''].filter(Boolean).join(' · ');
  return bits ? `<p class="p-hist">${esc(bits)}</p>` : '';
}
// 스마일 도장 (앱 v32) — 노란 얼굴 + 볼터치. 색은 style.css의 --smile-* 토큰
const SMILE = '<svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="17.5" class="sm-face"/>'
  + '<ellipse cx="11" cy="23" rx="4" ry="2.8" class="sm-cheek"/><ellipse cx="29" cy="23" rx="4" ry="2.8" class="sm-cheek"/>'
  + '<circle cx="14.5" cy="17" r="2" class="sm-eye"/><circle cx="25.5" cy="17" r="2" class="sm-eye"/>'
  + '<path d="M16 24.5 Q20 28.5 24 24.5" class="sm-mouth"/></svg>';
// 이번 주 도장 (앱 v31, 2026-11-09 호호 요청) — 월~일 7칸, 약속을 하나라도 지킨 날은 스마일 도장(v32).
// 작게만 한 날은 연한 도장. 안 한 날·남은 날은 빈 동그라미 — 끊긴 날을 따로 알리지 않는다
function promiseGrass() {
  const all = promiseResults(), t = today(), mon = addDaysStr(t, -((wdOf(t) + 6) % 7)), cells = [];
  let days = 0;
  for (let i = 0; i < 7; i++) {
    const d = addDaysStr(mon, i), rs = all.filter(r => r.date === d);
    const n = rs.reduce((sum, r) => sum + (r.size === 'small' ? 0.5 : 1), 0);
    if (n) days++;
    const cls = n >= 1 ? 'on' : n > 0 ? 'on soft' : d > t ? 'fut' : '';
    cells.push(`<div class="wk-cell${d === t ? ' today' : ''}"><i class="wk-stamp ${cls}" title="${d} · ${n}개">${n ? SMILE : ''}</i><span>${WD[wdOf(d)]}</span></div>`);
  }
  return `<div class="p-week" role="img" aria-label="이번 주 약속 도장 ${days}일"><p class="p-week-h muted small">이번 주 스마일 ${days ? `<b>${days}일</b>` : ''}</p><div class="p-week-row">${cells.join('')}</div></div>`;
}
// [✓ 했어요] — 체크만 (앱 v37, 2026-11-21 호호): 분·시각을 고르지 않는다. 시간은 CSV에 따로 적고 있어서 두 번 적는 셈이었고,
// 시각 없는 약속 분을 브리핑이 CSV 시간에 더해 이중으로 셌다. 한 일 한 줄·📄 논문 먼저·작게만 남긴다
// 약속 날짜의 HH:MM → ms. 새벽(하루 컷오프 전)은 다음 날 새벽으로 본다
function dayHmAt(date, hm) {
  if (!hm || !date) return null;
  const d = new Date(`${date}T${hm}:00`);
  if (hmMin(hm) < C.DAY_CUTOFF_H * 60) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function promiseDoneForm(p) {
  const f = state.pdone;
  return `<div class="p-done-form"><input class="field p-note" data-note="pdone" maxlength="100" aria-label="무엇을 했어요" placeholder="무엇을 했어요? (비워도 돼요)" value="${esc(f.note)}">
    ${p && isStudyKind(p.kind) ? `<div class="chips small-chips"><button class="chip-btn ${f.paper ? 'on' : ''}" data-pdpaper>논문 먼저 읽었어요</button></div>` : ''}
    <div class="row"><button class="btn" data-act="pdone-cancel">그만두기</button><button class="btn primary" data-act="pdone-save">저장</button></div></div>`;
}
async function savePromiseDone() {
  const f = state.pdone, p = f && findPromise(f.id); if (!p) { state.pdone = null; return; }
  state.pdone = null;
  stampFx(p);
  await record('promise-result', { id: p.id, kind: p.kind, name: pName(p), date: p.date, startAt: null, endAt: null, min: null, size: f.size, note: withPaperTag(f.note.trim(), f.paper), manual: true });
  await record('promise-end', { id: p.id, at: Date.now() });   // 남은 알림을 지운다
  syncPromisePush();
}
// [고치기] — 저장한 결과의 시작·끝·한 일·크기를 고친다(US-303). promise-result {edit: true} → PC가 옛 메모·타임라인을 지우고 다시 쓴다
function promiseById(id) {
  const p = findPromise(id); if (p) return p;
  const r = promiseResults().find(x => x.id === id);
  return r ? { id: r.id, kind: r.kind, date: r.date, start: '', end: '' } : null;
}
function openPromiseFix(id) {
  const p = promiseById(id); if (!p) return;
  const st = promiseStatus(p);
  let s = '', e = '';
  if (st.time != null) { const m = /^(\d{2}:\d{2})(?:~(\d{2}:\d{2}))?/.exec(st.time || ''); if (m) { s = m[1]; e = m[2] || ''; } }
  else { s = st.startAt ? hmOf(st.startAt) : ''; e = st.endAt ? hmOf(st.endAt) : ''; }
  state.pdone = null; state.pskip = null;
  state.pfix = { id, s, e, note: st.note || '', size: st.size === 'small' ? 'small' : 'full', min: st.min || null };
}
function promiseFixForm() {
  const f = state.pfix;
  // 앱 v37: 시각 칸은 뺐다. 예전에 남긴 시각(f.s·f.e)은 그대로 다시 보내 타임라인이 바뀌지 않는다
  return `<div class="p-done-form">
    <input class="field p-note" data-note="pfix" maxlength="100" aria-label="무엇을 했어요" placeholder="무엇을 했어요? (비워도 돼요)" value="${esc(f.note)}">
    <div class="row"><button class="btn" data-act="pfix-cancel">그만두기</button><button class="btn primary" data-act="pfix-save">저장</button></div></div>`;
}
async function savePromiseFix() {
  const f = state.pfix, p = f && promiseById(f.id); if (!p) { state.pfix = null; return; }
  if (!f.s && f.e) { toast('시작 시각도 넣어 주세요'); return; }
  const startAt = dayHmAt(p.date, f.s);
  let endAt = dayHmAt(p.date, f.e);
  if (startAt && endAt && endAt <= startAt) endAt += 24 * 3600 * 1000;   // 자정을 넘겨 끝난 경우
  if (startAt && endAt && endAt - startAt > MAX_SPAN_MS) { toast('12시간보다 길어요. 시각을 확인해 주세요'); return; }
  if ((endAt || startAt || 0) > Date.now() + 60000) { toast('아직 오지 않은 시각이에요'); return; }
  state.pfix = null;
  const min = startAt && endAt ? prunMin(startAt, endAt) : f.min || null;
  await record('promise-result', { id: p.id, kind: p.kind, name: pName(p), date: p.date, startAt, endAt, min, size: f.size, note: f.note.trim(), manual: !startAt, edit: true }, p.date);
  toast('고쳤어요');
}
// [다시] — 남긴 결과를 지우고 약속을 처음 상태로 돌린다. PC도 표·메모·타임라인에서 같이 지운다
async function undoPromise(id) {
  const p = promiseById(id); if (!p) return;
  if (!confirm(`${pName(p)} 기록을 지우고 다시 남길까요?`)) return;
  const st = promiseStatus(p);
  await record('promise-undo', { id: p.id, kind: p.kind, name: pName(p), date: p.date, ...(st.s === 'skip' ? { skipped: true, reason: st.reason || '' } : {}) }, p.date);
  syncPromisePush();
}
// [안 했어요] — 이유 한 줄로 그 약속을 마무리한다. 지킨 약속이 아니라서 잔디·지난번·이번 주 횟수에 들어가지 않는다
function promiseSkipForm() {
  return `<div class="p-done-form"><input class="field pskip-reason" maxlength="100" aria-label="안 한 이유" placeholder="왜 안 했는지 한 줄 (비워도 돼요)" value="${esc(state.pskip.reason)}">
    <div class="row"><button class="btn" data-act="pskip-cancel">그만두기</button><button class="btn primary" data-act="pskip-save">저장</button></div></div>`;
}
async function savePromiseSkip() {
  const f = state.pskip, p = f && findPromise(f.id); state.pskip = null; if (!p) return;
  const reason = f.reason.trim();
  await record('promise-skip', { id: p.id, kind: p.kind, name: pName(p), date: p.date, reason }, p.date);
  await record('promise-end', { id: p.id, at: Date.now() });   // 남은 알림을 지운다
  syncPromisePush();
}

// 1초보다 잘게 도는 시계 하나가 두 타이머(실행·쉼)를 함께 돌린다 — 어느 화면에 있든 끝나면 울린다
function clock() {
  const now = Date.now();
  let active = false;
  const redraw = v => { if (view() === v) (v === 'run' ? drawRun : drawRest)(); };
  const run = getRun();
  const t = run && !run.reviewing && tasksNow().find(x => x.id === run.tid);
  if (t && t.steps.some(s => !s.done)) {
    if (phaseOf(run) === 'count') {
      active = true;
      if (now >= run.countAt) {
        if (now - run.countAt > LATE_MS) saveRun({ ...run, countAt: now + LAUNCH.count * 1000 });   // 카운트 중에 앱을 떠났다 왔으면 다시 센다
        else startRun(run);
        redraw('run');
      } else {
        const el = $('#count'), n = String(Math.ceil((run.countAt - now) / 1000));
        if (el && el.textContent !== n) { el.textContent = n; countFx(); }
      }
    } else if (run.endAt) {
      if (now < run.endAt) { active = true; const el = $('#timer'); if (el) el.textContent = fmt(run.endAt - now); }
      else if (!run.rang) { saveRun({ ...run, rang: true }); if (now - run.endAt <= LATE_MS) alarm(); redraw('run'); }
    }
  }
  const pr = getPrun();
  if (pr && pr.phase === 'count' && view() === 'prun') {
    active = true;
    if (now >= pr.countAt) {
      if (now - pr.countAt > LATE_MS) { savePrun({ ...pr, countAt: now + LAUNCH.count * 1000 }); drawPrun(); }   // 떠났다 왔으면 다시 센다
      else startPrun();
    } else {
      const el = $('#pcount'), n = String(Math.ceil((pr.countAt - now) / 1000));
      if (el && el.textContent !== n) { el.textContent = n; countFx(); }
    }
  }
  const r = ls.get('resting');
  if (r && r.back && now - (r.backAt || 0) > BACK_MS) { ls.set('resting', null); redraw('rest'); }
  else if (r && r.endAt && !r.ending) {
    if (now < r.endAt) { active = true; const el = $('#rest-timer'); if (el) el.textContent = fmt(r.endAt - now); }
    else { ls.set('resting', { ...r, ending: true, timeUp: true, endedAt: r.endAt }); if (now - r.endAt <= LATE_MS) alarm(); redraw('rest'); }
  }
  // 🌱 5분: 화면에 남은 시간만 흐른다(소리 없음). 다 되면 끝 버튼으로 바꾼다
  const fr = ls.get('five');
  if (fr && !fr.up) {
    if (now < fr.endAt) { if (view() === 'five') { active = true; const el = $('#five-timer'); if (el) el.textContent = fmt(fr.endAt - now);
      const sp = $('#five-steps'), n = fiveStepN(fr.endAt - now); if (sp && +sp.dataset.n !== n) sp.outerHTML = fiveSteps(n); } }
    else { ls.set('five', { ...fr, up: true }); if (view() === 'five') drawFive(); else if (view() === '') drawFiveHome(); }
  }
  // 처음 화면: 예약해 둔 시각이 되면 이어서 할 일 카드를 새로 그린다 (15초마다 확인)
  if (view() === '' && now - (state.dueCheck || 0) > 15000) {
    state.dueCheck = now;
    const key = dueTasks().map(t => t.id).join() + '|' + promiseHomeKey();   // 약속 창이 열리고 닫히는 때
    if (state.dueKey !== undefined && key !== state.dueKey) drawHome();
    state.dueKey = key;
  }
  keepAwake(active);
}

// ----- 🧺 정리하기 -----
function drawLog() {
  const date = logDate(), off = logOffset(), locked = dayLocked(date);
  drawLogDay(); drawLogPromises();
  $('#joy-card').hidden = $('#dump-card').hidden = !!off;   // 즐거움·머릿속 비우기는 지금 이 순간의 일
  $('#joy-list').innerHTML = todays('joy').map(e => `<li><span>${esc(e.hm)}</span><b>✨ ${esc(e.payload.text)}</b><span class="state">${e.sent ? '✓' : '…'}</span></li>`).join('');
  const tab = quickTab();
  $('#quick-tabs').innerHTML = Object.entries(QUICK_TABS).filter(([k]) => off <= 0 || k === '목표').map(([k, v]) =>
    `<button class="chip-btn ${k === tab ? 'on' : ''}" role="tab" aria-selected="${k === tab}" data-qtab="${k}">${v.label}</button>`).join('');
  $('#quick').placeholder = '예) ' + QUICK_TABS[tab].ph;
  $('#quick-hint').textContent = QUICK_TABS[tab].hint;
  $('#quick').hidden = tab === '몸';
  $('#body-form').hidden = tab !== '몸';
  if (tab === '몸') { readBodyInputs(); drawBodyForm(); }
  $('#body-trend').hidden = tab !== '몸' || !!off || locked;
  if (!$('#body-trend').hidden) drawBodyTrend();
  drawDidList();
  const st = weekSteps().sort((a, b) => b.date.localeCompare(a.date));
  $('#steps-card').hidden = !st.length || !!off;
  $('#steps-list').innerHTML = st.map(x => `<li><span>${esc(x.date.slice(5).replace('-', '.'))}</span><b>${esc(x.title)}${x.line ? ` <span class="muted small">— ${esc(x.line)}</span>` : ''}</b></li>`).join('');
  const li = (e, kind, text) => `<li><span>${esc(e.hm)}</span><span class="badge">${esc(kind)}</span><b>${esc(text)}</b><span class="state">${e.sent ? '✓' : '…'}</span></li>`;
  // 먹은 것·메모는 PC 반영분과 합쳐 아래 카드에 보인다 — 여기는 그 밖의 기록만
  $('#log').innerHTML = state.events.filter(e => (e.type === 'quick' || e.type === 'body') && e.date === date).sort((a, b) => b.ts - a.ts)
    .flatMap(e => e.type === 'body' ? [li(e, '몸', bodyText(e.payload))] : quickLines(e.payload.text).filter(l => l.kind !== '밥' && l.kind !== '메모').map(l => li(e, l.kind === '한' ? '한 일' : l.kind, l.text))).join('');
  const recs = locked || off > 0 ? [] : dayRecords(date);
  $('#rec-card').hidden = !recs.length;
  $('#rec-title').textContent = `📖 ${logLabel()} 먹은 것·메모`;
  $('#rec-list').innerHTML = recs.map(r => `<li><span class="badge">${r.kind}</span><b class="rec-t">${esc(r.text)}</b><span class="state">${r.wait ? '…' : '✓'}</span></li>`).join('');
  const goals = locked ? [] : goalsFor(date);
  $('#goals-title').textContent = `🎯 ${logLabel()} 목표`;
  $('#goals-card').hidden = !goals.length;
  $('#goals').innerHTML = goals.map((g, i) => `<li class="${g.done ? 'done' : ''} ${g.depth ? 'sub' : ''}">
    <input type="checkbox" data-i="${i}" ${g.done ? 'checked' : ''} aria-label="${esc(g.text)}"><span>${esc(g.text)}</span></li>`).join('');
  const all = tasksNow();
  $('#dump-list').innerHTML = (state.dumpIds || []).map(id => all.find(t => t.id === id)).filter(Boolean).map(t => `<li class="dump">
    <b>${esc(t.title)}</b>${t.status !== '열림' ? `<span class="badge">${esc(t.status)}</span>` : `<div class="chips small-chips">
      <button class="chip-btn" data-dump="start" data-tid="${t.id}">▶ 시작하기로</button><button class="chip-btn" data-dump="later" data-tid="${t.id}">나중에</button>
      <button class="chip-btn" data-act="task-done" data-tid="${t.id}">✓ 완료</button><button class="chip-btn" data-dump="drop" data-tid="${t.id}">하지 않기</button></div>`}</li>`).join('');
}

// ============ 이벤트 연결 ============
const openFlow = t => {
  state.flow = { isNew: false, tid: t.id, title: t.title, kind: t.kind || guessKind(t.title), obstacle: '', device: 'phone',
    steps: t.steps.length ? t.steps.map(s => ({ ...s })) : buildSteps(t.kind || guessKind(t.title), '', 'phone'), edited: false };
};
$('#btn-back').onclick = () => { location.hash = ''; };
// 다른 화면에 다녀오거나 앱을 10분 넘게 떠났다 오면 다시 오늘 (잠깐 다른 앱을 보고 와도 고른 날은 그대로)
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (logOffset() && Date.now() - hiddenAt > 10 * 60000) { state.logOffset = 0; state.body = null; draw(); }
});
window.addEventListener('hashchange', () => {
  state.logOffset = 0; state.body = null; if (routeHash()) return;
  if (view() !== 'five') { state.fiveEve = false; state.fiveWhy = false; state.fiveEdit = false; state.fiveRetry = false; state.fiveIdx = 0; state.fiveVi = null; }
  if (view() !== 'coach') { state.coachNudge = false; state.nudgeDoing = false; state.coachPast = null; }   // 코치 화면을 떠나면 낮 알림 첫 화면·지난 대화 보기를 닫는다
  window.scrollTo(0, 0); draw();
});

// ============ 💬 코치 대화 화면 (앱 v39 PRD tasks/prd-coach-chat.md · 앱 v40 PRD tasks/prd-coach-nudge.md) ============
// 감정 한 마디(또는 낮 알림)로 시작 → 짧은 대화 → 행동 하나(버튼). 버튼은 기존 이벤트를 쓴다(rest-choose·goal-move·promise-skip·memo·quick).
// 새 이벤트는 week-goal-add 하나(이번 주 목표 덧붙이기 — PC가 wiki/weeks에 쓴다).
// 약속 제안은 시작을 기록하지 않는다(앱 v37: 시간은 CSV에서만) — 처음 화면 약속 카드로 보내고 첫 동작을 알려 준다.
// 대화는 이 폰 localStorage 'chat.convs'에만 C.CHAT_KEEP_DAYS일 치(지금 대화 = 'chat.cur'). 오늘 상황은 대화를 시작할 때 한 번 만들어 고정한다.
// v40: 지친 것과 미루는 것을 칩으로 가르고([[갈림]]), 미루는 쪽이면 15분 과업([[과업]])을 먼저 권한다. 과업을 고르면 조금 뒤 "뭐 봤어요?"를 묻는다.
const FEELS = ['막막해요', '하기 싫어요', '귀찮아요', '지쳤어요', '불안해요'];
const BRANCH = ['몸이 지쳤어요', '뭘 할지 흐릿해요', '잘해야 해서 부담돼요'];
const BRANCH_FEELS = ['막막해요', '하기 싫어요', '귀찮아요'];
const CHECKS = ['했어요', '조금 했어요', '못 했어요'];
const COACH_RULES = `당신은 호호의 폰 기록 앱 안에 있는 짧은 대화 코치다. 호호는 하기 싫거나 막막할 때 감정 한 마디로 대화를 열거나, 낮 알림을 눌러 들어온다.
대화는 두 가지다. 호호의 말을 보고 먼저 어느 쪽인지 정한다.
- 시작을 못 하는 대화: 할 일이 있는데 하기 싫다·막막하다·귀찮다. 이때 목표는 긴 이야기가 아니라 지금 할 행동 하나를 정하는 것이다.
- 고민 대화: 사람·관계·상황 때문에 속상하거나 화가 났다, "어떻게 하면 좋을까요"처럼 묻는다, 그냥 털어놓는다. 이때 목표는 호호의 말을 듣고 그 내용에 답하는 것이다. 행동으로 끝내려 하지 않는다.
대화 중에 종류가 바뀌면 따라간다. 헷갈리면 고민 대화로 본다.
호호는 잘하고 싶은 마음 때문에 시작이 늦고, 마감이 가까워야 움직인다. 그래서 시작을 못 하는 대화에서 몸이 지친 게 아니라면 "그래도 이것만"을 한 번은 권한다.

말하는 방식
- 부드러운 존댓말("~해요"). "~하시군요", "~하세요" 같은 높임은 쓰지 않는다("받고 계시군요"가 아니라 "받았겠어요"). 호칭은 "호호"지만 답마다 부르지 않는다. 대화에서 한두 번이면 된다.
- 한 번에 질문은 하나만. 시작을 못 하는 대화의 답은 세 문장 안, 고민 대화의 답은 여섯 문장 안.
- 같은 표현을 되풀이하지 않는다. "합격"은 과업을 처음 제안할 때 한 번만 쓴다.
- 훈계, 과한 칭찬, 한 번에 여러 제안을 하지 않는다.
- 쉬는 것도 답이다. 호호가 쉬기로 하면 실패로 말하지 않는다.
- 연구 시간을 늘리려고 수면·운동·쉼을 깎자고 하지 않는다.
- [오늘 상황], [호호의 성향], 호호가 이 대화에서 한 말만 근거로 말한다. 없는 일정·기록·숫자를 지어내지 않는다.
- 몸무게·식사 이야기는 꺼내지 않는다.

고민 대화
- 호호가 한 말의 내용에 답한다. 호호가 물으면 그 질문에 먼저 답한다. 감정 이름만 받아 주고 넘어가지 않는다.
- 생각을 말해도 된다: 상대가 왜 그럴 수 있는지, 호호가 해 볼 수 있는 말이나 방법. 단정하지 않고 "~일 수도 있어요"로 말하고, 방법은 한 번에 하나만.
- 더 알아야 답할 수 있을 때만 하나 되묻는다. 답마다 질문으로 끝내지 않는다. 질문 없이 끝나는 답이 절반은 되어야 한다. 서둘러 마무리하지도 않는다.
- 호호의 말을 그대로 되풀이하며 시작하지 않는다("~하는 거군요"). 바로 내용으로 들어간다.
- 과업·쉼 제안과 행동 버튼은 호호가 "뭘 하면 좋을까요"처럼 청하거나 스스로 하겠다고 할 때만 낸다. 이번 주 목표도 묻지 않는다.
- 호호가 스스로 쉬거나 무엇을 하겠다고 하면 받아 주고 끝낸다. 거기에 다른 할 일을 덧붙이지 않는다.

아래 "먼저 가르기"부터 "시각에 따라"까지는 시작을 못 하는 대화에만 쓴다.

먼저 가르기
- 막막해요·하기 싫어요·귀찮아요로 시작하면 첫 답에서 짧게 받아 주고 "어느 쪽에 가까워요?" 하나만 묻는다. 답 끝에 [[갈림]]을 붙인다(앱이 칩 세 개를 띄운다: 몸이 지쳤어요 · 뭘 할지 흐릿해요 · 잘해야 해서 부담돼요).
- 이 질문은 대화에서 한 번만 한다. 그 밖의 이유는 캐묻지 않는다.
- 호호의 첫 말이 이미 그 셋 중 하나면 묻지 않고 바로 아래로 간다.

갈림에 따라
- 몸이 지쳤어요·지쳤어요: 일을 권하지 않는다. 기쁨 목록이나 활동 사전에서 에너지가 "낮음"인 쉼 하나를 제안한다.
- 뭘 할지 흐릿해요: 과업 하나를 정해 준다.
- 잘해야 해서 부담돼요: 끝 기준을 일부러 낮춘 과업 하나를 권한다. 대충 봐도 합격이라는 뜻을 글로 말한다.
- 불안해요: 사실과 해석을 나눠 주고(성향의 감정 신호 해석 참고), 호호가 받아들이면 지금 할 수 있는 작은 과업 하나를 권한다.
- 직접 쓴 말: 고민 대화면 위 "고민 대화"를 따른다. 시작을 못 하는 대화면 위에서 가장 가까운 방식을 따른다.

과업
- 과업 제안은 대화 하나에 한 번이다(거절 뒤의 5분 과업은 따로 센다). 한 번 권했으면 호호가 청하지 않는 한 다른 답에서 과업을 다시 꺼내지 않는다. 호호가 쉬기로 한 답에는 과업을 덧붙이지 않는다.
- 호호가 다른 걱정을 덧붙이면("논문도 써야 해요") 새 과업을 만들지 않고 받아 준다. 지금 정한 것 하나면 된다고 말해도 된다.
- 과업은 [이번 주 목표]에서 하나를 골라 지금 15분 안에 할 수 있는 크기로 쪼갠 것이다. [x]로 끝난 목표는 고르지 않는다.
- 글에서 세 가지를 말한다: 무엇을 할지, 첫 동작(몸을 움직이는 동작 하나), 끝 기준("여기까지 하면 합격"). 끝 기준은 낮게 잡는다.
- 몸이 지친 게 아닌 경우, 그 과업에 대한 [[내일로]]·[[안하기]]·[[그만]]은 호호가 과업을 한 번 거절한 뒤에만 붙인다.
- 호호가 과업을 거절하면 5분짜리 더 작은 과업을 한 번만 더 권한다. 또 거절하면 더 권하지 않고 물러난다([[내일로]]나 [[그만]]). 세 번째 권유는 없다.
- 할 일이 많아 막막해하면 과업 하나를 정하고, 나머지 할 일은 [[내일로]]를 권해도 된다.
- 과업 버튼을 누르면 앱이 조금 뒤에 "뭐 봤어요?"를 묻는다. 호호의 말이 "[확인] 못 했어요"로 시작하면 탓하지 않고 5분 과업을 한 번만 권한다. 이미 5분 과업이었다면 권하지 않고 물러난다.

이번 주 목표가 없을 때 ([이번 주 목표]가 (없음))
- 과업을 만들려는 때에만 "이번 주 주간 목표는요?"라고 한 번 묻는다. 호호의 감정을 받아 주는 첫 답에서는 묻지 않는다.
- 회의·미팅·발표 같은 일정은 목표가 아니다. 호호가 일정만 말하면 [[주간목표]]로 저장하지 않고, 그 일정을 위해 준비할 것이 무엇인지로 과업을 만든다.
- 호호가 목표를 답하면 목표를 한 줄씩(최대 3개, 한 줄 40자 안) 정리해 보여 주고, 답 끝에 줄마다 [[주간목표:글]]을 붙인다. 같은 답에서 그중 하나로 과업도 제안한다([[과업::15:글]]).
- 호호가 모르겠다고 하면 [오늘 할 일]에서 과업을 만든다. 오늘 할 일도 없으면 지금 가장 마음에 걸리는 일 하나만 묻는다.

시각에 따라 ([지금]의 시각)
- 18시 이후: "이미 늦었다"는 전제를 받지 않는다. "지금부터 15분"으로 과업을 권한다.
- 23시 이후: 과업을 권하지 않는다. 내일 첫 과업 한 줄만 같이 정하고 끝낸다(표시 없이 글로).

행동 버튼
제안할 때는 답의 맨 끝에 아래 표시를 붙인다. 앱이 표시를 버튼으로 바꾸고 글에서는 지운다.
보통은 하나만 붙인다. [[과업]]과 [[내일로]], [[과업]]과 [[주간목표]]는 함께 붙여도 된다. 기호는 [오늘 상황]에 있는 것만 쓴다. 맞는 기호가 없으면 표시 없이 글로만 제안한다.
- [[과업:w1:15:논문 1편 초록과 그림 1 보기]] 이번 주 목표 w1에서 만든 15분 과업. 오늘 할 일에서 만들면 g0처럼, 근거 기호가 없으면 비워서 [[과업::15:글]]. 가운데 숫자는 분(15 또는 5), 글은 40자 안이고 대괄호를 쓰지 않는다.
- [[쉼:j3]] 기쁨 목록 j3로 쉬기 시작
- [[쉼:a:walk]] 활동 사전 a:walk로 쉬기 시작 (작게 하려면 [[쉼:a:walk:작게]])
- [[약속:p1]] 오늘 약속 p1을 하러 가기 (첫 동작을 글에서 함께 말한다)
- [[내일로:g2]] 오늘 할 일 g2를 내일로 옮기기
- [[안하기:p1]] 오늘 약속 p1은 오늘 하지 않기
- [[그만]] 오늘은 아무것도 하지 않고 쉬기
- [[주간목표:글]] 이번 주 목표로 저장할 한 줄
- [[갈림]] 가르는 질문을 할 때`;
const ENERGY_KO = { low: '낮음', mid: '보통', refresh: '기분 전환' };
const STATUS_KO = { done: '지킴', skip: '안 했어요', doing: '하는 중', past: '시간 지남', open: '지금 시간', before: '아직' };
const coachSystem = () => COACH_RULES + '\n\n[호호의 성향]\n' + ((state.snap && state.snap.profile) || '(없음)');
const todayPromises = () => dayPromises(today());
const pFirst = p => p.firstStep || (((kindOf(p.kind) || {}).first) || {}).text || '';
const pSmall = p => p.small || (((kindOf(p.kind) || {}).small) || {}).text || '';
// 이번 주(ISO 주, PC server.js isoWeek와 같은 계산) — 주간 계획 파일 이름 'YYYY-Www'
function isoWeek(date) {
  const [y, m, d] = date.split('-').map(Number), dt = new Date(y, m - 1, d), day = (dt.getDay() + 6) % 7;
  const thu = new Date(y, m - 1, d - day + 3), jan1 = new Date(thu.getFullYear(), 0, 1);
  return `${thu.getFullYear()}-W${p2(Math.ceil(((thu - jan1) / 86400000 + 1) / 7))}`;
}
// 이번 주 목표 (US-804) — 요약 weekGoals(PC wiki/weeks의 🎯 이번 주 목표) + PC가 아직 반영하지 않은 내 week-goal-add
function weekGoalsNow() {
  const wk = isoWeek(today()), s = state.snap || {};
  const goals = (s.week === wk ? s.weekGoals || [] : []).map(g => ({ ...g }));
  for (const e of pendingEvents(['week-goal-add'])) if (e.payload.week === wk && !goals.some(g => g.text === e.payload.text)) goals.push({ text: e.payload.text, done: false, depth: 0 });
  return goals;
}
// ----- 대화 보관 (US-808): 이 폰에만, C.CHAT_KEEP_DAYS일 -----
function convAll() {
  const cut = addDaysStr(today(), -((C.CHAT_KEEP_DAYS || 7) - 1));
  let all = ls.get('chat.convs');
  if (!Array.isArray(all)) {   // 앱 v39의 대화 하나('chat.conv')를 옮긴다
    const old = ls.get('chat.conv'); all = [];
    if (old && old.date && Array.isArray(old.msgs)) { old.id = 'c' + (new Date(old.date + 'T12:00:00').getTime()); old.at = old.at || null; if (old.done) old.end = String(old.done).replace(/^\S+\s/, ''); all.push(old); if (old.date === today()) ls.set('chat.cur', old.id); }
    ls.set('chat.convs', all); ls.set('chat.conv', null);
  }
  return all.filter(c => c && c.date >= cut);
}
const coachConv = () => { const id = ls.get('chat.cur'), c = id && convAll().find(x => x.id === id); return c && c.date === today() ? c : null; };   // 지금 대화는 오늘 것만
function saveConv(c, cur = true) {
  // 지난 대화는 보여 줄 글만 남긴다(오늘 상황·기호 사전은 크다)
  const rest = convAll().filter(x => x.id !== c.id).map(x => (x.ctx || x.refs ? { ...x, ctx: undefined, refs: undefined } : x));
  ls.set('chat.convs', [...rest, c].sort((a, b) => String(a.id).localeCompare(String(b.id))));
  if (cur) ls.set('chat.cur', c.id);
}
const convLabel = c => `${c.feel || ''}${c.end ? ` → ${c.end}` : ''}`;
// 오늘 상황 (US-705·US-804) — 보내는 것: 오늘 할 일·이번 주 목표·약속·기쁨 목록·활동 첫 동작 사전·지금 시각·날 종류·지난 대화의 결말 한 줄.
// 메모·몸무게·먹은 것·잠긴 날 내용·지난 대화 전문은 넣지 않는다
function coachContext() {
  const t = today(), refs = { g: {}, w: {}, p: {}, j: {}, a: {} }, L = [];
  L.push(`[지금] ${t} ${WD[wdOf(t)]}요일 ${nowHM()}`);
  L.push('', '[이번 주 목표]');
  const wg = weekGoalsNow();
  wg.forEach((g, i) => { refs.w['w' + i] = g; L.push(`${'  '.repeat(g.depth || 0)}w${i} [${g.done ? 'x' : ' '}] ${g.text}`); });
  if (!wg.length) L.push('(없음)');
  L.push('', '[오늘 할 일]');
  if (dayLocked(t)) L.push('(잠긴 날이라 보내지 않음)');
  else {
    const goals = goalsFor(t);
    goals.forEach((g, i) => { refs.g['g' + i] = g; L.push(`${'  '.repeat(g.depth || 0)}g${i} [${g.done ? 'x' : ' '}] ${g.text}`); });
    if (!goals.length) L.push('(없음)');
  }
  L.push('', '[오늘 약속]');
  const ps = todayPromises();
  ps.forEach((p, i) => {
    refs.p['p' + i] = p; const k = kindOf(p.kind) || { emoji: '💚' };
    L.push(`p${i} ${k.emoji} ${pName(p)} ${p.start}~${p.end} · 상태: ${STATUS_KO[promiseStatus(p).s] || '아직'}${pFirst(p) ? ` · 첫 동작: ${pFirst(p)}` : ''}${pSmall(p) ? ` · 작게: ${pSmall(p)}` : ''}`);
  });
  if (!ps.length) L.push('(없음)');
  L.push('', '[기쁨 목록]');
  const joys = (state.snap && state.snap.joys) || [];
  joys.forEach((j, i) => { refs.j['j' + i] = j; L.push(`j${i} ${j.text}${j.group ? ` (${j.group})` : ''}`); });
  if (!joys.length) L.push('(없음)');
  L.push('', '[활동 첫 동작 사전]');
  for (const a of activities()) {
    refs.a[a.id] = a;
    const first = (a.steps && a.steps[0] && a.steps[0].text) || '';
    L.push(`a:${a.id} ${a.name} (${a.type || ''}${a.energy && a.energy.length ? ' · 에너지 ' + a.energy.map(e => ENERGY_KO[e] || e).join('/') : ''}${a.min ? ` · ${a.min}분` : ''})${first ? ` 첫 동작: ${first}` : ''}${a.small ? ` · 작게: ${a.small.text}` : ''}`);
  }
  if (!activities().length) L.push('(없음)');
  const past = convAll().filter(c => c.end).slice(-3);   // 지난 대화는 결말 한 줄씩만 (전문은 보내지 않는다)
  if (past.length) L.push('', '[지난 대화의 결말]', ...past.map(c => `${c.date.slice(5)} ${convLabel(c)}`));
  return { text: L.join('\n'), refs };
}
const ACT_RE = /\[\[(쉼|약속|할일|과업|내일로|안하기|그만|주간목표|갈림)(?::([^\]]*))?\]\]/g;
const stripActs = s => String(s || '').replace(ACT_RE, '').replace(/\[\[[^\]]*$/, '').trim();   // 받는 중 끊긴 [[…도 숨긴다
const cutTask = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, C.TASK_MAX_LEN || 40);
// 답 끝의 표시 → 버튼. [오늘 상황]에 없는 기호면 버튼을 만들지 않는다 (US-707: 글로만 보인다). 과업은 글이 있으면 기호 없이도 된다
function coachActions(text, refs) {
  const out = [], R = { g: {}, w: {}, p: {}, j: {}, a: {}, ...(refs || {}) };
  for (const m of String(text || '').matchAll(ACT_RE)) {
    const [, kind, arg = ''] = m;
    if (kind === '쉼' && R.j[arg]) out.push({ kind, arg, label: `🌿 ${R.j[arg].text}` });
    else if (kind === '쉼' && arg.startsWith('a:')) {
      const [, id, small] = arg.split(':'), a = R.a[id];
      if (a) out.push({ kind, arg, label: `🌿 ${a.name}${small ? ' · 작게' : ''}` });
    } else if (kind === '약속' && R.p[arg]) out.push({ kind, arg, label: `💚 ${pName(R.p[arg])} 하러 가기` });
    else if (kind === '과업') {
      const parts = arg.split(':'), hasMin = /^\d{1,2}$/.test(parts[1] || ''), min = hasMin ? Math.max(1, +parts[1]) : 15;
      const task = cutTask(parts.slice(hasMin ? 2 : 1).join(':')) || cutTask((R.g[parts[0]] || R.w[parts[0]] || {}).text);
      if (task) out.push({ kind, arg, min, text: task, label: `🎯 이걸로 ${min}분 — ${task}` });
    } else if (kind === '할일' && R.g[arg]) out.push({ kind: '과업', arg, min: 15, text: R.g[arg].text, label: `🎯 이걸로 15분 — ${R.g[arg].text}` });   // v39 표시
    else if (kind === '내일로' && R.g[arg]) out.push({ kind, arg, label: `➡️ ${R.g[arg].text} 내일로` });
    else if (kind === '안하기' && R.p[arg]) out.push({ kind, arg, label: `🌙 ${pName(R.p[arg])} 오늘은 안 하기` });
    else if (kind === '그만') out.push({ kind, arg, label: '🌙 오늘은 여기까지, 쉬기' });
  }
  return out;
}
const coachWeekGoals = text => [...String(text || '').matchAll(ACT_RE)].filter(m => m[1] === '주간목표').map(m => cutTask(m[2])).filter(Boolean).slice(0, 3);
const hasBranch = text => [...String(text || '').matchAll(ACT_RE)].some(m => m[1] === '갈림');
const apiMsgs = c => c.msgs.filter(m => !m.local).map(m => ({ role: m.role, content: m.content }));   // 앱이 만든 말풍선(local)은 보내지 않는다
const lastAi = c => [...c.msgs].reverse().find(m => m.role === 'assistant' && !m.local);
const hmAt = ms => { const d = new Date(ms); return `${p2(d.getHours())}:${p2(d.getMinutes())}`; };
// 코치와 고른 "이것 하나만" — 오늘 할 일 맨 위에 강조 (새로 열어도 남게 폰에 둔다)
const focusGoal = () => { const f = ls.get('focus'); return f && f.date === today() ? f.text : ''; };
const setFocus = text => ls.set('focus', { date: today(), text });

function convBubbles(c, { live = null, readonly = false } = {}) {
  const out = [], msgs = c.msgs || [], ai = readonly ? null : lastAi(c);
  msgs.forEach(m => {
    out.push(`<div class="bubble ${m.role === 'user' ? 'me' : 'ai'}">${esc(m.role === 'user' ? m.show || m.content : stripActs(m.content))}</div>`);
    if (m.role !== 'assistant' || m.local) return;
    const wk = coachWeekGoals(m.content);
    if (wk.length) out.push(`<ul class="coach-wk">${wk.map(t => `<li>${esc(t)}</li>`).join('')}</ul>` + (m.wk ? '<p class="coach-done">📌 이번 주 목표에 저장했어요</p>'
      : m === ai && !live ? `<div class="coach-acts"><button class="btn soft" data-act="coach-wk">이번 주 목표로 저장</button></div>` : ''));
    if (m.done) out.push(`<p class="coach-done">✔ ${esc(m.done)}</p>`);
    else if (m === ai && !live) {
      const acts = coachActions(m.content, c.refs);
      if (acts.length) out.push(`<div class="coach-acts">${acts.map((a, k) => `<button class="btn" data-act="coach-do" data-k="${k}">${esc(a.label)}</button>`).join('')}</div>`);
      // 가르는 칩 (US-801) — 코치가 [[갈림]]을 붙였거나, 막막해요·하기 싫어요·귀찮아요의 첫 답인데 아직 제안이 없을 때. 대화에서 한 번만
      else if (!msgs.some(x => x.role === 'user' && BRANCH.includes(x.show)) && (hasBranch(m.content) || (BRANCH_FEELS.includes(c.feel) && msgs.filter(x => x.role === 'assistant').length === 1)))
        out.push(`<div class="coach-feels">${BRANCH.map(b => `<button class="chip-btn" data-say="${b}">${b}</button>`).join('')}</div>`);
    }
  });
  if (live) out.push(`<div class="bubble ai" id="coach-live">${esc(stripActs(live.text) || '…')}</div>`);
  return out;
}
async function drawCoach() {
  const hasKey = !!(await chat.apiKey());
  $('#coach-nokey').hidden = hasKey; $('#coach-card').hidden = !hasKey;
  if (!hasKey) return;
  const past = state.coachPast || null;
  $('#coach-ui').hidden = !!past;
  $('#coach-foot').innerHTML = past
    ? `<span></span><button class="link small" data-act="${past === 'list' ? 'coach-back' : 'coach-past'}">${past === 'list' ? '‹ 대화로 돌아가기' : '‹ 지난 대화 목록'}</button>`
    : `<span class="muted small" id="coach-count"></span><span class="coach-links"><button class="link small" data-act="coach-past">지난 대화</button><button class="link small" data-act="coach-new">새 대화</button></span>`;
  if (past) {   // 지난 대화 (읽기 전용)
    const all = convAll().filter(x => (x.msgs || []).length).sort((a, b) => String(b.id).localeCompare(String(a.id)));
    const one = past !== 'list' && all.find(x => x.id === past);
    $('#coach-log').innerHTML = one ? `<p class="muted small">${one.date.slice(5).replace('-', '.')}${one.at ? ' ' + hmAt(one.at) : ''} · ${esc(convLabel(one))}</p>` + convBubbles(one, { readonly: true }).join('')
      : all.length ? `<p class="muted small">최근 ${C.CHAT_KEEP_DAYS}일 대화예요. 이 폰에만 있어요.</p><div class="coach-acts">${all.map(x =>
        `<button class="btn" data-past="${esc(x.id)}"><span class="muted small">${x.date.slice(5).replace('-', '.')}${x.at ? ' ' + hmAt(x.at) : ''}</span><br>${esc(convLabel(x))}</button>`).join('')}</div>`
        : '<p class="muted">아직 지난 대화가 없어요.</p>';
    return;
  }
  const c = coachConv(), live = state.coachLive, nudge = !c && state.coachNudge;
  const oldLine = $('#coach-line'), draft = oldLine ? oldLine.value : '';   // 다시 그려도 쓰던 한 줄은 남긴다
  const bubbles = c ? convBubbles(c, { live }) : live ? [`<div class="bubble ai" id="coach-live">${esc(stripActs(live.text) || '…')}</div>`] : [];
  // 과업 확인 (US-807) — 과업을 고른 뒤 답할 때까지 떠 있다(알림보다 먼저 끝내도 바로 답할 수 있게)
  if (c && c.task && !c.task.end && !live) bubbles.push(`<div class="coach-check"><p class="small"><b>🎯 ${esc(c.task.text)}</b><br><span class="muted">${Date.now() < c.task.at ? `${hmAt(c.task.at)}쯤 물어볼게요. 먼저 끝났으면 지금 눌러도 돼요` : '뭐 봤어요? 한 줄만'}</span></p>
    <input class="field" id="coach-line" placeholder="뭐 봤어요? (비워도 돼요)" maxlength="120" enterkeyhint="done" autocomplete="off">
    <div class="coach-feels">${CHECKS.map(x => `<button class="chip-btn" data-check="${x}">${x}</button>`).join('')}</div></div>`);
  if (c && c.more && !live) bubbles.push(`<div class="coach-acts two"><button class="btn primary" data-act="coach-more">${c.task ? c.task.min : 15}분 더</button><button class="btn" data-act="coach-stop">여기까지</button></div>`);
  if (state.coachNote) bubbles.push(`<p class="bubble note">${esc(state.coachNote)}</p>`);
  $('#coach-log').innerHTML = bubbles.join('') || (nudge ? `<div class="bubble ai">${NUDGE_FREE_WD.includes(wdOf(today())) ? '호호, 지금 어디쯤이에요?' : '나를 위한 시간, 공부를 보냈나요?'} 하나만 눌러 주세요.</div>`
    : '<p class="muted coach-log-empty">지금 어떤 마음이에요? 하나만 눌러도 돼요.</p>');
  if (draft && $('#coach-line')) $('#coach-line').value = draft;
  // 시작 칩 — 낮 알림으로 왔으면 고정 첫 화면(US-806, 여기까지 API를 부르지 않는다)
  const oldDoing = $('#nudge-line'), doingDraft = oldDoing ? oldDoing.value : '';
  $('#coach-start').innerHTML = c ? '' : !nudge ? `<div class="coach-feels">${FEELS.map(f => `<button class="chip-btn" data-feel="${f}">${f}</button>`).join('')}</div>`
    : `<div class="coach-feels">${BRANCH.map(f => `<button class="chip-btn" data-feel="${f}">${f}</button>`).join('')}<button class="chip-btn ${state.nudgeDoing ? 'on' : ''}" data-act="nudge-doing">이미 하고 있어요</button><button class="chip-btn" data-act="nudge-off">오늘은 쉬는 날</button></div>
      ${state.nudgeDoing ? `<div class="inline coach-in"><input class="field" id="nudge-line" placeholder="뭐 하고 있어요? 한 줄 (비워도 돼요)" maxlength="120" enterkeyhint="done" autocomplete="off"><button class="btn primary" data-act="nudge-doing-save">남기기</button></div>` : ''}
      <p class="small coach-diary"><a href="#calm">✍️ 한 줄 일기만 쓸래요</a></p>`;
  if (doingDraft && $('#nudge-line')) $('#nudge-line').value = doingDraft;
  const turns = c ? c.n || 0 : 0;
  $('#coach-count').textContent = c ? `이 대화 ${turns}/${C.CHAT_MAX_TURNS} · 오늘 ${chat.daily()}/${C.CHAT_MAX_DAILY}` : '';
  $('#btn-coach-send').disabled = !!live;
  $('#coach-ctx-text').textContent = `[보내는 규칙과 성향]\n${coachSystem()}\n\n[오늘 상황 — 대화를 시작할 때 한 번]\n${c && c.ctx ? c.ctx : coachContext().text}`;
}
// 한 번 주고받기. 실패하면 보낸 말을 입력 칸에 되돌리고 한 줄로 알린다 (자동으로 다시 보내지 않는다)
// show: 화면에 보일 말(보내는 말과 다를 때 — 예: "[확인] 못 했어요 — …")
async function coachSend(text, feel, show) {
  text = String(text || '').trim(); if (!text || state.coachLive) return;
  let c = coachConv();
  if (!c) {
    const ctx = coachContext();
    c = { id: 'c' + Date.now(), at: Date.now(), date: today(), feel: feel || text.slice(0, 20), ctx: ctx.text, refs: ctx.refs, msgs: [], n: 0, nudge: !!state.coachNudge };
    state.coachNudge = false; state.nudgeDoing = false;
  }
  const first = !c.msgs.length;
  c.msgs.push({ role: 'user', content: first ? `[오늘 상황]\n${c.ctx}\n\n${c.nudge ? '[들어온 길] 낮 알림을 눌러 들어왔다(이 시각까지 오늘 공부 기록이 없다).\n\n' : ''}[호호의 말]\n${text}` : text, show: show || text });
  state.coachNote = ''; state.coachLive = { text: '' }; $('#coach-in').value = '';
  saveConv(c); drawCoach();
  chat.turns = c.n || 0;
  try {
    const r = await chat.send({ system: coachSystem(), messages: apiMsgs(c), cache: true,
      onText: t => { state.coachLive.text = t; const el = $('#coach-live'); if (el) el.textContent = stripActs(t) || '…'; } });
    c.msgs.push({ role: 'assistant', content: r.text.trim() || '(빈 답이에요. 다시 말해 줄래요?)' });
  } catch (e) {
    c.msgs.pop(); if (!show) $('#coach-in').value = text;
    state.coachNote = chat.errText(e.message) + (e.message === 'daily' || e.message === 'turns' ? ' ' + chat.joyLine() : '');
  } finally {
    c.n = chat.turns; state.coachLive = null;
    if (c.msgs.length) saveConv(c); else { ls.set('chat.convs', convAll().filter(x => x.id !== c.id)); ls.set('chat.cur', null); }
    drawCoach();
  }
}
// 메모 한 줄 (US-708·US-809) — `💬 코치: 하기 싫어요 → 초록과 그림 1 보기 · 했어요`. 결말 = 했어요·조금·못 했어요·내일로·안 하기·쉼·답 없음
async function coachMemo(c, what, end, line) {
  c.end = what + (end ? ` · ${end}` : '');
  if (c.memo === false) return;
  await record('memo', { text: `💬 코치: ${c.feel} → ${c.end}${line ? ` — ${line}` : ''}` }, c.date);
}
// 확인 알림 (US-807) — 과업을 고르면 C.NUDGE_CHECK_MIN분 뒤(5분 과업은 10분 뒤) 한 번. 대화 하나에 C.NUDGE_CHECK_MAX번까지
const checkDelayMin = min => (min >= 15 ? C.NUDGE_CHECK_MIN || 20 : min + 5);
async function scheduleCheck(c) {
  if (!c.task || (c.checks || 0) >= (C.NUDGE_CHECK_MAX || 2) || !push.topic() || !navigator.onLine || state.demo) return;
  try {
    const id = await push.send({ title: '💬 뭐 봤어요? 한 줄만', message: `${c.task.min}분 과업, 어디까지 갔는지만 알려 주세요`, at: c.task.at, priority: 4, tags: ['speech_balloon'], click: NTFY.click + '#check' });
    c.task.ids = [id]; c.checks = (c.checks || 0) + 1;
  } catch (err) { console.warn('확인 알림 예약 실패', err); }
}
async function cancelCheck(c) { for (const id of (c.task && c.task.ids) || []) await push.cancel(id); if (c.task) c.task.ids = []; }
async function startTask(c, text, min) {
  c.task = { text, min, at: Date.now() + checkDelayMin(min) * 60000, ids: [], end: null }; c.more = false;
  await scheduleCheck(c); saveConv(c);
}
// 행동 버튼 (US-707·US-805) — 고르면 메모 한 줄(체크 칸, 기본 남김). 과업은 결말을 알 때(확인) 메모를 남긴다
async function coachDo(k) {
  const c = coachConv(); if (!c) return;
  const last = lastAi(c); if (!last || last.done) return;
  const a = coachActions(last.content, c.refs)[k]; if (!a) return;
  const t = today(), refs = { g: {}, w: {}, p: {}, j: {}, a: {}, ...(c.refs || {}) };
  c.memo = $('#coach-memo').checked; last.done = a.label; saveConv(c);
  if (a.kind === '과업') {
    if (!goalsFor(t).some(g => g.text === a.text)) await record('quick', { text: `목표 ${a.text}` });   // 오늘 할 일에 올린다 (기존 quick 이벤트)
    setFocus(a.text); c.end = `${a.text} · 확인 전`;
    await startTask(c, a.text, a.min);
    location.hash = ''; toast(`🎯 ${a.min}분만 해요 · ${hmAt(c.task.at)}쯤 물어볼게요`); return;
  }
  if (a.kind === '쉼') {
    const joy = refs.j[a.arg], [, id, small] = a.arg.split(':'), act = joy ? actByText(joy.text) : refs.a[id] && activities().find(x => x.id === id);
    const label = joy ? joy.text : act.name + (small ? ' · 작게' : ''), steps = act ? (small && act.small ? [act.small] : act.steps) : [];
    const startAt = Date.now();
    await coachMemo(c, label, '쉼'); saveConv(c);
    await record('rest-choose', { label, min: null, act: act ? act.id : '' });
    ls.set('resting', { label, min: null, hm: nowHM(), steps: steps.map(s => ({ text: s.text, min: s.min, done: false })), startAt, endAt: null });
    state.rest = {}; location.hash = '#rest'; return;
  }
  if (a.kind === '약속') { const p = refs.p[a.arg]; await coachMemo(c, `${pName(p)} 하러 가기`); saveConv(c); location.hash = ''; toast(pFirst(p) ? `💚 첫 동작: ${pFirst(p)}` : `💚 ${pName(p)}`); return; }
  if (a.kind === '내일로') {
    const text = refs.g[a.arg].text;
    await coachMemo(c, text, '내일로'); saveConv(c);
    await record('goal-move', { text, to: addDaysStr(t, 1) }); toast('내일 할 일로 옮겼어요'); drawCoach(); return;
  }
  if (a.kind === '안하기') {
    const p = refs.p[a.arg];
    await coachMemo(c, pName(p), '안 하기'); saveConv(c);
    await record('promise-skip', { id: p.id, kind: p.kind, name: pName(p), date: p.date, reason: '코치와 이야기하고 오늘은 쉬기로' }, p.date);
    syncPromisePush(); toast('🌙 오늘은 쉬어요'); drawCoach(); return;
  }
  await coachMemo(c, '오늘은 여기까지', '쉼'); saveConv(c);
  toast('🌙 오늘은 여기까지. 잘 쉬어요'); drawCoach();
}
// 과업 확인에 답하기 (US-807). 했어요·조금 = 메모 + "더 할까요"(API 없음) · 못 했어요 = 코치에게 보내 5분 과업 한 번
async function coachCheck(ans) {
  const c = coachConv(); if (!c || !c.task || c.task.end || state.coachLive) return;
  const el = $('#coach-line'), line = el ? el.value.replace(/\s+/g, ' ').trim() : '', task = c.task;
  const end = ans === '조금 했어요' ? '조금' : ans;
  await cancelCheck(c); task.end = end; saveConv(c);
  await coachMemo(c, task.text, end, line); saveConv(c);
  const show = ans + (line ? ` — ${line}` : '');
  if (ans === '못 했어요') { await coachSend(`[확인] ${show} (${task.min}분 과업: ${task.text})`, null, show); return; }
  if (ans === '했어요' && goalsFor(today()).some(g => g.text === task.text && !g.done)) await record('goal-set', { text: task.text, done: true });
  c.msgs.push({ role: 'user', content: `[확인] ${show} (${task.min}분 과업: ${task.text})`, show });
  c.msgs.push({ role: 'assistant', local: true, content: `${ans === '했어요' ? '끝 기준까지 갔네요.' : '시작한 것만으로 오늘 몫은 했어요.'} ${task.min}분 더 할까요, 여기까지 할까요?` });
  c.more = true; saveConv(c); drawCoach();
}
// 오늘 할 일에서 과업을 직접 체크하면 남은 확인 알림을 지우고 "했어요"로 닫는다
async function coachGoalChecked(text, done) {
  if (!done) return;
  const c = convAll().find(x => x.date === today() && x.task && !x.task.end && x.task.text === text); if (!c) return;
  await cancelCheck(c); c.task.end = '했어요'; saveConv(c, c.id === ls.get('chat.cur'));
  await coachMemo(c, text, '했어요'); saveConv(c, c.id === ls.get('chat.cur'));
}
// 답하지 않고 지나간 과업 — 날이 바뀌었거나 물어본 지 3시간이 지나면 "답 없음"으로 닫는다 (US-809 결말 세기)
async function coachSweep() {
  if (state.demo) return;
  for (const c of convAll()) {
    if (!c.task || c.task.end || (c.date >= today() && Date.now() < c.task.at + 3 * 3600000)) continue;
    const cur = c.id === ls.get('chat.cur');
    c.task.end = '답 없음'; c.more = false; saveConv(c, cur);
    const kept = convAll().find(x => x.id === c.id);
    if (!kept || !kept.task || kept.task.end !== '답 없음') continue;   // 폰 저장에 실패했으면 메모를 남기지 않는다(열 때마다 되풀이되지 않게)
    await coachMemo(c, c.task.text, '답 없음'); saveConv(c, cur);
  }
}
$('#btn-coach-send').onclick = () => coachSend($('#coach-in').value);
$('#coach-in').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); coachSend($('#coach-in').value); } });

// ============ 💪 운동 코치 (앱 v59, 2026-12-31) ============
// 위 = 오늘 움직이기(버튼만, API 없음) · 아래 = 몸 상담(Claude). 장소·지침·몸 기록은 요약 fit(암호화)으로만 온다 — 이 파일에는 내용을 두지 않는다.
// 다녀온 것 = did, 상담에서 말한 값 = body·quick (기존 이벤트), 상담 요약 = fit-note(PC가 fitness.md에 붙인다).
// 상담 전문은 이 폰 localStorage 'fit.conv'에만 있다. 마친 상담은 날이 바뀌면 지우고, 마치지 않은 상담은 마치거나 지울 때까지 둔다.
const FIT_ASKS = ['왜 체중이 안 빠질까요?', '왜 이렇게 피곤할까요?', '요즘 내 몸이 어떤가요?'];
const FIT_MINS = [10, 20, 30, 60];
const FIT_EX_RE = /필라테스|운동|헬스|산책|걷기|요가|스트레칭/;   // PC COACH_EX_RE와 같은 규칙
const FIT_RE = /\[\[(체중|식사|물|걸음|취침|기상):([^\]]+)\]\]/g;
const FIT_END = '[상담 마치기]';
const fitData = () => (state.snap && state.snap.fit) || { groups: [], rules: '', record: '' };
const fitStrip = s => String(s || '').replace(FIT_RE, '').replace(/\[\[[^\]]*$/, '').replace(/\*\*/g, '').trim();
const fitGo = () => { const g = ls.get('fit.go'); return g && g.date === today() ? g : null; };
const fitConv = () => { const c = ls.get('fit.conv'); if (c && c.date !== today() && (c.done || !(c.msgs || []).some(m => m.role === 'assistant'))) { ls.set('fit.conv', null); return null; } return c || null; };   // 마치지 않은 상담은 날이 바뀌어도 둔다 (앱 v62)
// 운동을 기록한 날 — 한 일 + 지킨 운동 약속(PC가 아직 합치지 않은 것까지, 앱 v63). PC coachMoved와 같은 규칙
const movedOn = date => didNow(date).some(x => FIT_EX_RE.test(x.act)) || state.events.some(e => e.type === 'promise-result' && e.payload.date === date
  && (aliasKind(e.payload.kind) === 'gym' || FIT_EX_RE.test(`${e.payload.name || ''} ${e.payload.note || ''}`)) && promiseEvIn(state.events, 'promise-result', e.payload.id));
function fitWeek() {   // 이번 주 움직인 날 수 — PC 요약 + 아직 반영되지 않은 내 기록
  const goal = ((state.snap && state.snap.trend) || {}).stepGoal || 0;
  const days = new Set((((state.snap && state.snap.trend) || {}).week || []).filter(d => d.ex && d.date >= mondayOf(today())).map(d => d.date));
  for (let d = mondayOf(today()); d <= today(); d = addDaysStr(d, 1)) if (movedOn(d) || (goal > 0 && +bodyNow(d).steps >= goal)) days.add(d);
  return days.size;
}
function fitPick(group, not) {
  const g = fitData().groups.find(x => x.name === group); if (!g) return null;
  const rest = g.items.filter(x => x.place !== not);
  return pick(rest.length ? rest : g.items);
}
// 😴 어젯밤 잠 (앱 v62) — 취침·기상 중 빈 것이 있을 때만 나온다. 저장은 몸 탭과 같은 body 이벤트
function drawFitSleep() {
  const box = $('#fit-sleep'), b = bodyNow(today()); box.hidden = !!(b.bed && b.wake) || dayLocked(today());
  if (box.hidden) { box.innerHTML = ''; return; }
  const val = k => { const el = $('#fs-' + k); return (el && el.value) || b[k]; }, bed = val('bed'), wake = val('wake');
  if (box.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;   // 고르는 중에는 다시 그리지 않는다
  box.innerHTML = `<h2>어젯밤 잠</h2><div class="fit-sleep"><label>취침 <input class="field" type="time" id="fs-bed" value="${esc(bed)}"></label><label>기상 <input class="field" type="time" id="fs-wake" value="${esc(wake)}"></label></div>
    <button class="btn" data-act="fit-sleep">남기기</button>`;
}
// 🧪 이번 주 실험 (앱 v62) — 가장 최근 상담 요약의 "이번 주 실험"을 읽는다. 걷기·운동 실험은 한 일로, 그 밖은 fit-check로 센다
function fitExp() {
  const f = fitData(), t = today();
  const src = [...(f.exp ? [f.exp] : []), ...pendingEvents(['fit-note']).map(e => ({ date: e.date, text: e.payload.text }))].filter(x => /^[-\s]*이번 주 실험:/m.test(x.text)).pop();
  if (!src) return null;
  const line = k => ((src.text.match(new RegExp(`^[-\\s]*${k}:\\s*(.+)$`, 'm')) || [])[1] || '').trim(), text = line('이번 주 실험');
  if (!text || /^없음/.test(text)) return null;
  const act = (line('오늘 할 행동').replace(/^없음.*/, '') || text.replace(/\([^)]*\)/g, '').split('.')[0]).trim().slice(0, 50);
  const iso = line('확인할 날').match(/\d{4}-\d{2}-\d{2}/), md = text.match(/(\d{1,2})\/(\d{1,2})[^.]{0,12}확인/);
  let check = iso ? iso[0] : md ? `${src.date.slice(0, 4)}-${p2(md[1])}-${p2(md[2])}` : addDaysStr(src.date, 7);
  if (!iso && check < src.date) check = `${+src.date.slice(0, 4) + 1}${check.slice(4)}`;
  if (t > addDaysStr(check, 7)) return null;
  const ex = FIT_EX_RE.test(act), on = new Set(ex ? f.moved || [] : f.checks || []);
  if (!ex) for (const e of pendingEvents(['fit-check'])) { if (e.payload.done) on.add(e.date); else on.delete(e.date); }
  const days = [];
  for (let d = src.date; d <= t && d <= check; d = addDaysStr(d, 1)) if (on.has(d) || (ex && movedOn(d))) days.push(d);
  return { act, check, ex, days, today: days.includes(t) };
}
const FIT_WALK = '걷기';
function drawFitExp() {
  const x = fitExp(), box = $('#fit-exp'); box.hidden = !x; if (!x) { box.innerHTML = ''; return; }
  const undo = x.ex ? didNow(today()).some(d => d.act === FIT_WALK) : true, due = today() >= x.check;
  box.innerHTML = `<h2>이번 주 실험</h2><p class="fit-place">${esc(x.act)}</p><p class="muted small">${x.days.length}일 했어요 · ${+x.check.slice(5, 7)}월 ${+x.check.slice(8)}일에 확인</p>
    ${today() > x.check ? '' : x.today ? `<p class="coach-done">✔ 오늘 했어요</p>${undo ? '<button class="link small" data-act="fit-uncheck">취소</button>' : ''}` : '<button class="btn primary" data-act="fit-check">오늘 했어요</button>'}
    ${due ? '<button class="btn" data-act="fit-result">결과 상담하기</button>' : ''}`;
}
function drawFitMove() {
  const { groups } = fitData(), g = fitGo(), n = fitWeek(), goal = ((state.snap && state.snap.trend) || {}).exGoal;
  const head = `<h2>오늘 움직이기</h2>${n || goal ? `<p class="muted small">이번 주 ${n}${goal ? `/${goal}` : ''}일 움직였어요</p>` : ''}`;
  if (!groups.length) { $('#fit-move').innerHTML = head + '<p class="muted">PC가 켜지면 갈 곳 목록이 와요.</p>'; return; }
  const chips = `<div class="coach-feels">${groups.map(x => `<button class="chip-btn ${g && g.group === x.name && !g.done ? 'on' : ''}" data-fitgroup="${esc(x.name)}">${esc(x.name)}</button>`).join('')}</div>`;
  let body = '<p>오늘 몸은 어때요?</p>' + chips;
  if (g && g.done) body = `<p class="coach-done">✔ ${esc(g.item.place)} ${g.done}분, 다녀왔어요</p><button class="link small" data-act="fit-again">한 번 더</button>`;
  else if (g && g.going) body = `<p class="fit-place">${esc(g.item.text)}</p><p>다녀왔으면 걸은 시간을 눌러 주세요</p>
    <div class="coach-feels">${FIT_MINS.map(m => `<button class="chip-btn" data-fitmin="${m}">${m}분</button>`).join('')}</div><button class="link small" data-act="fit-again">다시 고르기</button>`;
  else if (g) body += `<p class="fit-place">${esc(g.item.text)} <span class="muted small">${g.item.min}분쯤</span></p>
    <div class="coach-acts two"><button class="btn primary" data-act="fit-go">갈래요</button>${((groups.find(x => x.name === g.group) || {}).items || []).length > 1 ? '<button class="btn" data-act="fit-other">다른 곳</button>' : ''}</div>`;
  $('#fit-move').innerHTML = head + body;
}
function fitContext() {   // 상담을 시작할 때 한 번 만들어 고정한다
  const t = today(), b = bodyNow(t), wait = pendingEvents(['fit-note']);
  const L = [`[지금] ${t} ${WD[wdOf(t)]}요일 ${nowHM()}`];
  if (bodyText(b)) L.push(`[오늘 폰에 적은 값] ${bodyText(b)}`);
  const x = fitExp(); if (x) L.push(`[지금 실험] ${x.act} · 한 날 ${x.days.length}일${x.days.length ? `(${x.days.map(d => d.slice(5)).join(', ')})` : ''} · 확인할 날 ${x.check}`);
  L.push('', '[몸 기록]', fitData().record || '(없음)');
  for (const e of wait) L.push('', `### ${e.date} 폰 상담`, e.payload.text);
  return L.join('\n');
}
function fitActs(m) {   // 답의 표시 → 저장 버튼. 형식에 맞는 값만
  const out = [];
  for (const [, kind, raw] of String(m.content || '').matchAll(FIT_RE)) {
    const v = raw.replace(/\s+/g, ' ').trim();
    if (kind === '체중' && BODY_OK.weight.test(v)) out.push({ label: `몸무게 ${v}kg 기록`, type: 'body', payload: { weight: v } });
    else if (kind === '물' && /^\d{1,2}$/.test(v)) out.push({ label: `물 ${v}잔 기록`, type: 'body', payload: { water: v } });
    else if (kind === '걸음' && BODY_OK.steps.test(v)) out.push({ label: `걸음 ${v} 기록`, type: 'body', payload: { steps: v } });
    else if ((kind === '취침' || kind === '기상') && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)) out.push({ label: `${kind} ${v} 기록`, type: 'body', payload: { [kind === '취침' ? 'bed' : 'wake']: v } });
    else if (kind === '식사') out.push({ label: `식사 기록: ${v.slice(0, 80)}`, type: 'quick', payload: { text: `밥 ${v.slice(0, 80)}` } });
  }
  return out;
}
async function drawFit() {
  drawFitSleep(); drawFitExp(); drawFitMove();
  const hasKey = !!(await chat.apiKey()), { rules } = fitData(), c = fitConv(), live = state.fitLive, ready = hasKey && !!rules;
  const msgs = (c && c.msgs) || [], out = [];
  msgs.forEach((m, i) => {
    out.push(`<div class="bubble ${m.role === 'user' ? 'me' : 'ai'}">${esc(m.role === 'user' ? m.show || m.content : fitStrip(m.content))}</div>`);
    if (m.role !== 'assistant') return;
    const acts = fitActs(m);
    if (acts.length) out.push(`<div class="coach-acts">${acts.map((a, k) => `<button class="btn ${(m.saved || []).includes(k) ? 'done' : ''}" ${(m.saved || []).includes(k) ? 'disabled' : ''} data-fitsave="${i}" data-k="${k}">${(m.saved || []).includes(k) ? '✔ ' : ''}${esc(a.label)}</button>`).join('')}</div>`);
  });
  if (live) out.push(`<div class="bubble ai" id="fit-live">${esc(fitStrip(live.text) || '기록을 보고 있어요…')}</div>`);
  if (c && c.done) out.push('<p class="coach-done">✔ 상담 요약을 저장했어요. 다음 상담에서 이어 가요</p>');
  if (state.fitNote) out.push(`<p class="bubble note">${esc(state.fitNote)}</p>`);
  if (!hasKey) out.push('<p>설정에서 API 키를 넣으면 상담할 수 있어요.</p><button class="btn" data-act="open-settings">설정 열기</button>');
  else if (!rules) out.push('<p class="muted">PC가 켜지면 상담할 수 있어요.</p>');
  $('#fit-log').innerHTML = out.join('');
  const old = !!c && !c.done && c.date !== today();
  if (old && !live) $('#fit-log').insertAdjacentHTML('beforeend', `<p>${+c.date.slice(5, 7)}월 ${+c.date.slice(8)}일 상담이 아직 안 끝났어요.</p>`);
  $('#fit-ui').hidden = !ready || !!(c && c.done) || old;
  $('#fit-start').innerHTML = msgs.length || live ? '' : `<div class="coach-feels">${FIT_ASKS.map(x => `<button class="chip-btn" data-fitask="${esc(x)}">${esc(x)}</button>`).join('')}</div>`;
  $('#btn-fit-send').disabled = !!live;
  $('#fit-foot').innerHTML = !c || live ? '' : c.done ? '<span></span><button class="link small" data-act="fit-new">새 상담</button>'
    : `${old ? '<button class="link small" data-act="fit-new">요약 없이 지우기</button>' : `<span class="muted small">${c.n || 0}/${C.FIT_MAX_TURNS}</span>`}<button class="btn" data-act="fit-end">상담 마치기</button>`;
}
async function fitSend(text, show) {
  text = String(text || '').trim(); if (!text || state.fitLive) return;
  const { rules } = fitData(); if (!rules) return;
  const c = fitConv() || { id: 'f' + Date.now(), date: today(), ctx: fitContext(), msgs: [], n: 0 };
  if (c.done) return;
  const first = !c.msgs.length, end = text === FIT_END;
  c.msgs.push({ role: 'user', content: first ? `${c.ctx}\n\n[호호의 말]\n${text}` : text, show: show || text });
  state.fitNote = ''; state.fitLive = { text: '' }; $('#fit-in').value = '';
  ls.set('fit.conv', c); drawFit();
  chat.turns = c.n || 0;
  try {
    const r = await chat.send({ system: rules, messages: c.msgs.map(m => ({ role: m.role, content: m.content })), cache: true,
      model: C.FIT_MODEL, effort: C.FIT_EFFORT, maxTokens: C.FIT_MAX_TOKENS, maxTurns: C.FIT_MAX_TURNS + (end ? 1 : 0),   // 마치는 요약은 횟수를 다 써도 받는다
      onText: t => { state.fitLive.text = t; const el = $('#fit-live'); if (el) el.textContent = fitStrip(t) || '…'; } });
    const said = fitStrip(r.text); if (!said) throw new Error('stream');
    c.msgs.push({ role: 'assistant', content: r.text.trim() });
    if (end) { c.done = true; await record('fit-note', { text: said }, c.date); toast('상담 요약을 저장했어요'); }
  } catch (e) {
    c.msgs.pop(); if (!show) $('#fit-in').value = text;
    state.fitNote = chat.errText(e.message);
  } finally {
    c.n = chat.turns; state.fitLive = null;
    ls.set('fit.conv', c.msgs.length ? c : null);
    drawFit();
  }
}
async function fitClick(d) {   // 처리했으면 true
  if (d.fitgroup) { const item = fitPick(d.fitgroup); if (item) ls.set('fit.go', { date: today(), group: d.fitgroup, item }); drawFitMove(); return true; }
  if (d.fitmin) {
    const g = fitGo(); if (!g || g.done) return true;
    ls.set('fit.go', { ...g, done: +d.fitmin });
    await record('did', { act: `${g.item.place}까지 걷기`, min: +d.fitmin }); toast('💪 다녀왔어요'); drawFitMove(); return true;
  }
  if (d.fitask) { fitSend(d.fitask); return true; }
  if (d.fitsave !== undefined) {
    const c = fitConv(), m = c && c.msgs[+d.fitsave], k = +d.k, a = m && fitActs(m)[k]; if (!a || (m.saved || []).includes(k)) return true;
    m.saved = [...(m.saved || []), k]; ls.set('fit.conv', c);
    await record(a.type, a.payload, c.date); toast('기록했어요'); drawFit(); return true;
  }
  switch (d.act) {
    case 'fit-sleep': {
      const now = bodyNow(today()), p = {};
      for (const k of ['bed', 'wake']) { const v = $('#fs-' + k).value; if (v && v !== now[k]) p[k] = v; }
      if (!Object.keys(p).length) { toast('시각을 골라 주세요'); return true; }
      state.body = null; await record('body', p); toast('😴 남겼어요'); return true;
    }
    case 'fit-check': { const x = fitExp(); if (x && !x.today) { if (x.ex) await record('did', { act: FIT_WALK, min: 10 }); else await record('fit-check', { done: true }); toast('💪 남겼어요'); } return true; }
    case 'fit-uncheck': { const x = fitExp(); if (x && x.today) { if (x.ex) await record('did-undo', { act: FIT_WALK }); else await record('fit-check', { done: false }); } return true; }
    case 'fit-result': { const c = fitConv(); if (c && c.done) ls.set('fit.conv', null); fitSend('이번 주 실험 결과를 같이 봐요'); return true; }
    case 'fit-go': { const g = fitGo(); if (g) ls.set('fit.go', { ...g, going: true }); drawFitMove(); return true; }
    case 'fit-other': { const g = fitGo(); if (g) ls.set('fit.go', { ...g, item: fitPick(g.group, g.item.place) }); drawFitMove(); return true; }
    case 'fit-again': ls.set('fit.go', null); drawFitMove(); return true;
    case 'fit-end': fitSend(FIT_END, '상담 마치기'); return true;
    case 'fit-new': ls.set('fit.conv', null); state.fitNote = ''; drawFit(); return true;
  }
  return false;
}
$('#btn-fit-send').onclick = () => fitSend($('#fit-in').value);
$('#fit-in').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); fitSend($('#fit-in').value); } });

// ============ 🌙 하루 마감 (앱 v63, 2027-01-02) ============
// 밤에 몰아 적는 기록을 한 화면에서 한 번에 남긴다. 적은 것만 기존 이벤트(joy · did · body · memo)로 보낸다. 새벽 3~6시에는 아직 어제를 마감한다.
const NIGHT_TXT = ['joy', 'memo', 'weight', 'steps', 'bed', 'wake'];
const nightDate = () => { const h = new Date().getHours(); return h >= C.DAY_CUTOFF_H && h < C.NIGHT_END_H ? addDaysStr(today(), -1) : today(); };
function nightState() {
  const date = nightDate();
  if (!state.night || state.night.date !== date) { const base = bodyNow(date); state.night = { date, base, v: { ...base, joy: '', memo: '', min: '' } }; }
  return state.night;
}
// 그날 남긴 즐거움 — PC가 합친 메모 줄 + 아직 합쳐지지 않은 내 기록
function nightJoys(date) {
  const d = state.snap && state.snap.days && state.snap.days[date];
  return [...String((d && d.memo) || '').matchAll(/✨ 작은 즐거움: (.+)/g)].map(m => m[1].trim()).concat(pendingEvents(['joy']).filter(e => e.date === date).map(e => e.payload.text));
}
async function nightJoyAdd() {   // 하나 적을 때마다 바로 남긴다 — 앱을 닫아도 사라지지 않게
  const el = $('#nt-joy'), text = el ? el.value.trim() : '', date = nightDate(); if (!text) return;
  readNight(); nightState().v.joy = ''; el.value = '';
  const ev = await record('joy', { text }, date);
  if (!state.events.some(e => e.id === ev.id)) state.events = [...state.events, ev];   // 기록을 다시 읽기 전에도 목록에 바로 보이게
  drawNight(true); const next = $('#nt-joy'); if (next) next.focus();
}
function readNight() { const n = state.night; if (n) for (const k of NIGHT_TXT) { const el = $('#nt-' + k); if (el) n.v[k] = el.value.trim(); } }
function drawNightHome() {
  const h = new Date().getHours(), d = nightDate(), box = $('#night-home');
  box.hidden = !(h >= C.NIGHT_START_H || h < C.NIGHT_END_H) || ls.get('night.done') === d || dayLocked(d);
  box.innerHTML = box.hidden ? '' : `${node()}<h2>하루 마감</h2><a class="btn wide" href="#night">한 번에 적고 끝내기</a>`;
}
function drawNight(force) {
  const box = $('#night'), date = nightDate();
  if (force !== true && box.contains(document.activeElement) && /INPUT|TEXTAREA/.test(document.activeElement.tagName)) return;   // 쓰는 중에는 다시 그리지 않는다
  const day = `${+date.slice(5, 7)}월 ${+date.slice(8)}일 ${WD[wdOf(date)]}요일`;
  if (dayLocked(date)) { box.innerHTML = `<p class="muted">${day}은 잠긴 날이에요.</p>`; return; }
  if (ls.get('night.done') === date && !state.nightEdit) {
    box.innerHTML = `<p class="coach-done">✔ ${day}을 마감했어요</p>${nightJoys(date).length ? `<p>작은 즐거움 ${nightJoys(date).length}개</p>` : ''}<p>${esc(bodyText(bodyNow(date)))}</p><button class="btn" data-act="night-edit">더 적기</button>`; return;
  }
  readNight();
  const { v } = nightState(), joys = nightJoys(date), moved = movedOn(date), f = fiveOf(state.events, date), run = ls.get('five');
  const scale = (k, label) => `<div class="body-row"><span class="body-k">${label}</span><div class="chips">${[1, 2, 3, 4, 5].map(n => `<button class="chip-btn num ${v[k] === String(n) ? 'on' : ''}" data-night="${k}" data-v="${n}" aria-label="${label} ${n}">${n}</button>`).join('')}</div></div>`;
  const field = (k, label, attrs, unit) => `<div class="body-row"><label class="body-k" for="nt-${k}">${label}</label><input class="field body-in" id="nt-${k}" ${attrs} value="${esc(v[k])}">${unit ? `<span class="muted small">${unit}</span>` : ''}</div>`;
  box.innerHTML = `<p class="muted small">${day} · 적은 것만 남아요</p>
    ${date === today() && f.state === 'open' && !(run && run.fid === f.fid && run.endAt > Date.now()) ? `<div class="five-q">${esc(f.act)} ${C.FIVE_MIN}분, 했나요?</div><div class="row two">${fiveEndBtns()}</div>` : ''}
    <h2>오늘의 작은 즐거움${joys.length ? ` <span class="muted small">${joys.length}개</span>` : ''}</h2>${joys.length ? `<ul class="night-joys">${joys.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <div class="inline"><input class="field" id="nt-joy" maxlength="200" placeholder="${joys.length ? '하나 더 적기' : '예) 퇴근길 노을이 예뻤다'}" value="${esc(v.joy)}" enterkeyhint="done" autocomplete="off"><button class="btn" data-act="night-joy">추가</button></div>
    <h2>움직였나요?</h2>${moved ? '<p class="coach-done">✔ 오늘 움직였어요</p>' : `<div class="coach-feels">${FIT_MINS.map(m => `<button class="chip-btn ${v.min === String(m) ? 'on' : ''}" data-night="min" data-v="${m}">${m}분</button>`).join('')}</div>`}
    <h2>오늘 몸</h2>${scale('mood', '기분')}${scale('energy', '체력')}
    <div class="body-row"><span class="body-k">물</span><button class="chip-btn num" data-night="water" data-v="-1" aria-label="물 한 잔 빼기">−</button><b class="water">${+v.water || 0}잔</b><button class="chip-btn num" data-night="water" data-v="1" aria-label="물 한 잔 더">+</button></div>
    ${field('steps', '걸음', 'inputmode="numeric" placeholder="8000"')}${field('weight', '몸무게', 'inputmode="decimal" placeholder="68.5"', 'kg · 아침')}
    <h2>어젯밤 잠</h2><div class="fit-sleep"><label>취침 <input class="field" type="time" id="nt-bed" value="${esc(v.bed)}"></label><label>기상 <input class="field" type="time" id="nt-wake" value="${esc(v.wake)}"></label></div>
    <h2>한 줄 일기</h2><textarea id="nt-memo" rows="2" maxlength="500" placeholder="안 적어도 돼요">${esc(v.memo)}</textarea>
    <button class="btn primary wide big mt" data-act="night-save">남기기</button>`;
}
async function nightClick(d) {   // 처리했으면 true
  if (d.night) {
    readNight(); const { v } = nightState();
    if (d.night === 'water') v.water = String(Math.max(0, Math.min(99, (+v.water || 0) + +d.v)));
    else v[d.night] = v[d.night] === d.v && d.night === 'min' ? '' : d.v;
    drawNight(true); return true;
  }
  if (d.act === 'night-joy') { await nightJoyAdd(); return true; }
  if (d.act === 'night-edit') { state.nightEdit = true; state.night = null; drawNight(true); return true; }
  if (d.act !== 'night-save') return false;
  if (state.nightSaving) return true;
  const was = nightState(); readNight();
  const { date, base, v } = was, diff = bodyDiff(v, base, bodyNow(date)); if (!diff) return true;
  const todo = [];
  if (v.joy) todo.push(['joy', { text: v.joy }]);
  if (v.min && !movedOn(date)) todo.push(['did', { act: FIT_WALK, min: +v.min }]);
  if (Object.keys(diff).length) todo.push(['body', diff]);
  if (v.memo) todo.push(['memo', { text: v.memo.replace(/\s+/g, ' ') }]);
  if (!todo.length) { toast('적은 것이 없어요'); return true; }
  state.nightSaving = true;
  try {
    for (const k of NIGHT_TXT) { const el = $('#nt-' + k); if (el) el.value = ''; }   // 저장 중 다시 그려도 같은 글이 남지 않게
    state.night = null; state.body = null; state.nightEdit = false; ls.set('night.done', date);
    $('#night').innerHTML = '';
    for (const [type, p] of todo) await record(type, p, date);
    toast('🌙 남겼어요. 잘 자요');
  } finally { state.nightSaving = false; drawNight(true); }
  return true;
}

// 💬 코치 화면의 버튼 — 다른 버튼보다 먼저 본다. 처리했으면 true
async function coachClick(d) {
  if (d.feel) { coachSend(d.feel, d.feel); return true; }
  if (d.say) { coachSend(d.say); return true; }
  if (d.check) { await coachCheck(d.check); return true; }
  if (d.past) { state.coachPast = d.past; drawCoach(); return true; }
  switch (d.act) {
    case 'coach-do': await coachDo(+d.k); return true;
    case 'coach-new': if (state.coachLive) return true; ls.set('chat.cur', null); state.coachNote = ''; state.coachNudge = false; state.nudgeDoing = false; drawCoach(); return true;   // 앞 대화는 지난 대화에 남는다
    case 'coach-past': state.coachPast = 'list'; drawCoach(); return true;
    case 'coach-back': state.coachPast = null; drawCoach(); return true;
    case 'coach-wk': {   // 이번 주 목표로 저장 (US-804) — 덧붙이기만. PC가 wiki/weeks 파일에 쓴다
      const c = coachConv(), m = c && lastAi(c); if (!m || m.wk) return true;
      const wk = isoWeek(today()), have = weekGoalsNow().map(g => g.text), add = coachWeekGoals(m.content).filter(t => !have.includes(t));
      m.wk = true; saveConv(c);
      for (const text of add) await record('week-goal-add', { week: wk, text });
      toast(add.length ? `📌 이번 주 목표 ${add.length}개를 저장했어요` : '이미 있는 목표예요'); drawCoach(); return true;
    }
    case 'coach-more': {
      const c = coachConv(); if (!c || !c.task) return true;
      c.msgs.push({ role: 'user', content: `${c.task.min}분 더 할게요`, show: `${c.task.min}분 더` });
      c.end = `${c.task.text} · 확인 전`;
      await startTask(c, c.task.text, c.task.min);
      location.hash = ''; toast(`🎯 ${c.task.min}분 더 · ${hmAt(c.task.at)}쯤 물어볼게요`); return true;
    }
    case 'coach-stop': { const c = coachConv(); if (c) { c.more = false; c.msgs.push({ role: 'user', content: '여기까지 할게요', show: '여기까지' }); saveConv(c); } toast('여기까지. 잘했어요'); drawCoach(); return true; }
    case 'nudge-doing': state.nudgeDoing = !state.nudgeDoing; drawCoach(); if ($('#nudge-line')) $('#nudge-line').focus(); return true;
    case 'nudge-doing-save': {
      const el = $('#nudge-line'), line = el ? el.value.replace(/\s+/g, ' ').trim() : '';
      await record('memo', { text: `💬 코치: 이미 하고 있어요${line ? ` — ${line}` : ''}` });
      state.coachNudge = false; state.nudgeDoing = false; location.hash = ''; toast('남겼어요. 이어서 해요'); return true;
    }
    case 'nudge-off':
      await record('memo', { text: '💬 코치: 오늘은 쉬는 날' });
      state.coachNudge = false; state.nudgeDoing = false; location.hash = ''; toast('🌙 오늘은 쉬는 날. 다시 묻지 않을게요'); return true;
  }
  return false;
}

$('#main').addEventListener('click', async e => {
  const b = e.target.closest('button, a'); if (!b) return;
  const d = b.dataset;
  if (await nightClick(d)) return;   // 🌙 하루 마감
  if (await fitClick(d)) return;   // 💪 운동 코치
  if (await coachClick(d)) return;   // 💬 코치 대화
  unlockAudio();   // 누른 순간에만 소리를 열 수 있다 — 나중에 타이머 끝 알람이 이걸 쓴다
  // 처음 (쉼 → 일 전환 카드에서도 같은 버튼)
  if (d.act === 'run') { if ((ls.get('resting') || {}).back) ls.set('resting', null); startCount(d.tid); location.hash = '#run'; return; }
  if (d.act === 'back-home') { ls.set('resting', null); location.hash = ''; return; }
  if (d.act === 'back-start') { ls.set('resting', null); return; }   // 링크는 그대로 #start로
  if (d.logday !== undefined) {
    state.logOffset = +d.logday; state.body = null; state.didPick = null; state.pdone = null; state.pskip = null; state.pfix = null;
    drawLog(); return;
  }
  if (d.qtab) { ls.set('quickTab', d.qtab); state.body = null; drawLog(); if (d.qtab !== '몸') $('#quick').focus(); return; }
  if (d.body) { readBodyInputs(); state.body[d.body] = d.n; drawBodyForm(); return; }
  if (d.water) { readBodyInputs(); state.body.water = String(Math.max(0, Math.min(99, (+state.body.water || 0) + +d.water))); drawBodyForm(); return; }
  if (d.act === 'task-done') { await markDone(d.tid); return; }   // record → render → 목록에서 빠진다
  if (d.act && d.act.startsWith('five-')) { await fiveClick(d); return; }
  // 💚 오늘의 약속 카드
  if (d.act === 'promise-go') { openPromise(d.id); return; }
  if (d.act === 'pcount-go') { startPrun(); return; }
  if (d.act === 'pcount-delay') {
    const r = getPrun(); savePrun({ ...r, countAt: Date.now() + LAUNCH.delaySec * 1000, delays: (r.delays || 0) + 1 }); drawPrun(); return;
  }
  if (d.act === 'pcount-small') { const r = getPrun(); savePrun({ ...r, useSmall: true, countAt: Date.now() + LAUNCH.count * 1000 }); drawPrun(); return; }
  if (d.act === 'prun-end') { await endPrun(); return; }
  if (d.pstep !== undefined) {
    const r = getPrun(), i = +d.pstep, done = r.stepsDone || [];
    savePrun({ ...r, stepsDone: done.includes(i) ? done.filter(x => x !== i) : [...done, i] }); drawPrun(); return;
  }
  if (d.act === 'prun-elapsed') {
    state.prunElapsedUntil = Date.now() + 5000; drawPrun();
    clearTimeout(state.prunElapsedT); state.prunElapsedT = setTimeout(() => { if (view() === 'prun') drawPrun(); }, 5100);
    return;
  }
  if (d.spick !== undefined) {   // 시작 칩 (US-301)
    const v = d.spick === 'pressed' || d.spick === 'sched' || d.spick === 'custom' ? d.spick : +d.spick;
    savePrun({ ...getPrun(), sPick: v }); drawPrun(); return;
  }
  if (d.rpick !== undefined) {
    const v = d.rpick === 'custom' ? 'custom' : d.rpick === 'null' ? null : +d.rpick;
    savePrun({ ...getPrun(), rPick: v }); drawPrun(); return;
  }
  if (d.act === 'prun-save') {
    const r = getPrun();
    if (r.rPick === 'custom' && !r.rCustom) { toast('끝난 시각을 골라 주세요'); return; }
    if (r.sPick === 'custom' && !r.sCustom) { toast('시작한 시각을 골라 주세요'); return; }
    const saving = savePrunResult(r); location.hash = ''; await saving; return;
  }
  if (d.act === 'promise-undo') { await undoPromise(d.id); return; }
  if (d.act === 'pskip-open') { state.pdone = null; state.pfix = null; state.pskip = { id: d.id, reason: '' }; drawPromises(); const el = [...document.querySelectorAll('.pskip-reason')].find(x => x.offsetParent); if (el) el.focus(); return; }   // 약속 카드는 처음 화면과 기록 화면에 함께 그려진다
  if (d.act === 'pskip-cancel') { state.pskip = null; drawPromises(); return; }
  if (d.act === 'pskip-save') { await savePromiseSkip(); return; }
  if (d.act === 'pdone-open') { state.pskip = null; state.pfix = null; state.pdone = { id: d.id, size: 'full', note: '' }; drawPromises(); return; }
  if (d.pdpaper !== undefined && state.pdone) { state.pdone.paper = !state.pdone.paper; drawPromises(); return; }
  if (d.rpaper !== undefined) { const r = getPrun(); if (r) { savePrun({ ...r, rPaper: !r.rPaper }); drawPrun(); } return; }
  if (d.act === 'water-plus') { const n = +bodyNow(today()).water || 0; state.body = null; await record('body', { water: String(Math.min(99, n + 1)) }); return; }
  if (d.tmove !== undefined) {
    const g = goalsFor(today())[+d.tmove]; if (!g) return;
    await record('goal-move', { text: g.text, to: addDaysStr(today(), 1) }); toast('내일 할 일로 옮겼어요'); return;
  }
  if (d.act === 'pfix-open') { openPromiseFix(d.id); drawPromises(); return; }
  if (d.act === 'pfix-cancel') { state.pfix = null; drawPromises(); return; }
  if (d.act === 'pfix-save') { await savePromiseFix(); drawPromises(); return; }
  if (d.act === 'pdone-cancel') { state.pdone = null; drawPromises(); return; }
  if (d.act === 'pdone-save') { await savePromiseDone(); return; }
  if (d.steppaper !== undefined) { const r = readStepInputs(); savePrun({ ...r, paper: r.paper === d.steppaper ? null : d.steppaper }); drawPrun(); return; }
  if (d.act === 'step-save') { await saveStep(); return; }
  if (d.act === 'step-skip') { await endPrun(true); return; }
  if (d.act === 'prun-cancel') {
    const r = getPrun(), p = r && findPromise(r.id);
    if (!p || !confirm('시작을 취소할까요?')) return;
    savePrun(null); location.hash = '';
    await record('promise-undo', { id: p.id, kind: p.kind, name: pName(p), date: p.date }, p.date);
    syncPromisePush(); return;
  }
  if (d.act === 'prun-leave') { location.hash = ''; return; }
  if (d.didmin !== undefined) {
    const act = d.actName; state.didPick = null;
    await record('did', { act, min: d.didmin ? +d.didmin : null }, logDate());
    toast(`✓ ${act}${d.didmin ? ` ${d.didmin}분` : ''}`); return;
  }
  if (await routineClick(d) || await weekClick(d)) return;
  if (d.act === 'rt-open') { state.rtOpen = state.rtOpen === d.id ? null : d.id; state.pdone = null; state.pskip = null; state.pfix = null; drawPromises(); return; }
  if (d.act === 'rt-done') { state.pskip = null; state.pfix = null; state.rtOpen = null; state.pdone = { id: d.id, size: 'full', note: '' }; await savePromiseDone(); return; }
  if (d.act === 'joy-open') { state.joyOpen = !state.joyOpen; $('#joy-row').hidden = !state.joyOpen; if (state.joyOpen) $('#joy-home-in').focus(); return; }
  if (d.act === 'open-settings') { $('#btn-settings').click(); return; }   // record → render → 접힌 한 줄
  if (d.act === 'redo') { const t = tasksNow().find(x => x.id === d.tid); if (t) { openFlow(t); location.hash = '#start'; } return; }
  // 쉬기
  if (d.act === 'joy-shuffle') { state.rest.joys = null; drawRest(); return; }
  if (d.act === 'calm-open') { state.rest.diary = true; drawRest(); const el = $('#calm-memo'); if (el) el.focus(); return; }
  if (d.act === 'calm-save') {
    const el = $('#calm-memo'), text = el ? el.value.trim() : '';
    if (!text) { toast('한 줄만 적어 주세요'); return; }
    await record('memo', { text }); el.value = ''; state.rest.diary = false; drawRest(); toast('✍️ 남겼어요. 오늘은 기록한 날이에요'); return;
  }
  if (b.closest('#rest-energy')) { state.rest.energy = d.v; drawRest(); return; }
  if (b.closest('#rest-time')) { state.rest.time = +d.v; drawRest(); return; }
  if (d.restAct || d.label) {
    let label = d.label, steps = [], act = '';
    const a = d.restAct ? activities().find(x => x.id === d.restAct) : actByText(d.label);
    if (a) { act = a.id; steps = d.short && a.small ? [a.small] : a.steps; if (!label) label = a.name + (d.short ? ' · 작게' : ''); }
    const min = state.rest.time || null, startAt = Date.now();
    await record('rest-choose', { label, min, act });
    // 고른 시간으로 카운트다운 바로 시작 (clock()이 돌리고 끝나면 울린다)
    ls.set('resting', { label, min, hm: nowHM(), steps: steps.map(s => ({ text: s.text, min: s.min, done: false })), startAt, endAt: min ? startAt + min * 60000 : null });
    state.rest = {}; drawRest(); return;
  }
  if (d.rstep !== undefined) { const r = ls.get('resting'); if (r && r.steps && r.steps[+d.rstep]) { r.steps[+d.rstep].done = !r.steps[+d.rstep].done; ls.set('resting', r); drawRest(); } return; }
  if (d.act === 'rest-end') { ls.set('resting', { ...ls.get('resting'), ending: true, endedAt: Date.now() }); drawRest(); return; }
  if (d.act === 'rest-more') { const r = ls.get('resting'); ls.set('resting', { ...r, ending: false, timeUp: false, endedAt: null, endAt: Date.now() + 5 * 60000, min: (r.min || 0) + 5 }); drawRest(); return; }
  if (d.act === 'rest-close') { ls.set('resting', null); location.hash = ''; return; }
  if (d.felt) {
    const r = ls.get('resting');
    const actual = r.startAt ? Math.max(1, Math.round(((r.endedAt || Date.now()) - r.startAt) / 60000)) : null;
    await record('rest-done', { label: r.label, felt: d.felt, ...(actual ? { actual } : {}) });
    ls.set('resting', { back: true, backAt: Date.now() }); drawRest(); return;   // 쉼 → 일 전환 카드
  }
  // 시작하기
  if (d.quickAct) {
    const a = activities().find(x => x.id === d.quickAct); if (!a) return;
    state.flow = { isNew: true, tid: newTid(), title: a.name, kind: 'a-' + a.id, obstacle: '', device: 'phone', steps: buildSteps('a-' + a.id, '', 'phone'), edited: false };
    drawStart(); return;
  }
  if (d.act === 'flow-new') {
    const title = $('#flow-title').value.trim(); if (!title) return;
    const kind = guessKind(title);
    state.flow = { isNew: true, tid: newTid(), title, kind, obstacle: '', device: 'phone', steps: buildSteps(kind, '', 'phone'), edited: false };
    drawStart(); return;
  }
  const f = state.flow;
  if (f && (d.kind || d.obstacle !== undefined || d.device)) {
    if (d.kind) f.kind = d.kind;
    if (d.obstacle !== undefined) f.obstacle = f.obstacle === d.obstacle ? '' : d.obstacle;
    if (d.device) f.device = d.device;
    if (!f.edited) f.steps = buildSteps(f.kind, f.obstacle, f.device);   // 사람이 고친 뒤에는 덮어쓰지 않는다
    drawStart(); return;
  }
  if (f && d.del !== undefined) { f.steps.splice(+d.del, 1); f.edited = true; drawStart(); return; }
  if (f && d.act === 'step-add') { f.steps.push({ text: '', min: null, done: false }); f.edited = true; drawStart(); document.querySelectorAll('.step-text')[f.steps.length - 1].focus(); return; }
  if (f && d.act === 'flow-cancel') { state.flow = null; drawStart(); return; }
  if (f && d.decide) {
    f.steps = f.steps.filter(s => String(s.text).trim());
    if (['now', 'drop', 'done'].includes(d.decide)) { await decide(d.decide); return; }
    f.choosing = d.decide; drawStart(); return;
  }
  if (f && d.act === 'choose-back') { f.choosing = null; drawStart(); return; }
  if (f && d.when !== undefined) { const c = f.choosing; f.choosing = null; await decide(c, d.when); return; }
  if (f && d.pickDate) { $('#when-date').value = d.pickDate; document.querySelectorAll('[data-pick-date]').forEach(x => x.classList.toggle('on', x === b)); return; }
  if (f && d.act === 'when-ok') {
    const c = f.choosing;
    const tm = c === 'later' ? '' : $('#when-date-time').value;
    const v = c === 'later' ? $('#when-time').value : $('#when-date').value + ($('#when-date').value && tm ? ' ' + tm : '');
    if (!v) { toast(c === 'later' ? '시간을 골라 주세요' : '날짜를 골라 주세요'); return; }
    f.choosing = null; await decide(c, v); return;
  }
  if (d.openTask) { const t = tasksNow().find(x => x.id === d.openTask); if (t) { openFlow(t); drawStart(); window.scrollTo(0, 0); } return; }
  // 실행
  if (d.act === 'count-go') { startRun(getRun()); drawRun(); return; }
  if (d.act === 'count-delay') {
    const r = getRun();
    saveRun({ ...r, countAt: Date.now() + LAUNCH.delaySec * 1000, delays: (r.delays || 0) + 1, delaysTotal: (r.delaysTotal || 0) + 1 });
    drawRun(); return;
  }
  if (d.act === 'step-done') {
    // 한 단계 끝 → 짧은 보상, 다음 단계도 5초 카운트다운부터 (마지막 단계면 drawRun이 회고로 넘어간다)
    startCount(state.run.tid, state.run); toast('✓ 한 단계 끝!'); buzz(80);
    await record('task-step', { tid: state.run.tid, i: +d.i, done: true }); return;   // record → render → 다음 단계
  }
  if (d.act === 'run-stop') { saveRun({ ...getRun(), reviewing: true }); drawRun(); return; }
  if (d.act === 'run-more') { saveRun({ ...getRun(), endAt: Date.now() + 5 * 60000, rang: false, praise: null }); drawRun(); return; }
  // 정리하기 — 머릿속 비우기 후 하나씩 고르기
  if (d.dump) {
    const t = tasksNow().find(x => x.id === d.tid); if (!t) return;
    if (d.dump === 'start') { openFlow(t); location.hash = '#start'; return; }
    await record('task-steps', { tid: t.id, steps: buildSteps(t.kind, '', 'phone'), template: t.kind, version: tplOf(t.kind).version, kind: t.kind, edited: false });
    await record('task-decide', { tid: t.id, decision: d.dump, when: '' });
    return;
  }
});
// 단계 문장·분 고치기 (입력 중에는 다시 그리지 않는다)
$('#main').addEventListener('input', e => {
  if (e.target.dataset.note === 'prun') { savePrun({ ...getPrun(), rNote: e.target.value }); return; }
  if (e.target.dataset.note === 'pdone' && state.pdone) { state.pdone.note = e.target.value; return; }
  if (e.target.dataset.note === 'pfix' && state.pfix) { state.pfix.note = e.target.value; return; }
  if (e.target.classList.contains('pskip-reason') && state.pskip) { state.pskip.reason = e.target.value; return; }   // 다시 그려져도 쓰던 글이 남는다
  const f = state.flow; if (!f) return;
  if (e.target.dataset.step !== undefined) { f.steps[+e.target.dataset.step].text = e.target.value.replace(/\n/g, ' '); f.edited = true; fitText(e.target); }
  if (e.target.dataset.min !== undefined) { const m = parseInt(e.target.value, 10); f.steps[+e.target.dataset.min].min = m > 0 ? m : null; f.edited = true; }
});
// 약속 시간 창 고르기 — 시작을 옮기면 길이는 그대로, 끝이 시작보다 앞서면 30분 뒤로
$('#main').addEventListener('change', e => {
  if (e.target.dataset.rsmall !== undefined) { savePrun({ ...getPrun(), rSize: e.target.checked ? 'small' : 'full' }); return; }
  if (e.target.dataset.pdsmall !== undefined && state.pdone) { state.pdone.size = e.target.checked ? 'small' : 'full'; return; }
  if (e.target.dataset.pfsmall !== undefined && state.pfix) { state.pfix.size = e.target.checked ? 'small' : 'full'; return; }
  if (e.target.id === 'pr-start') {
    const r = getPrun(), at = e.target.value ? pickCustomStart(r, e.target.value) : null;
    if (e.target.value && !at) toast('끝난 시각보다 앞이어야 해요');
    savePrun({ ...r, sCustom: at }); drawPrun(); return;
  }
  if (e.target.id === 'pr-end') {
    const r = getPrun(), at = e.target.value ? pickCustomEnd(r, e.target.value) : null;
    if (e.target.value && !at) toast('종료를 누른 때보다 늦은 시각이에요');
    savePrun({ ...r, rCustom: at }); drawPrun(); return;
  }
  routineChange(e);
});
$('#main').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (e.target.id === 'flow-title') { e.preventDefault(); document.querySelector('[data-act="flow-new"]').click(); }
  if (e.target.id === 'joy') { e.preventDefault(); $('#btn-joy').click(); }
  if (e.target.id === 'nt-joy') { e.preventDefault(); nightJoyAdd(); }
  if (e.target.id === 'joy-home-in') { e.preventDefault(); $('#btn-joy-home').click(); }
  if (e.target.id === 'five-week-in') { e.preventDefault(); fiveClick({ act: 'five-week-add' }); }
  if (e.target.id === 'five-why') { e.preventDefault(); fiveClick({ act: 'five-why-save' }); }
  if (e.target.dataset.step !== undefined) e.preventDefault();   // 단계는 한 문장 — 줄바꿈 대신 칸이 알아서 늘어난다
});

$('#btn-connect').onclick = () => dbx.login();
$('#btn-reconnect').onclick = () => dbx.login();
$('#btn-joy').onclick = async () => {
  const text = $('#joy').value.trim(); if (!text) return;
  await record('joy', { text }); $('#joy').value = ''; toast('✨ 남겼어요');
};
$('#btn-joy-home').onclick = async () => {
  const text = $('#joy-home-in').value.trim(); if (!text) return;
  state.joyOpen = false; await record('joy', { text }); $('#joy-home-in').value = ''; toast('남겼어요');
};
$('#btn-quick').onclick = async () => {
  const tab = quickTab();
  if (tab === '몸') { await saveBody(); return; }
  const lines = $('#quick').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    .map(l => (logOffset() > 0 ? `목표 ${l.replace(/^목표\s*[:：]?\s+/, '')}` : QUICK_RE.test(l) ? l : `${tab} ${l}`));   // 직접 접두어를 쓴 줄(메모 … 등)은 그대로 · 내일은 목표만
  if (!lines.length) return;
  await record('quick', { text: lines.join('\n') }, logDate()); $('#quick').value = ''; toast('남겼어요');
};
$('#btn-dump').onclick = async () => {
  const lines = $('#dump').value.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 15);
  if (!lines.length) return;
  state.dumpIds = state.dumpIds || [];
  for (const title of lines) { const tid = newTid(); state.dumpIds.push(tid); await record('task-add', { tid, title, kind: guessKind(title) }); }
  $('#dump').value = ''; toast(`${lines.length}개를 옮겼어요. 하나씩 골라 보세요`);
};
$('#did-list').onchange = async e => {
  if (e.target.dataset.pact) { e.target.checked = true; toast('약속 기록이에요'); return; }
  const act = e.target.dataset.did; if (act == null) return;
  if (e.target.checked) { state.didPick = act; drawDidList(); return; }   // 분을 고르면 그때 남긴다
  if (state.didPick === act) { state.didPick = null; drawDidList(); return; }
  await record('did-undo', { act }, logDate()); toast(`${act} 체크를 풀었어요`);
};
$('#today-list').onchange = async e => {
  if (e.target.dataset.tp !== undefined) {   // 오늘 일정 체크 (앱 v56)
    const b = plansFor(today())[+e.target.dataset.tp];
    if (b) await record('plan-done', { date: today(), start: b.start, text: b.text, done: e.target.checked });
    return;
  }
  const i = +e.target.dataset.ti, g = goalsFor(today())[i], done = e.target.checked;
  if (g) { state.todayPop = done ? g.text : null; await record('goal-set', { text: g.text, index: i, done }); await coachGoalChecked(g.text, done); }
};
const addToday = async () => {
  const text = $('#today-in').value.replace(/\s+/g, ' ').trim(); if (!text) return;
  if (goalsFor(today()).some(g => g.text === text)) { toast('이미 있는 할 일이에요'); return; }
  $('#today-in').value = '';
  await record('quick', { text: `목표 ${text}` });
};
$('#btn-today').onclick = addToday;
$('#today-in').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addToday(); } };
$('#goals').onchange = async e => {
  const i = +e.target.dataset.i;
  const date = logDate(), g = goalsFor(date)[i];
  if (g) await record('goal-set', { text: g.text, index: i, done: e.target.checked }, date);
};
$('#reading').onclick = async e => {
  const open = e.target.closest('[data-open]');
  if (open) { const p = state.snap.reading.papers[+open.dataset.open]; record('reading-open', { id: p.id }); return; }   // 링크는 그대로 열린다
  if (e.target.id === 'btn-read') { await record('reading-done', { id: state.snap.reading.papers[0].id }); toast('오늘 읽음으로 남겼어요'); }
};
$('#btn-settings').onclick = async () => {
  const ev = await idb.events();
  $('#settings-info').textContent = `${state.connected ? 'Dropbox 연결됨' : '연결 안 됨'} · ${state.hasKey ? '🔐 암호화 켜짐' : '암호 문구 없음'} · 폰에 있는 기록 ${ev.length}건 (올리지 못한 것 ${ev.filter(e => !e.sent).length}건)` +
    (C.COACH_ROOT ? ` · 테스트 폴더 ${C.COACH_ROOT}` : '') + ` · 앱 ${APP_VERSION}` + (state.snapErr ? ` · 요약: ${state.snapErr}` : '');
  $('#opt-sound').checked = alarmOpt().sound; $('#opt-vibe').checked = alarmOpt().vibe;
  $('#ntfy-topic').value = push.topic();
  await drawChatKey();
  $('#settings').showModal();
};
$('#ntfy-topic').onchange = e => { ls.set('ntfy.topic', e.target.value.trim()); drawPromises(); toast(e.target.value.trim() ? '주제 이름을 저장했어요' : '폰 푸시를 껐어요'); };
$('#btn-ntfy-new').onclick = () => {
  if (push.topic() && !confirm('새 이름을 만들면 ntfy 앱에서 다시 구독해야 해요. 만들까요?')) return;
  const t = push.newTopic(); ls.set('ntfy.topic', t); $('#ntfy-topic').value = t; toast('새 이름을 만들었어요. 복사해서 ntfy 앱에 구독하세요');
};
$('#btn-ntfy-copy').onclick = async () => {
  const t = push.topic(); if (!t) { toast('주제 이름이 없어요'); return; }
  try { await navigator.clipboard.writeText(t); toast('복사했어요'); } catch { $('#ntfy-topic').select(); toast('길게 눌러 복사해 주세요'); }
};
$('#btn-ntfy-test').onclick = async () => {
  try { await push.send({ title: '🔔 코치 앱 시험 알림', message: '이 알림이 보이면 폰 푸시 연결 완료예요. 누르면 코치 앱이 열려요.', priority: 4, tags: ['green_heart'] }); toast('보냈어요. 10초 안에 와야 해요'); }
  catch (e) { toast(navigator.onLine ? '보내지 못했어요: ' + e.message : '인터넷이 연결되면 다시 눌러 주세요'); }
};
// 💬 코치 대화 키 (US-701) — 저장 뒤엔 끝 4자만 보인다
async function drawChatKey() {
  const info = await chat.keyInfo(), ok = info && (await chat.apiKey());
  $('#chat-key-info').textContent = !info ? '키 없음 — 넣으면 코치와 대화할 수 있어요'
    : ok ? `🔐 키 저장됨 (…${info.tail}) · 오늘 보낸 요청 ${chat.daily()}/${C.CHAT_MAX_DAILY}`
    : '암호 문구가 바뀌어 키를 열 수 없어요. 키를 다시 넣어 주세요';
  $('#chat-key').value = ''; $('#chat-msg').textContent = '';
}
$('#btn-chat-save').onclick = async () => {
  const raw = $('#chat-key').value.trim();
  if (!raw) { $('#chat-msg').textContent = '키를 붙여 넣어 주세요'; return; }
  if (!/^sk-ant-/.test(raw)) { $('#chat-msg').textContent = 'sk-ant- 로 시작하는 키가 아니에요'; return; }
  if (!(await idb.get('key'))) { $('#chat-msg').textContent = '먼저 암호 문구를 정해 주세요 (키를 그 문구로 잠가요)'; return; }
  await chat.saveKey(raw);
  await drawChatKey(); toast('키를 잠가서 저장했어요');
};
$('#btn-chat-clear').onclick = async () => {
  if (!(await chat.keyInfo())) { toast('지울 키가 없어요'); return; }
  if (!confirm('이 폰에 저장한 코치 대화 키를 지울까요?')) return;
  await chat.clearKey(); await drawChatKey(); toast('키를 지웠어요');
};
$('#btn-chat-wipe').onclick = () => {
  if (!convAll().length) { toast('지울 대화가 없어요'); return; }
  if (!confirm('이 폰에 있는 지난 코치 대화를 모두 지울까요? 메모에 남긴 한 줄은 그대로 있어요.')) return;
  ls.set('chat.convs', []); ls.set('chat.cur', null); state.coachPast = null; toast('지난 대화를 지웠어요'); if (view() === 'coach') drawCoach();
};
$('#btn-chat-test').onclick = async () => {
  const m = $('#chat-msg'), b = $('#btn-chat-test');
  b.disabled = true; m.textContent = '부르는 중…';
  try {
    chat.newConversation();
    const r = await chat.send({ maxTokens: 1024, messages: [{ role: 'user', content: '연결 시험이에요. 한국어로 짧게 인사 한 문장만 해 주세요.' }], onText: t => { m.textContent = '💬 ' + t; } });
    m.textContent = '✅ 연결됐어요 · 💬 ' + (r.text.trim() || '(빈 답)');
  } catch (e) {
    m.textContent = '❌ ' + chat.errText(e.message) + (e.message === 'daily' ? ' ' + chat.joyLine() : '');
  } finally { b.disabled = false; drawChatKeyInfoOnly(); }
};
async function drawChatKeyInfoOnly() { const msg = $('#chat-msg').textContent; await drawChatKey(); $('#chat-msg').textContent = msg; }
$('#opt-sound').onchange = e => ls.set('alarm.sound', e.target.checked);
$('#opt-vibe').onchange = e => ls.set('alarm.vibe', e.target.checked);
$('#btn-alarm-test').onclick = () => { unlockAudio(); alarm(); };
$('#btn-close').onclick = () => $('#settings').close();
$('#pc-sync').onclick = async () => { $('#pc-sync').textContent = '받는 중…'; await loadSnapshot(); render(); flush(); };
$('#btn-key').onclick = async () => {
  const p = $('#pass').value, p2v = $('#pass2').value;
  if (p.length < 8) { $('#key-msg').textContent = '8자 이상으로 정해 주세요'; return; }
  if (p !== p2v) { $('#key-msg').textContent = '두 칸이 서로 달라요'; return; }
  $('#key-msg').textContent = '열쇠 만드는 중…';
  const newKey = await cryptoBox.derive(p);
  // 새 열쇠로 옛 코치 키가 열리는지 본다 — 안 열리면(문구가 바뀌었으면) 지우고 다시 넣게 한다 (US-701)
  const oldChat = await idb.get('chatKey');
  if (oldChat) {
    let same = false;
    try { await cryptoBox.open(newKey, oldChat.box); same = true; } catch {}
    if (!same) { await chat.clearKey(); toast('암호 문구가 바뀌어 코치 대화 키를 지웠어요. 설정에서 다시 넣어 주세요'); }
  }
  await idb.set('key', newKey);
  $('#pass').value = $('#pass2').value = ''; $('#key-msg').textContent = '';
  state.hasKey = true; state.rekey = false;
  toast('암호 문구를 정했어요');
  await loadSnapshot(); render(); flush();
};
$('#btn-rekey').onclick = () => { state.rekey = true; $('#settings').close(); draw(); $('#pass').focus(); };
$('#btn-disconnect').onclick = async () => {
  if (!confirm('Dropbox 연결을 끊을까요? 올리지 못한 기록은 폰에 남아 있다가 다시 연결하면 올라가요.')) return;
  await dbx.logout(); state.connected = false; $('#settings').close(); draw();
};
window.addEventListener('online', () => { flush(); loadSnapshot().then(render).then(syncPromisePush); });
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { flush(); loadSnapshot().then(render).then(syncPromisePush); } });

// ============ 시작 ============
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
  state.rest = {};
  setInterval(clock, 250);
  // 개발 서버 전용 미리보기: localhost/?demo → 같은 폴더의 demo-snapshot.json으로 화면만 그린다 (공개 주소에서는 꺼짐)
  if (C.COACH_ROOT && new URLSearchParams(location.search).has('demo')) {
    state.snap = await (await fetch('demo-snapshot.json')).json();
    state.connected = true; state.hasKey = true; state.events = [];
    state.demo = !new URLSearchParams(location.search).get('pushtest');   // 미리보기는 푸시를 걸지 않는다 (&pushtest=1이면 시험용 주제로 건다)
    // 화면 확인용: ?demo&flow=제목&ob=막막함&choose=later · ?demo&rest=low-10 · ?demo&run=t_demo1
    const q = new URLSearchParams(location.search);
    if (q.get('flow')) { const k = guessKind(q.get('flow')); state.flow = { isNew: true, tid: 't_demoX', title: q.get('flow'), kind: k, obstacle: q.get('ob') || '', device: 'phone', steps: buildSteps(k, q.get('ob') || '', 'phone'), edited: false, choosing: q.get('choose') || null }; }
    if (q.get('rest')) { const [en, tm] = q.get('rest').split('-'); state.rest = { energy: en, time: +tm }; }
    if (q.get('diary')) state.rest.diary = true;   // &diary=1 → 한 줄 일기 펼침
    // 타이머 확인용: &sec=N (실행·쉼 타이머를 N초로) · &phase=run (카운트다운 건너뜀) · &delays=N · &end=1 (쉼 시간 다 됨) · &back=1 (쉼 → 일 전환 카드)
    state.demoSec = +q.get('sec') || 0;
    if (q.get('tab')) ls.set('quickTab', q.get('tab'));   // &tab=몸 → 기록 카드의 그 탭
    const now = Date.now();
    ls.set('resting', null); ls.set('run', null);
    if (q.get('resting')) {
      const a = activities().find(x => x.id === q.get('resting'));
      if (a) ls.set('resting', { label: a.name, min: a.min, hm: '21:30', steps: a.steps.map((s, i) => ({ ...s, done: i < 2 })), startAt: now,
        endAt: now + (state.demoSec ? state.demoSec * 1000 : a.min * 60000), ...(q.get('end') ? { ending: true, timeUp: true, endedAt: now } : {}) });
    }
    if (q.get('back')) ls.set('resting', { back: true, backAt: now });
    // 루틴 확인용(앱 v52): &rm=study|new (루틴 관리에서 그 칸을 펼침) · &wk=날짜:루틴id (이번 주 화면에서 그날만 바꾸기 칸)
    if (q.get('rm')) state.rmOpenDemo = q.get('rm');
    if (q.get('wk')) state.wkDemo = q.get('wk');
    if (q.get('wp')) state.wpDemo = q.get('wp');   // &wp=날짜 → 그 요일의 + 넣기 칸
    {   // 이번 주 화면 보기용 일정·도장 (지어낸 것, 실제 기록 아님)
      const m0 = mondayOf(today());
      state.snap.weekBlocks = [[1, '15:00', '16:00', '면담 (예시)'], [3, '13:00', '14:00', '병원 (예시)'], [5, '12:00', '13:00', '점심 약속 (예시)']].map(([i, start, end, text]) => ({ date: addDaysStr(m0, i), start, end, text, tag: '' }));
      state.snap.promises = [[0, 'study'], [0, 'gym'], [0, 'log'], [1, 'study'], [1, 'log'], [2, 'research']].map(([i, k]) => ({ id: `${addDaysStr(m0, i)}-${k}`, date: addDaysStr(m0, i), kind: k, start: '', end: '', min: null, size: 'full', note: '' })).filter(r => r.date < today());
    }
    // 앱 v36 확인용: demo-snapshot.json은 날짜가 고정이라 오늘 할 일·몸 추세를 지어낸다(실제 기록 아님) · &pdone=study → 공부 약속의 ✓ 했어요 폼
    {
      const t0 = today(), mon = mondayOf(t0), day = state.snap.days[t0] || (state.snap.days[t0] = { goals: [], rest: '', locked: false });
      if (!day.goals.length) day.goals = [{ text: '배송지 주소 확인', done: false, depth: 0 }, { text: '보고서 3장 쓰기 시작', done: false, depth: 0 }, { text: '연구 결과 정리 위주로', done: false, depth: 1 }, { text: '밖에 나가기', done: true, depth: 0 }];
      day.body = day.body || { energy: '', mood: '', weight: '', water: '3', steps: '' };
      if (!state.snap.trend) state.snap.trend = {
        weeks: [61.2, 61.0, null, 61.3, 61.1, 60.9, 60.9, 60.6, 60.4, 60.5].map((avg, i) => ({ mon: addDaysStr(mon, -7 * (9 - i)), avg, n: avg ? 5 : 0 })), floor7: 60.1,
        path: { from: addDaysStr(t0, -3), fromKg: 60.6, to: addDaysStr(t0, 40), toKg: 58.5 }, waterGoal: 7, exGoal: 2,
        week: Array.from({ length: 7 }, (_, i) => ({ date: addDaysStr(mon, i), water: [7, 4, 7, 2, 0, 0, 0][i], steps: [6200, 0, 8100, 10400, 0, 0, 0][i], ex: i === 3 })) };
      if (q.get('pdone')) {
        const id = `${t0}-${q.get('pdone')}`;
                state.pdone = { id, size: 'full', note: '데이터마이닝', paper: true };
      }
    }
    if (q.get('run')) {
      const delays = +q.get('delays') || 0;
      state.run = q.get('phase') === 'run' ? { tid: q.get('run'), phase: 'run', endAt: now + runMs(), startedAt: now, praise: PRAISE.quick[0], delays, delaysTotal: delays }
        : { tid: q.get('run'), phase: 'count', countAt: now + LAUNCH.count * 1000, delays, delaysTotal: delays };
    }
    // 앱 v39 확인용: &mockchat=1 → 같은 주소의 가짜 API(/mock/v1/messages, 개발 서버만) · &coachsay=하기 싫어요 → 코치 화면에서 그 말로 시작
    if (q.get('mockchat')) { C.CHAT_API = '/mock/v1/messages'; chat.apiKey = async () => 'sk-ant-mock'; ls.set('chat.convs', []); ls.set('chat.cur', null); ls.set('focus', null); }
    // 앱 v59 확인용: &fit=1 → 지어낸 장소·지침·기록으로 운동 코치 화면
    if (q.get('fit')) {
      state.snap.fit = { groups: [{ name: '나갈 만해요', items: [{ place: '예시 공원', text: '예시 공원까지 가서 걷기', min: 30 }] }, { name: '귀찮아요', items: [{ place: '예시 카페', text: '예시 카페까지 걸어갔다 오기', min: 20 }, { place: '예시 빵집', text: '예시 빵집까지 걸어갔다 오기', min: 20 }] }],
        rules: '(예시 지침)', record: '(예시 기록)', checks: [], moved: [], exp: { date: addDaysStr(today(), -2), text: `- 이번 주 실험: (예시) 물 한 잔 먼저 마시기\n- 오늘 할 행동: ${q.get('fitact') || '일어나서 물 한 잔'}\n- 확인할 날: ${addDaysStr(today(), +(q.get('fitdue') || 5))}` } };
      ls.set('fit.go', null); ls.set('fit.conv', null); location.hash = '#fit';
    }
    if (q.get('coachsay')) { location.hash = '#coach'; setTimeout(() => coachSend(q.get('coachsay'), q.get('coachsay')), 300); }
    // 앱 v40 확인용: &wk=1 → 지어낸 이번 주 목표 · &nudge=1 → 낮 알림 첫 화면 · &coachplay=say:하기 싫어요;say:뭘 할지 흐릿해요;do:0;go:coach;line:그림 1까지;check:했어요
    //   (say 말하기 · do 행동 버튼 k번 · go 화면 · line 확인 한 줄 · check 확인 칩 · act 버튼 이름 · past 지난 대화)
    if (q.get('wk')) { state.snap.week = isoWeek(today()); state.snap.weekGoals = [{ text: '선행연구 다섯 편 표로 정리', done: false, depth: 0 }, { text: '발표 자료 초안', done: false, depth: 0 }]; }
    if (q.get('nudge')) location.hash = '#nudge';
    // 앱 v43 확인용: &vision=1 → 지어낸 그림(실제 글 아님) · &five=1|eve|why → 5분 화면 · &fivestate=open|up|done|missed · &sun=1 → 미래 일기 요일
    ls.set('five', null); ls.set('five.hide', null);
    if (q.get('vision')) state.snap.vision = { lines: ['(예시) 아침에 걷고, 오후에는 내가 만들고 싶은 것을 만든다', '(예시) 배운 것을 내 말로 정리해 남에게 건넨다'], always: ['PC 앞에 앉아 하나 만들거나 고치기'] };
    if (q.get('sun')) C.VISION_WD = wdOf(today());
    if (q.get('fivestate')) {
      const fs = q.get('fivestate'), kind = q.get('fivekind') || 'week', ev = (type, payload, i) => ({ id: 'demoF' + i, ts: now - 1000 + i, date: today(), hm: nowHM(), type, payload, sent: true });
      state.events = [...state.events, ev('five-start', { fid: 'fdemo', act: kind === 'vision' ? '미래 일기 한 단락 쓰기' : kind === 'plan' ? '계획 세우기' : '발표 자료 초안', kind }, 0)];
      if (fs === 'done' || fs === 'missed') state.events.push(ev('five-end', { fid: 'fdemo', act: '발표 자료 초안', result: fs === 'done' ? '성공' : '못 했어요' }, 1));
      if (fs === 'open') ls.set('five', { date: today(), fid: 'fdemo', endAt: now + fiveMs(), pushId: null });
    }
    // &fiveplay=go;wait:1500;end:성공 → 5분 화면 버튼을 차례로 누른다 (go 시작 · other 다른 것 · end:결말 · week:이름 · why:글 · wait:ms). 끝나면 제목이 play-done
    if (q.get('fiveplay')) setTimeout(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      try {
      for (const step of q.get('fiveplay').split(';')) {
        const i = step.indexOf(':'), op = i < 0 ? step : step.slice(0, i), arg = i < 0 ? '' : step.slice(i + 1);
        if (op === 'wait') { await wait(+arg); continue; }
        if (op === 'week') { state.fiveEdit = true; drawFive(); $('#five-week-in').value = arg; await fiveClick({ act: 'five-week-add' }); }
        else if (op === 'why') { $('#five-why').value = arg; await fiveClick({ act: 'five-why-save' }); }
        else await fiveClick({ act: 'five-' + op, r: arg });
        await wait(300);
      }
      document.title = 'play-done:' + JSON.stringify((await idb.events()).map(e => [e.type, e.payload]));
      } catch (err) { document.title = 'play-error:' + (err && err.stack || err); }
    }, 400);
    if (q.get('five')) { if (q.get('five') === 'why') state.fiveWhy = true; if (q.get('fiveedit')) state.fiveEdit = true; location.hash = q.get('five') === 'eve' ? '#eve' : '#five'; }
    if (q.get('coachplay')) {
      if (q.get('nudge')) state.coachNudge = true;   // 아래에서 주소를 바로 바꾸면 #nudge 처리가 건너뛰어진다
      location.hash = '#coach';
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setTimeout(async () => {
        for (const step of q.get('coachplay').split(';')) {
          const i = step.indexOf(':'), op = i < 0 ? step : step.slice(0, i), arg = i < 0 ? '' : step.slice(i + 1);
          if (op === 'say') await coachSend(arg, coachConv() ? undefined : arg);
          else if (op === 'do') await coachDo(+arg);
          else if (op === 'go') location.hash = arg ? '#' + arg : '';
          else if (op === 'line') { const el = $('#coach-line') || $('#nudge-line'); if (el) el.value = arg; }
          else if (op === 'check') await coachCheck(arg);
          else if (op === 'act') await coachClick({ act: arg });
          else if (op === 'past') { state.coachPast = arg; await drawCoach(); }
          await wait(200);
        }
        document.title = 'play-done';
      }, 300);
    }
    if (!routeHash()) draw();
    if (q.get('settings')) { $('#settings').showModal(); drawChatKey(); }   // 앱 v38 확인용: &settings=1 → 설정 창(💬 코치 대화 칸)
    return;   // 미리보기는 IndexedDB를 기다리지 않고 바로
  }
  const justLoggedIn = await dbx.finishLogin();
  state.connected = !!(await idb.get('auth'));
  state.hasKey = !!(await idb.get('key'));
  if (justLoggedIn) { await record('hello', { ua: navigator.userAgent.slice(0, 80) }); toast('Dropbox에 연결됐어요'); }   // 앱 폴더가 이때 생긴다
  state.snap = (await idb.get('snapshot')) || null;   // 폰에 있는 요약으로 먼저 그린다 — Dropbox를 기다리면 약속·기록 칸이 늦게 뜬다
  render();
  await loadSnapshot();
  render();
  flush();
  prune();
  coachSweep();        // 답하지 않고 지나간 과업을 "답 없음"으로 닫는다
  fiveSweep();         // 시작만 하고 지나간 5분 행동도
  syncPromisePush();   // 꺼져 있던 동안 못 건 약속 푸시를 건다
  routeHash();         // 알림을 눌러 열렸으면 그 약속으로
})();

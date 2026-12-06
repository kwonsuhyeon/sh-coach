// 시작 화면: 하루에 처음 열 때 한 번만. 알림·Dropbox 연결처럼 주소에 값이 붙어 열리면 건너뜀
// 설치한 앱과 브라우저 탭은 따로 센다(탭에서 본 것이 앱의 그날 몫을 쓰지 않게)
(function () {
  var skip = false, HOLD = 1300;
  try {
    var app = (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    var d = new Date(), day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(), key = 'coach.splashDay.' + (app ? 'app' : 'web');
    skip = location.search.length > 1 || location.hash.length > 1 || localStorage.getItem(key) === day;
    if (!skip) localStorage.setItem(key, day);
  } catch (e) { skip = true; }
  if (skip) { document.documentElement.classList.add('no-splash'); return; }
  // 화면이 실제로 보인 뒤부터 시간을 센다(폰이 그리는 첫 화면에 가려진 동안 지나가 버리지 않게)
  var done = false;
  function start() {
    if (done || document.visibilityState !== 'visible') return;
    done = true;
    requestAnimationFrame(function () { setTimeout(function () { var el = document.getElementById('splash'); if (el) el.classList.add('out'); }, HOLD); });
  }
  document.addEventListener('DOMContentLoaded', start);
  document.addEventListener('visibilitychange', start);
  window.addEventListener('pageshow', start);
})();

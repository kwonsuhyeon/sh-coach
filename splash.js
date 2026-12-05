// 시작 화면: 하루에 처음 열 때 한 번만. 알림·Dropbox 연결처럼 주소에 값이 붙어 열리면 건너뜀
(function () {
  var skip = false;
  try {
    var d = new Date(), day = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    skip = location.search.length > 1 || location.hash.length > 1 || localStorage.getItem('coach.splashDay') === day;
    if (!skip) localStorage.setItem('coach.splashDay', day);
  } catch (e) { skip = true; }
  if (skip) document.documentElement.classList.add('no-splash');
})();

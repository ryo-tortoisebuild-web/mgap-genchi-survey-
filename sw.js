/* 最小Service Worker：ネットワーク優先＋オフライン時のみキャッシュ利用。
   （cache-firstだとアプリ更新が届かなくなるためnetwork-first）
   完全オフライン対応はスコープ外。失敗しても本体機能に影響しない */
var CACHE = 'genchi-survey-v54';
var CORE = [
  './',
  './index.html',
  './css/style.css?v=54',
  './css/print.css?v=47',
  './js/config.js',
  './js/constants.js',
  './js/store.js?v=53',
  './js/ui.js',
  './js/api.js?v=53',
  './js/sync.js?v=53',
  './js/project-history.js?v=53',
  './js/auth.js?v=53',
  './js/members.js',
  './js/trash.js',
  './js/backup.js?v=53',
  './js/pdf.js',
  './js/photo.js?v=48',
  /* PDF取り込み用（pdf.js本体）。現地がオフラインでも図面PDFを画像化できるよう先読みする */
  './js/vendor/pdfjs/pdf.min.js',
  './js/vendor/pdfjs/pdf.worker.min.js',
  './js/draw.js?v=48',
  './js/measure-rules.js?v=52',
  './js/measure-vision.js?v=43',
  './js/measure-viewport.js?v=32',
  './js/measure-sharing.js?v=52',
  './js/measure-estimates.js?v=54',
  './js/measure-quantities.js?v=54',
  './js/measure.js?v=52',
  './js/input.js?v=53',
  './js/editor.js',
  './js/card.js',
  './js/annotate.js?v=50',
  './js/output.js?v=48',
  './js/app.js',
  './manifest.webmanifest',
];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(CORE); }).catch(function () {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET') return;
  /* 同一オリジンのアプリ資産のみキャッシュ対象。
     APIやアップロード画像（別オリジン）はネットワーク直通（古い応答を返さない） */
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.endsWith('/api.php')) return;
  e.respondWith(
    fetch(e.request).then(function (res) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(e.request, copy); });
      return res;
    }).catch(function () {
      return caches.match(e.request);
    })
  );
});

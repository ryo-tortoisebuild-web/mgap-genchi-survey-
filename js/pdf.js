/* PDF取り込み：pdf.js でPDFの1ページ目だけをcanvasに描画し、写真とまったく同じ
   経路（自動圧縮・保存・表示・同期）へ渡す。PDFファイル自体はサーバーへ送らない。
   pdf.js本体（約1.5MB）は初回のPDF選択時にだけ読み込む（通常利用の初期表示を重くしない） */
window.App = window.App || {};

(function () {
  /* 図面の文字・線が判読できるように、写真(長辺1280px)より高い解像度で描く。
     A4・A3など一般的な用紙では長辺が約1900pxになる。
     長辺ではなく「総画素数」を基準にするのは、細長いページ（Web画面を印刷したPDF等）で
     横方向がつぶれて読めなくなるのを防ぐため。用紙の形が変わってもデータ量は一定になる */
  var TARGET_PIXELS = 1900 * 1343;   /* ≒ A4を長辺1900pxで描いたときの画素数 */
  var MAX_SIDE = 4000;               /* canvasの安全上限（スマホのメモリ対策） */
  var QUALITY = 0.85;

  /* このスクリプト自身の位置からvendorの場所を決める。
     サブディレクトリ配信（GitHub Pages）でも file:// でも同じように解決できる */
  var here = (document.currentScript && document.currentScript.src) || '';
  var baseDir = here ? here.slice(0, here.lastIndexOf('/') + 1) : 'js/';
  var LIB_SRC = baseDir + 'vendor/pdfjs/pdf.min.js';
  var WORKER_SRC = baseDir + 'vendor/pdfjs/pdf.worker.min.js';

  var libPromise = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('PDF機能を読み込めませんでした（通信環境をご確認ください）')); };
      document.head.appendChild(s);
    });
  }

  function loadLib() {
    if (!libPromise) {
      libPromise = (window.pdfjsLib ? Promise.resolve() : loadScript(LIB_SRC)).then(function () {
        if (!window.pdfjsLib) throw new Error('PDF機能を読み込めませんでした');
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_SRC;
        return window.pdfjsLib;
      }).catch(function (err) {
        libPromise = null;   /* オフライン等で失敗しても、次回の選択でやり直せるようにする */
        throw err;
      });
    }
    return libPromise;
  }

  function readArrayBuffer(file) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () { resolve(fr.result); };
      fr.onerror = function () { reject(new Error('PDFファイルを読み込めませんでした')); };
      fr.readAsArrayBuffer(file);
    });
  }

  function friendlyError(err) {
    var name = (err && err.name) || '';
    if (name === 'PasswordException') return 'パスワード付きPDFは取り込めません';
    if (name === 'InvalidPDFException') return 'PDFとして読み込めませんでした（ファイルが壊れている可能性があります）';
    return (err && err.message) || 'PDFを画像にできませんでした';
  }

  /* PDF → { dataUrl, width, height, pageCount }。1ページ目のみを使う */
  function firstPageToDataUrlSized(file) {
    return Promise.all([loadLib(), readArrayBuffer(file)]).then(function (r) {
      var lib = r[0];
      return lib.getDocument({ data: new Uint8Array(r[1]), isEvalSupported: false }).promise;
    }).then(function (doc) {
      var pageCount = doc.numPages || 1;
      return doc.getPage(1).then(function (page) {
        var unit = page.getViewport({ scale: 1 });
        var scale = Math.sqrt(TARGET_PIXELS / (unit.width * unit.height));
        scale = Math.min(scale, MAX_SIDE / Math.max(unit.width, unit.height));
        var viewport = page.getViewport({ scale: scale });
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(viewport.width));
        canvas.height = Math.max(1, Math.round(viewport.height));
        var ctx = canvas.getContext('2d');
        /* PDFの地色は透明。そのままJPEGにすると透明部分が黒くなるので、先に白で塗る */
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        /* intent:'print' … 画像に焼くための描画。pdf.jsの通常描画(display)は
           requestAnimationFrame で進むため、タブが裏に回ると変換が止まったままになる。
           印刷用の描画パスはrAFを使わないので、裏に回っても最後まで変換できる */
        return page.render({ canvasContext: ctx, viewport: viewport, intent: 'print' }).promise.then(function () {
          var out = {
            dataUrl: canvas.toDataURL('image/jpeg', QUALITY),
            width: canvas.width,
            height: canvas.height,
            pageCount: pageCount,
          };
          page.cleanup();
          canvas.width = canvas.height = 0;   /* スマホのメモリを早めに解放する */
          return out;
        });
      }).then(function (out) {
        doc.destroy();
        return out;
      }, function (err) {
        doc.destroy();
        throw err;
      });
    }).catch(function (err) {
      throw new Error(friendlyError(err));
    });
  }

  App.pdf = {

    /* 選択されたファイルがPDFか。
       iOSの共有経由で File.type が空・独自値になることがあるため拡張子でも判定する */
    isPdfFile: function (file) {
      if (!file) return false;
      return /pdf/i.test(file.type || '') || /\.pdf$/i.test(file.name || '');
    },

    firstPageToDataUrlSized: firstPageToDataUrlSized,
  };
})();

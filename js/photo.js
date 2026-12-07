/* 写真取り込み：canvasで縮小してJPEG(Base64)化 */
window.App = window.App || {};

(function () {
  function loadImage(url) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('画像を読み込めませんでした')); };
      img.src = url;
    });
  }

  function resizeImage(img, maxSide, quality) {
    maxSide = maxSide || 1280;
    quality = quality || 0.7;
    var scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    var w = Math.max(1, Math.round(img.naturalWidth * scale));
    var h = Math.max(1, Math.round(img.naturalHeight * scale));
    var canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    return { dataUrl: canvas.toDataURL('image/jpeg', quality), width: w, height: h };
  }

  async function withImage(file, useImage) {
    var url = URL.createObjectURL(file);
    try {
      return await useImage(await loadImage(url));
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  App.photo = {
    async detectMeasurementCandidates(photo, projectId, label) {
      var analyze = function (image) { return App.measureVision.analyze(image, label); };
      if (photo.dataUrl) return analyze(await loadImage(photo.dataUrl));
      try {
        var preview = await App.api.downloadPhotoSource(projectId, photo.id, false);
        return withImage(preview, analyze);
      } catch (error) {
        if (!(photo.original && photo.original.uploaded)) throw error;
        var original = await App.api.downloadPhotoOriginal(projectId, photo.id);
        return withImage(original, analyze);
      }
    },

    async renderMeasuredJpeg(photo, projectId, context) {
      var photoBlob;
      var src = photo.original && photo.original.dataUrl || photo.dataUrl;
      if (src) {
        photoBlob = await fetch(src).then(function (res) { return res.blob(); });
      } else {
        photoBlob = await App.api.downloadPhotoSource(projectId, photo.id, !!(photo.original && photo.original.uploaded));
      }
      return withImage(photoBlob, async function (image) {
        var scale = Math.min(1, 2400 / Math.max(image.naturalWidth, image.naturalHeight));
        var canvas = document.createElement('canvas');
        var width = canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        var height = Math.max(1, Math.round(image.naturalHeight * scale));
        var pad = Math.round(width * .035);
        var size = Math.max(10, Math.min(54, Math.round(width * .034)));
        var lineHeight = Math.ceil(size * 1.5);
        var title = context ? App.draw.wrapText(context.title, size, width - pad * 2) : [];
        var legend = context ? App.measureSharing.entries(photo, context.trade).flatMap(function (row) {
          return App.draw.wrapText(row.number + '  ' + row.text, size, width - pad * 2);
        }) : [];
        var top = title.length ? title.length * lineHeight + pad * 2 : 0;
        canvas.height = height + top + (legend.length ? legend.length * lineHeight + pad * 2 : 0);
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, canvas.height);
        ctx.drawImage(image, 0, top, width, height);
        var svg = App.draw.svgEl('svg', { width: width, height: height, viewBox: '0 0 ' + width + ' ' + height });
        if (context) {
          var notes = context.trade && (photo.annotations || {})[context.trade];
          if (notes && notes.length) {
            var w = photo.w || width, h = photo.h || height;
            var textLayer = App.draw.svgEl('g', { transform: 'scale(' + width / w + ' ' + height / h + ')' });
            App.draw.renderInto(textLayer, w, h, notes);
            svg.appendChild(textLayer);
          }
          App.measureSharing.drawMeasurements(svg, photo, width, height, context.trade);
          ctx.fillStyle = '#172f40';
          ctx.textBaseline = 'top';
          ctx.font = 'bold ' + size + 'px sans-serif';
          title.forEach(function (line, i) { ctx.fillText(line, pad, pad + i * lineHeight, width - pad * 2); });
          ctx.font = size + 'px sans-serif';
          legend.forEach(function (line, i) { ctx.fillText(line, pad, top + height + pad + i * lineHeight, width - pad * 2); });
        } else App.draw.renderInto(svg, width, height, App.measure.annotations(photo, width, height));
        var layer = new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml;charset=utf-8' });
        await withImage(layer, function (overlay) { ctx.drawImage(overlay, 0, top); });
        for (var quality of [0.92, 0.82, 0.68]) {
          var file = await new Promise(function (resolve) { canvas.toBlob(resolve, 'image/jpeg', quality); });
          if (file && file.size <= 5 * 1024 * 1024) return file;
        }
        throw new Error('寸法入り画像をDriveに送れるサイズで作れませんでした');
      });
    },

    prepareMeasurement: function (file, label) {
      return withImage(file, async function (img) {
        var preview = resizeImage(img, 1280, 0.82);
        var candidates = [];
        var analysisFailed = false;
        try {
          candidates = await App.photo.detectMeasurementCandidates(preview, undefined, label);
        } catch (error) {
          analysisFailed = true;
        }
        var original = await new Promise(function (resolve, reject) {
          var reader = new FileReader();
          reader.onload = function () { resolve(reader.result); };
          reader.onerror = function () { reject(new Error('元写真を読み込めませんでした')); };
          reader.readAsDataURL(file);
        });
        return {
          photo: {
            id: App.uid('ph'), dataUrl: preview.dataUrl, caption: '',
            w: preview.width, h: preview.height, annotations: {}, excludedFor: [],
            original: { name: file.name, type: file.type, bytes: file.size, dataUrl: original },
            measurements: []
          },
          candidates: candidates, analysisFailed: analysisFailed
        };
      });
    },
    /* File → 縮小済みJPEG dataURL（長辺maxSide px） */
    fileToDataUrl: function (file, maxSide, quality) {
      return App.photo.fileToDataUrlSized(file, maxSide, quality).then(function (r) { return r.dataUrl; });
    },

    /* File → { dataUrl, width, height }（間取り背景など、実寸が必要な場面用）。
       PDFは1ページ目だけをブラウザ内で画像化してから返す。以降は写真と同じ扱いになるため、
       保存形式・サーバーAPI・表示側はいっさい変わらない。
       PDFは図面の文字・線を判読できるよう、写真より高い解像度で描く（js/pdf.js が決める）ので
       maxSide / quality は使わない。多ページPDFでは pageCount も返る */
    fileToDataUrlSized: function (file, maxSide, quality) {
      if (App.pdf && App.pdf.isPdfFile(file)) return App.pdf.firstPageToDataUrlSized(file);
      return withImage(file, function (img) { return resizeImage(img, maxSide, quality); });
    },

    /* 取り込み対象として扱えるファイルか（画像またはPDF）。
       iOS対策：type が空の File も受け入れる（accept=image/* 経由や一部の共有元で
       File.type が空になることがあるため） */
    isImportable: function (file) {
      if (!file) return false;
      if (App.pdf && App.pdf.isPdfFile(file)) return true;
      return !file.type || file.type.indexOf('image/') === 0;
    },

    /* このファイル群にPDFが含まれるか（取り込み中メッセージの出し分け用） */
    hasPdf: function (fileList) {
      return Array.prototype.slice.call(fileList || []).some(function (f) {
        return App.pdf && App.pdf.isPdfFile(f);
      });
    },

    /* 複数の画像/PDF File → 写真オブジェクト配列（縮小・圧縮・実寸付き）。
       ファイル選択・ドラッグ&ドロップ共用。PDFは1ページ目だけを画像化して同じ形で入る。
       読み込めない1枚はスキップして継続する。
       返す配列には結果の内訳を付ける（呼び出し側が実際の成否を表示するため）：
         .skipped  … 取り込めなかった件数（対象外の種類＋読み込み失敗）
         .multiPage … 2ページ以上あり1ページ目だけを使ったPDFの件数
         .lastError … 最後に発生したエラーメッセージ（無ければ null） */
    importFiles: function (fileList) {
      var all = Array.prototype.slice.call(fileList || []);
      var files = all.filter(App.photo.isImportable);
      var out = [];
      out.skipped = all.length - files.length;
      out.multiPage = 0;
      out.lastError = null;
      var chain = Promise.resolve();
      files.forEach(function (file) {
        chain = chain.then(function () {
          return App.photo.fileToDataUrlSized(file, 1280, 0.65).then(function (r) {
            out.push({ id: App.uid('ph'), dataUrl: r.dataUrl, caption: '', w: r.width, h: r.height, annotations: {}, excludedFor: [] });
            if (r.pageCount > 1) out.multiPage++;
          }).catch(function (err) {
            /* この1枚は読み込み失敗→スキップして継続。件数と理由は呼び出し側に返す */
            out.skipped++;
            out.lastError = (err && err.message) || null;
          });
        });
      });
      return chain.then(function () { return out; });
    },

    /* importFiles の結果 → 表示文。成功件数だけを主張せず、失敗・PDFの扱いも併記する */
    resultMessage: function (out) {
      var parts = [];
      if (out.length) parts.push('写真を追加しました（' + out.length + '枚）');
      if (out.multiPage) parts.push('PDFは1ページ目のみ使用（' + out.multiPage + '件）');
      if (out.skipped) {
        parts.push('⚠ ' + out.skipped + '件は取り込めませんでした' + (out.lastError ? '：' + out.lastError : ''));
      }
      return parts.join(' ／ ');
    },

    /* 写真オブジェクトの実ピクセル寸法(w,h)を保証して返す。
       旧データ(w/h無し)は表示用の画像を読み込んで補完する。
       書き込みレイヤーのviewBox座標系に使用 */
    ensureDims: function (photo) {
      if (photo.w && photo.h) return Promise.resolve({ w: photo.w, h: photo.h });
      return loadImage(App.photoSrc(photo)).then(function (img) {
        photo.w = img.naturalWidth || 1000;
        photo.h = img.naturalHeight || 750;
        return { w: photo.w, h: photo.h };
      });
    },
  };
})();

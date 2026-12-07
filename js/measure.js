/* 撮影・添付 → 解析候補の確認 → 写真と実測値を撮影ポイントに保存。 */
window.App = window.App || {};

(function () {
  var measuredColor = '#e53935';
  var pendingColor = '#b5e7ff';
  var format = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 3 });
  var list, pointSelect, status, cameraButton, filesButton;
  var pointByProject = {};
  var exportResult = null;
  var exportRequest = 0;
  var exportErrors = {
    case_missing: '案件情報からDriveの保存先を決められません',
    case_ambiguous: '同じ名前の画像が複数あります',
    folder_ambiguous: 'Driveに同名フォルダが複数あります',
    binding_changed: '登録済みの案件・フォルダを確認してください',
    folder_access: 'Driveの保存先への接続を確認してください · 写真はアプリに保存済み',
    drive_root: 'Driveの案件管理フォルダ設定を確認してください',
    drive_account: 'Driveの連携アカウントと権限を確認してください · 写真はアプリに保存済み',
    image_missing: '採寸画像を確認できません。採寸画面から保存し直してください',
    drive: 'Driveへの保存を再試行します',
    transient: '通信を再試行します'
  };

  function exportLabel(photo, projectId) {
    if (!App.api.enabled()) return '端末内に保存済み';
    if (!(App.state.project.caseLink && App.state.project.caseLink.signature)) return 'Drive保存には案件の選択が必要です';
    if (!exportResult || exportResult.projectId !== projectId) return 'Drive連携を確認中';
    var result = exportResult.response;
    if ((!result.ok && result.status === 404) || (result.ok && !result.enabled)) return 'Drive連携は未設定';
    if (!result.ok) return 'Drive連携の状態を取得できません';
    var pilotIds = result.pilotNotionPageIds || [result.pilotNotionPageId];
    if (result.pilot && !pilotIds.includes(App.state.project.caseLink.notionPageId)) return '試験対象外 · アプリに保存済み';
    var status = result.photos[photo.id];
    if (!status || status.marker !== photo.measurementRevision) return 'Drive保存待ち';
    if (status.done) return 'Drive保存済み';
    var detail = exportErrors[status.error];
    return detail || 'Drive保存待ち';
  }

  function updateDrivePhotoLink(link) {
    var projectId = link.dataset.projectId;
    var photoId = link.dataset.drivePhoto;
    var result = exportResult && exportResult.projectId === projectId ? exportResult.response : null;
    var status = result && result.ok && result.photos?.[photoId];
    var entry = App.store.currentProjectId() === projectId && App.store.getPhoto(photoId);
    var fileId = status && status.fileId;
    if (!entry || !fileId || !/^[A-Za-z0-9_-]{1,128}$/.test(fileId)) {
      link.hidden = true;
      link.removeAttribute('href');
      return;
    }
    var latest = status.done && status.marker === entry.photo.measurementRevision;
    var text = latest ? 'Drive版を開く' : 'Drive前版を開く';
    link.href = 'https://drive.google.com/file/d/' + encodeURIComponent(fileId) + '/view';
    link.textContent = text;
    link.setAttribute('aria-label', App.measureSharing.location(entry.element, entry.photo) + 'の' + text + '（新しいタブ）');
    link.hidden = false;
  }

  function drivePhotoLink(projectId, photoId) {
    var link = document.createElement('a');
    link.className = 'btn btn-small measure-photo-drive';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.projectId = projectId;
    link.dataset.drivePhoto = photoId;
    updateDrivePhotoLink(link);
    return link;
  }

  function updateDriveControls() {
    var project = App.state.project;
    var caseButton = document.getElementById('measure-case');
    caseButton.textContent = project.caseLink && project.caseLink.signature ? '案件設定' : 'Notionの案件を選ぶ';
    var result = exportResult && exportResult.projectId === project.id && exportResult.response;
    var folder = document.getElementById('measure-drive-folder');
    var id = result && result.folderId;
    folder.hidden = !id;
    if (id) {
      folder.href = 'https://drive.google.com/drive/folders/' + encodeURIComponent(id);
      folder.textContent = result.appFolderId ? 'Driveの現調アプリ写真を開く' : 'Driveの現調写真を開く';
    }
    var setup = document.getElementById('measure-drive-setup');
    var caseId = project.caseLink && project.caseLink.notionPageId;
    var needsSetup = result && result.ok && result.enabled &&
      (result.pilotDriveSetupCaseIds || []).includes(caseId) &&
      (!id || Object.values(result.photos).some(function (entry) { return entry.error === 'folder_access'; }));
    setup.hidden = !needsSetup;
    if (needsSetup) setup.href = 'drive-folder-connect.php?case=' + encodeURIComponent(caseId);
    else setup.removeAttribute('href');
    var needsReview = result && result.ok && !result.pilot && Object.values(result.photos).some(function (entry) {
      return !entry.done && ['folder_ambiguous', 'case_missing'].concat(id ? [] : ['binding_changed']).indexOf(entry.error) !== -1;
    });
    document.getElementById('measure-folder-confirm').hidden = !needsReview;
  }

  function confirmDriveFolder() {
    var projectId = App.store.currentProjectId();
    var box = document.createElement('div');
    box.innerHTML = '<h2 class="modal-title">Driveの保存先を確認</h2>' +
      '<label class="field">案件・現調写真・現調アプリ写真のフォルダURL<input type="url" data-folder></label>' +
      '<p class="muted">新規の採寸写真は「現調写真」の中にある「現調アプリ写真」に保存します。</p>' +
      '<p class="measure-error" role="alert" data-error hidden></p>' +
      '<div class="modal-actions"><button type="button" class="btn" data-close>キャンセル</button>' +
      '<button type="button" class="btn btn-primary" data-save>この案件フォルダを使う</button></div>';
    var overlay = App.ui.openModal(box);
    box.querySelector('[data-close]').onclick = function () { App.ui.closeModal(overlay); };
    box.querySelector('[data-save]').onclick = function () {
      var match = box.querySelector('[data-folder]').value.trim().match(/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([a-z0-9_-]{1,128})(?:[/?#].*)?$/i);
      if (!match) {
        var error = box.querySelector('[data-error]');
        error.textContent = 'Driveの案件フォルダのURLを入力してください';
        error.hidden = false;
        return;
      }
      if (App.store.currentProjectId() !== projectId) return;
      App.state.project.driveFolderOverride = match[1];
      App.store.commit();
      App.ui.closeModal(overlay);
    };
  }

  async function refreshExportStatus() {
    if (!App.api.enabled() || !App.api.getToken() || App.ui.currentTab() !== 'measure' || App.input.isWaitingForProject()) return;
    var projectId = App.store.currentProjectId();
    var request = ++exportRequest;
    var response = await App.api.call('measurement_status', { query: { projectUid: projectId } });
    if (request !== exportRequest || App.store.currentProjectId() !== projectId) return;
    exportResult = { projectId: projectId, response: response };
    updateDriveControls();
    list.querySelectorAll('[data-export-photo]').forEach(function (label) {
      var entry = App.store.getPhoto(label.dataset.exportPhoto);
      if (entry) label.textContent = exportLabel(entry.photo, projectId);
    });
    document.querySelectorAll('[data-drive-photo]').forEach(updateDrivePhotoLink);
  }
  var processing = false;

  function dimension(record, width, height, hideLabel) {
    var measured = App.measureRules.measured(record);
    return {
      id: record.id, type: 'dim', doubleArrow: true, hideLabel: hideLabel,
      x1: record.a[0] * width, y1: record.a[1] * height,
      x2: record.b[0] * width, y2: record.b[1] * height,
      color: measured ? measuredColor : pendingColor,
      width: record.lineWidth,
      strokeScale: 0.5,
      textWeight: record.textWeight,
      text: measured ? App.measureSharing.valueLabel(record) : ''
    };
  }

  function parseMillimetres(value, ruleId) {
    var normalized = value.normalize('NFKC').trim().toLowerCase();
    if (!normalized) return null;
    var match = normalized.match(/^((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,3})?)\s*(mm|m)?$/);
    if (!match) return NaN;
    var amount = Number(match[1].replace(/,/g, '')) * (match[2] === 'm' ? 1000 : 1);
    var rule = App.measureRules.get(ruleId);
    return (amount > 0 || amount === 0 && rule && rule.allowZero) && amount <= 999999 ? Math.round(amount * 1000) / 1000 : NaN;
  }

  function button(label, action, classes) {
    var node = document.createElement('button');
    node.type = 'button';
    node.className = classes || 'btn';
    node.textContent = label;
    node.addEventListener('click', action);
    return node;
  }

  function openOriginal(photo, projectId) {
    var dialog = document.createElement('dialog');
    dialog.className = 'measure-original-preview';
    dialog.setAttribute('aria-labelledby', 'measure-original-title');
    dialog.innerHTML = '<h1 id="measure-original-title">元写真</h1>' +
      '<p data-status role="status"></p><img alt="採寸の元写真" hidden>' +
      '<div class="measure-original-actions"><button class="btn" type="button" data-retry hidden>再読み込み</button>' +
      '<a class="btn btn-primary" data-download hidden>元写真を保存</a>' +
      '<form method="dialog"><button class="btn" autofocus>閉じる</button></form></div>';
    var status = dialog.querySelector('[data-status]'), image = dialog.querySelector('img');
    var retry = dialog.querySelector('[data-retry]'), download = dialog.querySelector('[data-download]');
    var url = null;
    async function load() {
      retry.hidden = true;
      status.textContent = '元写真を読み込み中…';
      try {
        var src = photo.original.dataUrl;
        if (src && !/^data:(image\/[a-z0-9.+-]+|application\/octet-stream);base64,/i.test(src)) {
          throw new Error('画像形式が不正です');
        }
        var file = src ? await fetch(src).then(function (response) { return response.blob(); }) :
          await App.api.downloadPhotoOriginal(projectId, photo.id);
        if (!dialog.open) return;
        if (!file.size) throw new Error('元写真が空です');
        var mime = photo.original.type || '';
        if (!file.type.startsWith('image/') && /^image\/[a-z0-9.+-]+$/i.test(mime)) {
          file = file.slice(0, file.size, mime);
        }
        url = URL.createObjectURL(file);
        download.href = url;
        download.download = photo.original.name || '元写真';
        download.hidden = false;
        image.src = url;
      } catch (_) {
        if (!dialog.open) return;
        status.textContent = '元写真を取得できませんでした。接続を確認して再読み込みしてください。';
        retry.hidden = false;
      }
    }
    image.addEventListener('load', function () {
      status.textContent = '';
      image.hidden = false;
    });
    image.addEventListener('error', function () {
      status.textContent = 'このブラウザーでは表示できない画像です。「元写真を保存」から取得できます。';
    });
    retry.addEventListener('click', load);
    dialog.addEventListener('close', function () {
      if (url) URL.revokeObjectURL(url);
      dialog.remove();
    });
    document.body.appendChild(dialog);
    dialog.showModal();
    load();
  }

  function renderGallery() {
    var projectId = App.store.currentProjectId();
    var points = App.state.elements;
    var remembered = pointByProject[projectId];
    var point = points.find(function (item) { return item.id === remembered; }) || points[0];
    updateDriveControls();
    pointSelect.replaceChildren();
    if (App.input.isWaitingForProject()) {
      pointSelect.add(new Option('リンク先の物件を確認中', ''));
      pointSelect.disabled = cameraButton.disabled = filesButton.disabled = true;
      document.getElementById('measure-add-point').disabled = true;
      list.replaceChildren();
      status.textContent = 'リンク先の物件がまだ開かれていません。同期するか、物件一覧から選んでください。';
      return;
    }
    if (pointSelect.disabled && !processing) status.textContent = '';
    document.getElementById('measure-add-point').disabled = false;
    if (!point) {
      pointSelect.add(new Option('撮影ポイントを追加してください', ''));
    } else {
      points.forEach(function (item) { pointSelect.add(new Option(item.label || '名称未設定', item.id)); });
      pointSelect.value = point.id;
      pointByProject[projectId] = point.id;
    }
    pointSelect.disabled = processing || !point;
    cameraButton.disabled = filesButton.disabled = processing || !point;
    list.replaceChildren();
    if (!point) return;
    if (!point.photos.length) {
      var empty = document.createElement('p');
      empty.className = 'empty-note';
      empty.textContent = 'この撮影ポイントに写真はありません';
      list.appendChild(empty);
      return;
    }
    point.photos.forEach(function (photo, index) {
      var entry = document.createElement('article');
      entry.className = 'measure-photo-card';
      var thumb = document.createElement('img');
      thumb.src = App.photoSrc(photo);
      thumb.alt = '';
      thumb.loading = 'lazy';
      var saved = photo.measurements || [];
      var count = saved.length;
      var unclassified = saved.filter(function (record) { return !App.measureRules.get(record.ruleId); }).length;
      var text = document.createElement('div');
      text.className = 'measure-photo-summary';
      text.textContent = '写真 ' + (index + 1) + ' · 寸法 ' + count + ' 件' +
        (unclassified ? ' · 未分類 ' + unclassified + ' 件' : '');
      if (photo.caption) {
        var caption = document.createElement('strong');
        caption.className = 'measure-recipients';
        caption.textContent = photo.caption;
        text.appendChild(caption);
      }
      var recipients = document.createElement('small');
      recipients.className = 'measure-recipients muted';
      var names = App.store.photoRecipients(point, photo).map(App.tradeLabel);
      recipients.textContent = names.length ? names.join('、') : '依頼先未選択';
      text.appendChild(recipients);
      if (photo.measurementRevision) {
        var exported = document.createElement('small');
        exported.className = 'measure-recipients muted';
        exported.dataset.exportPhoto = photo.id;
        exported.textContent = exportLabel(photo, projectId);
        text.appendChild(exported);
      }
      var edit = button('採寸を開く', function () {
        editPhoto(photo, [], { projectId: projectId, pointId: point.id, label: point.label, isNew: false });
      }, 'btn btn-small');
      var sharePhoto = button('写真設定・依頼先', function () {
        App.measureSharing.open(projectId, point, photo);
      }, 'btn btn-small');
      entry.append(thumb, text, edit, sharePhoto);
      if (photo.measurementRevision) entry.appendChild(drivePhotoLink(projectId, photo.id));
      if (photo.original && (photo.original.dataUrl || photo.original.uploaded)) {
        entry.appendChild(button('元写真', function () { openOriginal(photo, projectId); }, 'btn btn-small'));
      }
      list.appendChild(entry);
    });
  }

  function editPhoto(photo, candidates, context) {
    var pointRecord = App.store.getElement(context.pointId);
    if (App.store.currentProjectId() !== context.projectId || !pointRecord) {
      return Promise.reject(new Error('取り込みを始めた撮影ポイントを開いてください'));
    }
    return new Promise(function (resolve) {
      var width = photo.w || 1000, height = photo.h || 750;
      var knownParts = App.measureRules.parts(pointRecord, photo.id);
      var photoIndex = pointRecord.photos.findIndex(function (item) { return item.id === photo.id; });
      photoIndex = (photoIndex < 0 ? pointRecord.photos.length : photoIndex) + 1;
      function setRule(record, ruleId, partNumber) {
        var rule = App.measureRules.get(ruleId);
        if (!rule) {
          delete record.ruleId;
          delete record.partId;
          delete record.partName;
          return;
        }
        var group = App.measureRules.groups.find(function (item) { return item.id === rule.group; });
        var oldRule = App.measureRules.get(record.ruleId);
        record.ruleId = rule.id;
        if (oldRule && oldRule.group === rule.group && record.partId) return;
        var number = partNumber || 1;
        var prefix = photo.id + ':' + rule.group + ':';
        // 分類を付け直すときは、同じ項目のある部位に自動で重ねない。
        if (!partNumber) {
          while (records.some(function (item) {
            return item !== record && item.ruleId === ruleId && item.partId === prefix + number;
          })) number++;
        }
        record.partId = prefix + number;
        record.partName = group.label + ' ' + number + '（写真 ' + photoIndex + '）';
      }
      function editableRecord(record) {
        return Object.assign({}, record, { id: record.id || App.uid('m'), a: record.a.slice(), b: record.b.slice(),
          draft: Number.isFinite(record.mm) ? String(record.mm) : '', mm: record.mm ?? null });
      }
      function editableCandidate(candidate) {
        var record = editableRecord(candidate);
        record.candidateEndpoints = candidate.candidateEndpoints || { a: candidate.a, b: candidate.b };
        setRule(record, candidate.ruleId, candidate.partNumber);
        return record;
      }
      var records = (photo.measurements || []).map(editableRecord);
      records.push.apply(records, candidates.map(editableCandidate));
      var photoSettings = { pointId: context.pointId, caption: photo.caption || '',
        recipients: context.isNew ? [] : App.store.photoRecipients(pointRecord, photo), selections: photo.dimensionSelections };
      var selected = null, adding = false, firstPoint = null, saving = false, zoomScale = 1;
      var candidateMode = 'parts';
      var pendingRule = '', pendingPart = null, adjusting = false, activeEnd = 'a', showNudge = false;
      var matchedRules = new Map();
      var originalRequested = false, originalUrl = null, closed = false;
      var detecting = false, analysisFailed = context.analysisFailed, detectionNote = '';
      var box = document.createElement('div');
      box.className = 'measure-editor';
      box.innerHTML =
        '<header class="measure-editor-top"><strong data-point id="measure-editor-title"></strong>' +
        '<button type="button" class="btn" data-close>閉じる</button>' +
        '<button type="button" class="btn btn-primary" data-save>物件に保存</button></header>' +
        '<div class="measure-workspace"><div class="measure-canvas">' +
        '<div class="measure-photo-controls"><div class="measure-zoom" data-zoom role="group" aria-label="写真の表示倍率">' +
        '<button type="button" class="btn" data-zoom-out aria-label="縮小">−</button>' +
        '<span data-zoom-label>100%</span><button type="button" class="btn" data-zoom-in aria-label="拡大">＋</button>' +
        '<button type="button" class="btn" data-zoom-reset>全体表示</button></div>' +
        '<button type="button" class="btn" data-add>＋ 寸法</button>' +
        '<button type="button" class="btn" data-adjust aria-expanded="false" aria-controls="measure-adjust-panel" hidden>端を調整</button>' +
        '<details class="measure-menu" data-menu><summary class="btn">メニュー</summary>' +
        '<div class="measure-menu-content">' +
        '<button type="button" class="btn" data-photo-settings>写真設定・依頼先</button>' +
        '<label class="measure-template">候補の表示<select data-guides>' +
        '<option value="parts">採寸箇所の候補</option><option value="all">すべての候補（参考線を含む）</option>' +
        '<option value="measured">入力済みのみ</option></select></label>' +
        '<button type="button" class="btn measure-touch-nudge" data-toggle-nudge hidden>ボタンで微調整</button>' +
        '<details class="measure-editor-options" data-fields hidden><summary>選んだ線の設定</summary>' +
        '<div class="measure-edit-field"><p class="measure-rule-guide" id="measure-rule-guide" data-rule-guide hidden></p>' +
        '<div data-share-name><label data-name-label><span data-name-caption>共有用の寸法名</span>' +
        '<input type="text" maxlength="80" enterkeyhint="done" data-name></label></div>' +
        '<label data-part-field hidden>同じ部位にまとめる<select data-part></select></label>' +
        '<div class="measure-style-fields">' +
        '<label>線の太さ<select data-line-width><option value="thin">細い</option>' +
        '<option value="medium">標準</option><option value="thick">太い</option></select></label>' +
        '<label>数字の太さ<select data-text-weight><option value="normal">普通</option>' +
        '<option value="bold">太字</option></select></label></div>' +
        '<button type="button" class="btn btn-danger" data-remove>選んだ寸法を削除</button></div></details>' +
        '<details class="measure-editor-options" data-tools><summary>候補の追加・再検出</summary><div class="measure-extra-tools">' +
        '<label class="measure-template">項目を選んで線を追加<select data-template></select></label>' +
        '<label class="measure-template">再検出する対象<select data-detect-target>' +
        '<option value="">自動（すべて）</option><option value="天井">天井面</option>' +
        '<option value="窓枠">窓・窓枠</option><option value="建具">建具・出入口</option></select></label>' +
        '<button type="button" class="btn" data-detect>候補を再検出</button>' +
        '<details class="measure-share" data-unlocated hidden><summary>位置を指定して追加</summary>' +
        '<div class="tag-grid" data-unlocated-options></div></details></div></details></div></details></div>' +
        '<div class="measure-viewport" data-viewport><div class="measure-stage" data-stage>' +
        '<img alt="採寸する写真" draggable="false">' +
        '<svg aria-hidden="true"></svg><div class="measure-pins"></div>' +
        '<button type="button" class="measure-grip" data-grip="a" aria-label="矢印の端Aを動かす"><span>A</span></button>' +
        '<button type="button" class="measure-grip" data-grip="b" aria-label="矢印の端Bを動かす"><span>B</span></button>' +
        '<button type="button" class="measure-grip" data-grip="move" aria-label="矢印全体を動かす"><span>↔</span></button></div></div>' +
        '<p class="measure-hint" data-hint role="status"></p>' +
        '<button type="button" class="btn measure-reference" data-show-reference hidden>参考線を表示</button></div>' +
        '<aside class="measure-panel" data-panel hidden>' +
        '<p class="measure-error" id="measure-value-error" data-error role="alert" hidden></p>' +
        '<div class="measure-entry" data-entry>' +
        '<label>採寸項目<select data-rule aria-describedby="measure-rule-guide"></select></label>' +
        '<div class="measure-custom-name" data-custom-name hidden></div>' +
        '<label data-value-field>実測値（mm）<input type="text" inputmode="decimal" enterkeyhint="done" maxlength="16" ' +
        'placeholder="例 1650" aria-describedby="measure-value-error" data-value></label>' +
        '<button type="button" class="btn btn-primary measure-entry-done" data-entry-done>入力終了</button></div>' +
        '<div class="measure-nudge" id="measure-adjust-panel" data-adjust-panel hidden>' +
        '<div role="group" aria-label="調整する端">' +
        '<button type="button" class="btn" data-end="a" aria-pressed="true">端A</button>' +
        '<button type="button" class="btn" data-end="b" aria-pressed="false">端B</button></div>' +
        '<div role="group" aria-label="選んだ端を微調整">' +
        '<button type="button" class="btn" data-nudge="-1,0" aria-label="左へ微調整">←</button>' +
        '<button type="button" class="btn" data-nudge="1,0" aria-label="右へ微調整">→</button>' +
        '<button type="button" class="btn" data-nudge="0,-1" aria-label="上へ微調整">↑</button>' +
        '<button type="button" class="btn" data-nudge="0,1" aria-label="下へ微調整">↓</button></div></div></aside></div>';
      var find = function (selector) { return box.querySelector(selector); };
      var viewport = find('[data-viewport]'), stage = find('[data-stage]');
      var image = find('img'), svg = find('svg'), pins = find('.measure-pins');
      var fields = find('[data-fields]'), nameInput = find('[data-name]'), valueInput = find('[data-value]');
      var entry = find('[data-entry]'), customName = find('[data-custom-name]'), nameLabel = find('[data-name-label]');
      var entryDone = find('[data-entry-done]'), adjust = find('[data-adjust]'), menu = find('[data-menu]');
      var endButtons = Array.from(box.querySelectorAll('[data-end]'));
      var gripGuides = App.draw.svgEl('g');
      var markerGuides = App.draw.svgEl('g');
      var visual = window.visualViewport;
      var viewportFrame = 0;
      var lineWidthInput = find('[data-line-width]'), textWeightInput = find('[data-text-weight]');
      var ruleInput = find('[data-rule]'), templateInput = find('[data-template]'), partInput = find('[data-part]');
      var error = find('[data-error]'), save = find('[data-save]'), add = find('[data-add]');
      var detect = find('[data-detect]'), guidesToggle = find('[data-guides]');
      var closeButton = find('[data-close]'), remove = find('[data-remove]');
      var grips = Array.from(box.querySelectorAll('[data-grip]'));
      var markers = [];
      var frequentRules = ['wall.width', 'wall.height', 'ceiling.width', 'ceiling.depth',
        'opening.outerWidth', 'opening.outerHeight', 'opening.topGap', 'opening.sillDepth'];
      function appendRuleGroup(select, label, rules) {
        if (!rules.length) return;
        var group = document.createElement('optgroup');
        group.label = label;
        rules.forEach(function (rule) { group.append(new Option(rule.label, rule.id)); });
        select.append(group);
      }
      function ruleOptions(select, placeholder, matchedId) {
        select.replaceChildren(new Option(placeholder, ''));
        var frequent = frequentRules.filter(function (id) { return id !== matchedId; });
        if (matchedId) appendRuleGroup(select, 'この線の候補', [App.measureRules.get(matchedId)]);
        appendRuleGroup(select, 'よく使う項目', frequent.map(App.measureRules.get));
        App.measureRules.groups.forEach(function (group) {
          appendRuleGroup(select, group.label, group.rules.filter(function (rule) {
            return rule.id !== matchedId && !frequent.includes(rule.id);
          }));
        });
      }
      var suggestedRules = {
        '床から天井までの候補': 'wall.height',
        '天井面の幅候補': 'ceiling.width',
        '天井面の奥行き候補': 'ceiling.depth',
        '左縦枠の見付け幅候補': 'opening.leftFace',
        '右縦枠の見付け幅候補': 'opening.rightFace',
        '下枠の見付け高さ候補': 'opening.sillFace',
        '上枠の見付け高さ候補': 'opening.headFace'
      };
      function renderRuleOptions() {
        var match = matchedRules.get(selected.id);
        var suggested = match && match.ruleId || suggestedRules[selected.name];
        ruleOptions(ruleInput, '未分類（自由入力）', suggested);
        ruleInput.value = selected.ruleId || '';
      }
      ruleOptions(templateInput, '項目を選ぶ');
      function updatePhotoTitle() {
        var destination = App.store.getElement(photoSettings.pointId) || pointRecord;
        find('[data-point]').textContent = App.measureSharing.location(destination, { ...photo, caption: photoSettings.caption });
      }
      updatePhotoTitle();
      image.src = App.photoSrc(photo);
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
      var overlay = App.ui.openModal(box, { full: true, noBackdropClose: true });
      overlay.classList.add('measure-modal-overlay');
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-labelledby', 'measure-editor-title');

      function fitVisibleArea() {
        viewportFrame = 0;
        // ブラウザー自体を拡大している間は標準の画面拡大に任せる。
        var fitVisual = visual && Math.abs(visual.scale - 1) < .02;
        var visibleHeight = Math.round(fitVisual ? visual.height : window.innerHeight);
        overlay.classList.toggle('measure-short-view', visibleHeight < 365);
        overlay.style.setProperty('--measure-visible-height', visibleHeight + 'px');
        overlay.style.setProperty('--measure-visible-top', (fitVisual ? Math.max(0, Math.round(visual.offsetTop)) : 0) + 'px');
        var input = document.activeElement;
        if (input === valueInput || input === nameInput) {
          var clipped = input.getBoundingClientRect().bottom - box.getBoundingClientRect().bottom;
          if (clipped > 0) box.scrollTop += clipped + 6;
        }
      }
      function requestViewportFit() {
        if (!viewportFrame) viewportFrame = requestAnimationFrame(fitVisibleArea);
      }
      fitVisibleArea();
      window.addEventListener('resize', requestViewportFit);
      if (visual) {
        visual.addEventListener('resize', requestViewportFit);
        visual.addEventListener('scroll', requestViewportFit);
      }

      function position(node, point) {
        node.style.left = (point[0] * 100) + '%';
        node.style.top = (point[1] * 100) + '%';
      }
      function limited(n, padding) { return Math.max(padding || 0, Math.min(1 - (padding || 0), n)); }

      function placeMarkers() {
        markerGuides.replaceChildren();
        var rect = stage.getBoundingClientRect(), view = viewport.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        var left = Math.max(rect.left, view.left), right = Math.min(rect.right, view.right);
        var top = Math.max(rect.top, view.top), bottom = Math.min(rect.bottom, view.bottom);
        var occupied = grips.filter(function (grip) { return !grip.hidden; }).map(function (grip) {
          var g = grip.getBoundingClientRect();
          return { px: g.x + g.width / 2, py: g.y + g.height / 2, w: g.width, h: g.height };
        });

        function screenArrow(record) {
          return {
            x1: rect.left + record.a[0] * rect.width, y1: rect.top + record.a[1] * rect.height,
            x2: rect.left + record.b[0] * rect.width, y2: rect.top + record.b[1] * rect.height
          };
        }
        var measuredArrows = markers.filter(function (marker) { return marker.details; }).map(function (marker) {
          return screenArrow(marker.record);
        });

        function findPosition(marker, size, expanded, wideSearch) {
          var a = marker.record.a, b = marker.record.b;
          var dx = (b[0] - a[0]) * rect.width, dy = (b[1] - a[1]) * rect.height;
          var length = Math.hypot(dx, dy) || 1;
          var ux = dx / length, uy = dy / length;
          var [w, h] = size;
          function fits(px, py) {
            return px - w / 2 >= left && px + w / 2 <= right && py - h / 2 >= top && py + h / 2 <= bottom &&
              !occupied.some(function (used) {
                return used !== marker.position && Math.abs(px - used.px) < (w + used.w) / 2 + 4 &&
                  Math.abs(py - used.py) < (h + used.h) / 2 + 4;
              });
          }
          if (marker.details && expanded) {
            var sharing = App.measureSharing;
            var line = screenArrow(marker.record);
            var boxes = occupied.map(function (p) { return { x: p.px, y: p.py, w: p.w, h: p.h }; });
            function clears(x, y, endsOnly) {
              return measuredArrows.every(function (arrow) {
                return !sharing.labelIntersectsArrow(arrow, x, y, w / 2, h / 2, 6, endsOnly);
              });
            }
            function penalty(x, y, tx, ty) {
              return sharing.labelLeaderPenalty(line, measuredArrows, boxes, x, y, tx, ty, 12);
            }
            var place = sharing.nearMeasurementLabel(line, w, h, 4, function (x, y) {
              return fits(x, y) && clears(x, y);
            }, sharing.labelOffsets, penalty);
            if (!place && wideSearch && sharing.labelIntersectsArrow(line,
              (left + right) / 2, (top + bottom) / 2, (right - left) / 2, (bottom - top) / 2, 0)) {
              var bounds = { left: left + 2, top: top + 2, right: right - 2, bottom: bottom - 2 };
              place = sharing.nearestMeasurementLabel(line, w, h, 16, bounds, function (x, y) {
                return fits(x, y) && clears(x, y, true);
              }, function (x, y, tx, ty) {
                return penalty(x, y, tx, ty) + (clears(x, y) ? 0 : 60);
              });
            }
            return place && { px: place.x, py: place.y, w: w, h: h, x: place.tx, y: place.ty };
          }
          var normalRadius = Math.abs(uy) * w / 2 + Math.abs(ux) * h / 2;
          var step = marker.priority ? normalRadius + 5 : 17;
          var offsets = [step, -step, step * 2, -step * 2];
          if (!expanded) offsets.push(0);
          if (marker.record === selected) offsets.push(step * 3, -step * 3, step * 4, -step * 4);
          for (var fraction of [0, .24, -.24, .42, -.42]) {
            var x = rect.left + (a[0] + b[0]) * rect.width / 2 + dx * fraction;
            var y = rect.top + (a[1] + b[1]) * rect.height / 2 + dy * fraction;
            for (var offset of offsets) {
              var px = x + uy * offset, py = y - ux * offset;
              if (!fits(px, py)) continue;
              return { px: px, py: py, w: w, h: h, x: x, y: y };
            }
          }
          return null;
        }

        function reserve(marker, size, expanded, wideSearch) {
          marker.position = findPosition(marker, size, expanded, wideSearch);
          if (!marker.position) return false;
          occupied.push(marker.position);
          return true;
        }

        // 項目名と実測値を優先して置き、未入力の候補は空きに配置する。
        markers.forEach(function (marker) { marker.position = null; });
        var measured = markers.filter(function (marker) { return marker.details; });
        measured.forEach(function (marker) {
          if (marker.item) reserve(marker, marker.fullSize, true);
        });
        measured.forEach(function (marker) {
          if (!marker.position && marker.item) reserve(marker, marker.fullSize, true, true);
          var named = !!marker.position;
          if (marker.item) marker.item.hidden = !named;
          marker.number.hidden = named && marker.record !== selected;
          marker.details.hidden = !named;
        });
        measured.forEach(function (marker) {
          if (!marker.position && reserve(marker, marker.valueSize, true)) marker.details.hidden = false;
        });
        markers.forEach(function (marker) {
          if (!marker.position) reserve(marker, marker.numberSize, false);
        });

        markers.forEach(function (marker) {
          var point = marker.position;
          marker.node.style.visibility = point && !adding ? '' : 'hidden';
          if (!point) return;
          var { px, py, x, y } = point;
          position(marker.node, [(px - rect.left) / rect.width, (py - rect.top) / rect.height]);
          if (px === x && py === y || x < left || x > right || y < top || y > bottom) return;
          var guide = { x1: (x - rect.left) * width / rect.width, y1: (y - rect.top) * height / rect.height,
            x2: (px - rect.left) * width / rect.width, y2: (py - rect.top) * height / rect.height,
            'vector-effect': 'non-scaling-stroke' };
          markerGuides.appendChild(App.draw.svgEl('line', { ...guide, stroke: '#fff', 'stroke-width': 2.2 }));
          markerGuides.appendChild(App.draw.svgEl('line', { ...guide, stroke: marker.priority ? '#a82722' : '#526674',
            'stroke-width': 1, 'stroke-dasharray': '2 1' }));
        });
      }

      function placeGrips() {
        gripGuides.replaceChildren();
        if (!selected || !adjusting) return;
        var rect = stage.getBoundingClientRect(), view = viewport.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        var a = selected.a, b = selected.b;
        var dx = (b[0] - a[0]) * rect.width, dy = (b[1] - a[1]) * rect.height;
        var length = Math.hypot(dx, dy) || 1;
        var ux = dx / length, uy = dy / length, short = length < 90;
        var midpoint = [a[0] + (b[0] - a[0]) * .68, a[1] + (b[1] - a[1]) * .68];
        var offsets = {
          a: short ? [-27 * ux, -27 * uy] : [-25 * uy, 25 * ux],
          b: short ? [27 * ux, 27 * uy] : [-25 * uy, 25 * ux],
          move: [(short ? 44 : 27) * uy, (short ? -44 : -27) * ux]
        };
        grips.forEach(function (grip) {
          var key = grip.dataset.grip, tip = key === 'move' ? midpoint : selected[key];
          var tx = rect.left + tip[0] * rect.width, ty = rect.top + tip[1] * rect.height;
          grip.hidden = tx < view.left - 5 || tx > view.right + 5 || ty < view.top - 5 || ty > view.bottom + 5;
          if (grip.hidden) return;
          grip.classList.toggle('measure-grip-active', key === activeEnd);
          var left = Math.max(rect.left, view.left), right = Math.min(rect.right, view.right);
          var top = Math.max(rect.top, view.top), bottom = Math.min(rect.bottom, view.bottom);
          var marginX = Math.min(22, (right - left) / 2), marginY = Math.min(22, (bottom - top) / 2);
          var px = Math.min(right - marginX, Math.max(left + marginX, tx + offsets[key][0]));
          var py = Math.min(bottom - marginY, Math.max(top + marginY, ty + offsets[key][1]));
          var p = [(px - rect.left) / rect.width, (py - rect.top) / rect.height];
          position(grip, p);
          gripGuides.appendChild(App.draw.svgEl('line', { x1: tip[0] * width, y1: tip[1] * height, x2: p[0] * width,
            y2: p[1] * height, stroke: 'white', 'stroke-dasharray': '3 3', 'vector-effect': 'non-scaling-stroke' }));
        });
      }

      function repaint() {
        svg.replaceChildren();
        pins.replaceChildren();
        var guides = App.draw.svgEl('g', { 'class': 'measure-candidate-guides' });
        var fixed = App.draw.svgEl('g'), active = App.draw.svgEl('g');
        var guideScale = width / (stage.clientWidth || width);
        markers = [];
        records.forEach(function (record, i) {
          if (!lineShown(record)) return;
          var measured = App.measureRules.measured(record);
          if (record === selected || measured) {
            (record === selected ? active : fixed).appendChild(App.draw.buildNode(
              dimension(record, width, height, true), width, height, { strokeScale: 1 / zoomScale }));
          } else {
            guides.appendChild(App.draw.buildNode(dimension(record, width, height, true), width, height, { guideScale: guideScale }));
          }
          var mark = button('', function (event) {
            if (!event.detail && !adding) {
              select(record);
              ruleInput.focus({ preventScroll: true });
            }
          }, 'measure-pin');
          var badge = document.createElement('span');
          var number = document.createElement('span');
          number.className = 'measure-pin-number';
          number.textContent = String(i + 1);
          badge.append(number);
          var details = null, item = null;
          var valueText = measured ? App.measureSharing.valueLabel(record) : '';
          if (measured) {
            details = document.createElement('span');
            details.className = 'measure-pin-details';
            var itemText = App.measureRules.photoLabel(record);
            if (itemText) {
              item = document.createElement('span');
              item.className = 'measure-pin-item';
              item.textContent = itemText;
              details.append(item);
            }
            var value = document.createElement('span');
            value.className = 'measure-pin-value';
            value.textContent = valueText;
            details.append(value);
            badge.append(details);
          }
          mark.append(badge);
          mark.dataset.measureIndex = i;
          mark.classList.toggle('measured', measured);
          mark.classList.toggle('measure-pin-regular', record.textWeight === 'normal');
          mark.setAttribute('aria-label', (i + 1) + ' ' + (record.name || '寸法') +
            (measured ? ' ' + valueText : ''));
          mark.setAttribute('aria-pressed', String(record === selected));
          pins.appendChild(mark);
          number.hidden = !!item && record !== selected;
          markers.push({ node: mark, record: record, number: number, details: details, item: item,
            priority: record === selected ? 2 : Number(measured) });
        });
        // 拡大や移動の間は同じラベル寸法を使い、位置だけを計算する。
        markers.forEach(function (marker) {
          if (marker.item) marker.fullSize = [marker.node.offsetWidth, marker.node.offsetHeight];
        });
        markers.forEach(function (marker) {
          marker.number.hidden = false;
          if (marker.item) marker.item.hidden = true;
        });
        markers.forEach(function (marker) {
          if (marker.details) marker.valueSize = [marker.node.offsetWidth, marker.node.offsetHeight];
        });
        markers.forEach(function (marker) {
          if (marker.details) marker.details.hidden = true;
        });
        markers.forEach(function (marker) {
          marker.numberSize = [marker.node.offsetWidth, marker.node.offsetHeight];
        });
        markers.sort(function (a, b) { return b.priority - a.priority; });
        grips.forEach(function (grip) { grip.hidden = true; });
        svg.append(guides, fixed, active, markerGuides, gripGuides);
        placeGrips();
        placeMarkers();
        if (firstPoint) svg.appendChild(App.draw.svgEl('circle', { cx: firstPoint[0] * width, cy: firstPoint[1] * height,
          r: Math.max(width, height) / (150 * zoomScale), fill: pendingColor, stroke: '#24262c' }));
        stage.classList.toggle('adding', adding);
        fields.hidden = !selected;
        find('[data-panel]').hidden = !selected;
        entry.hidden = adjusting;
        find('[data-adjust-panel]').hidden = !adjusting;
        error.hidden = adjusting || !error.textContent;
        add.hidden = !!selected;
        add.textContent = adding ? '追加取消' : '＋ 寸法';
        adjust.hidden = !selected;
        adjust.textContent = adjusting ? '調整終了' : '端を調整';
        adjust.setAttribute('aria-expanded', String(adjusting));
        box.classList.toggle('measure-adjusting', adjusting);
        box.classList.toggle('measure-show-nudge', showNudge);
        var nudgeToggle = find('[data-toggle-nudge]');
        nudgeToggle.hidden = !adjusting;
        nudgeToggle.textContent = showNudge ? '微調整ボタンを閉じる' : 'ボタンで微調整';
        endButtons.forEach(function (control) {
          control.setAttribute('aria-pressed', String(control.dataset.end === activeEnd));
        });
        guidesToggle.disabled = !!selected || adding || !records.some(function (record) { return !App.measureRules.measured(record); });
        var reference = find('[data-show-reference]');
        reference.hidden = !!selected || adding || detecting || candidateMode !== 'parts' ||
          !records.some(function (record) { return record.referenceLine && !App.measureRules.measured(record); }) ||
          records.some(function (record) { return !App.measureRules.measured(record) && lineShown(record); });
        var hint = adjusting ? '矢印の端A・Bをドラッグして調整'
          : adding ? (firstPoint ? '反対側の端をタップ' : '測る範囲の片端をタップ')
          : selected ? '' : detecting ? '写真から測る線を探しています…'
            : detectionNote || (records.some(lineShown) ? '写真の矢印か番号をタップ'
              : !reference.hidden ? ''
                : analysisFailed ? '写真を自動解析できませんでした。寸法線を追加できます。'
                  : '寸法線を追加できます。');
        var hintNode = find('[data-hint]');
        if (hintNode.textContent !== hint) hintNode.textContent = hint;
        hintNode.hidden = !hint;
      }

      function showError(message) {
        error.textContent = message;
        error.hidden = !message;
        valueInput.setAttribute('aria-invalid', String(!!message));
      }
      function select(record) {
        if (selected !== record) {
          photoView.targetChanged();
          adjusting = showNudge = false;
          activeEnd = 'a';
          fields.open = false;
        }
        if (document.activeElement === valueInput) valueInput.blur();
        menu.open = false;
        detectionNote = '';
        selected = record;
        nameInput.value = record.name && (record.customName || record.name !== '寸法') ? record.name : '';
        valueInput.value = record.draft;
        renderRuleOptions();
        renderPartChoices();
        lineWidthInput.value = record.lineWidth || 'medium';
        textWeightInput.value = record.textWeight || 'bold';
        showError(Number.isNaN(record.mm) ? '正しい寸法を入力してください（例 1650 または 1.65m）' : '');
        repaint();
      }
      function clearSelection() {
        photoView.targetChanged();
        adjusting = showNudge = false;
        selected = null;
        fields.open = menu.open = false;
        valueInput.value = '';
        showError('');
      }
      function finishEntry() {
        if (!selected) return;
        if (Number.isNaN(selected.mm)) {
          valueInput.focus({ preventScroll: true });
          return;
        }
        var index = records.indexOf(selected);
        valueInput.blur();
        clearSelection();
        repaint();
        var pin = find('[data-measure-index="' + index + '"]');
        (pin && pin.style.visibility !== 'hidden' ? pin : add).focus({ preventScroll: true });
      }
      entryDone.addEventListener('click', finishEntry);
      menu.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape' || !menu.open) return;
        event.preventDefault();
        menu.open = false;
        menu.querySelector('summary').focus({ preventScroll: true });
      });
      [valueInput, nameInput].forEach(function (input) {
        input.addEventListener('keydown', function (event) {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault();
            if (input === valueInput) finishEntry();
            else if (!customName.hidden) valueInput.focus({ preventScroll: true });
            else {
              nameInput.blur();
              fields.querySelector('summary').focus({ preventScroll: true });
            }
          }
        });
      });
      valueInput.addEventListener('focus', function () {
        menu.open = false;
        box.classList.add('measure-value-active');
      });
      valueInput.addEventListener('blur', function () { box.classList.remove('measure-value-active'); });
      function showUnlocatedRules() {
        var parts = new Map();
        records.forEach(function (record) {
          var rule = App.measureRules.get(record.ruleId);
          if (!rule || !record.partId) return;
          if (!parts.has(record.partId)) {
            parts.set(record.partId, { id: record.partId, name: record.partName, group: rule.group, used: new Set() });
          }
          parts.get(record.partId).used.add(rule.id);
        });
        var options = find('[data-unlocated-options]');
        options.replaceChildren();
        parts.forEach(function (part) {
          var group = App.measureRules.groups.find(function (item) { return item.id === part.group; });
          var missing = group.rules.filter(function (rule) { return !part.used.has(rule.id); });
          if (!missing.length) return;
          var label = document.createElement('strong');
          label.textContent = part.name;
          var section = document.createElement('div');
          section.className = 'measure-rule-group';
          section.append(label);
          missing.forEach(function (rule) {
            section.append(button(rule.label, function () {
              beginRule(rule.id, part);
              find('[data-unlocated]').open = false;
            }, 'btn btn-small'));
          });
          options.append(section);
        });
        find('[data-unlocated]').hidden = !options.childElementCount;
      }
      function beginRule(id, part) {
        pendingRule = id;
        pendingPart = part;
        adding = !!id;
        clearSelection();
        firstPoint = null;
        templateInput.value = id;
        repaint();
      }
      function renderPartChoices() {
        var rule = selected && App.measureRules.get(selected.ruleId);
        var nameSlot = rule ? find('[data-share-name]') : customName;
        if (nameLabel.parentElement !== nameSlot) nameSlot.append(nameLabel);
        customName.hidden = !!rule;
        entry.classList.toggle('measure-entry-freeform', !rule);
        find('[data-name-caption]').textContent = rule ? '共有用の寸法名' : '寸法名（自由入力）';
        nameInput.setAttribute('enterkeyhint', rule ? 'done' : 'next');
        nameInput.placeholder = rule ? '' : '例 梁の出幅';
        var guide = find('[data-rule-guide]');
        find('[data-part-field]').hidden = !rule;
        guide.hidden = !rule;
        if (!rule) {
          guide.textContent = '';
          return;
        }
        guide.textContent = rule.guide;
        var parts = new Map();
        knownParts.filter(function (part) { return part.group === rule.group; }).forEach(function (part) {
          parts.set(part.id, part);
        });
        records.forEach(function (record) {
          var item = App.measureRules.get(record.ruleId);
          if (item && item.group === rule.group && record.partId && !parts.has(record.partId)) {
            parts.set(record.partId, { id: record.partId, name: record.partName });
          }
        });
        partInput.replaceChildren();
        parts.forEach(function (part) { partInput.append(new Option(part.name, part.id)); });
        partInput.append(new Option('＋ 別の部位にする', 'new'));
        partInput.value = selected.partId;
        var shared = parts.get(selected.partId);
        if (shared && shared.values && shared.values[rule.id] !== undefined && !shared.conflicts.has(rule.id)) {
          guide.textContent += '。この部位の登録済み寸法 ' + format.format(shared.values[rule.id]) + ' mm';
        }
      }
      ruleInput.addEventListener('change', function () {
        if (!selected) return;
        var oldRule = App.measureRules.get(selected.ruleId);
        var match = matchedRules.get(selected.id);
        var partNumber = match && match.ruleId === ruleInput.value ? match.partNumber : null;
        setRule(selected, ruleInput.value, partNumber);
        selected.mm = parseMillimetres(selected.draft, selected.ruleId);
        showError(Number.isNaN(selected.mm) ? 'この採寸項目の実測値を確認してください' : '');
        var rule = App.measureRules.get(ruleInput.value);
        var autoName = /^(上部|足元|中央|左側|右側)の(横|縦)方向の境界$/.test(selected.name);
        if (rule && !selected.customName && (!selected.name || selected.name === '寸法' || selected.name.endsWith('候補') || autoName ||
            oldRule && selected.name === oldRule.label)) selected.name = nameInput.value = rule.label;
        renderPartChoices();
        showUnlocatedRules();
        repaint();
      });
      partInput.addEventListener('change', function () {
        if (!selected || !selected.ruleId) return;
        if (partInput.value === 'new') {
          selected.partId = photo.id + ':' + App.uid('part');
          selected.partName = '別部位 ' + (records.indexOf(selected) + 1) + '（写真 ' + photoIndex + '）';
        } else {
          selected.partId = partInput.value;
          selected.partName = partInput.selectedOptions[0].textContent;
          var linked = knownParts.find(function (part) { return part.id === selected.partId; });
          if (!selected.draft && linked && linked.values[selected.ruleId] !== undefined && !linked.conflicts.has(selected.ruleId)) {
            selected.mm = linked.values[selected.ruleId];
            selected.draft = valueInput.value = String(selected.mm);
          }
        }
        renderPartChoices();
        showUnlocatedRules();
        repaint();
      });
      nameInput.addEventListener('input', function () {
        if (!selected) return;
        selected.name = nameInput.value.trim();
        selected.customName = !!selected.name;
        repaint();
      });
      valueInput.addEventListener('input', function () {
        if (!selected) return;
        selected.draft = valueInput.value;
        selected.mm = parseMillimetres(selected.draft, selected.ruleId);
        showError(Number.isNaN(selected.mm) ? '正しい寸法を入力してください（例 1650 または 1.65m）' : '');
        repaint();
      });
      lineWidthInput.addEventListener('change', function () {
        if (!selected) return;
        selected.lineWidth = lineWidthInput.value;
        repaint();
      });
      textWeightInput.addEventListener('change', function () {
        if (!selected) return;
        selected.textWeight = textWeightInput.value;
        repaint();
      });

      function point(event) {
        var rect = stage.getBoundingClientRect();
        return [limited((event.clientX - rect.left) / rect.width), limited((event.clientY - rect.top) / rect.height)];
      }
      function move(key, difference, a, b) {
        if (key === 'move') {
          var bounded = difference.map(function (n, i) {
            return Math.max(-Math.min(a[i], b[i]), Math.min(1 - Math.max(a[i], b[i]), n));
          });
          selected.a = a.map(function (n, i) { return n + bounded[i]; });
          selected.b = b.map(function (n, i) { return n + bounded[i]; });
        } else {
          selected[key] = (key === 'a' ? a : b).map(function (n, i) { return limited(n + difference[i]); });
        }
        repaint();
      }
      function tapPhoto(event, target) {
        menu.open = false;
        if (!adding) {
          var pin = target.closest('[data-measure-index]');
          var record = pin && records[pin.dataset.measureIndex] || lineAt(event);
          if (record && record !== selected) select(record);
          return;
        }
        if (!stage.contains(target)) return;
        var p = point(event);
        if (!firstPoint) {
          firstPoint = p;
          repaint();
          return;
        }
        var rect = stage.getBoundingClientRect();
        if (Math.hypot((p[0] - firstPoint[0]) * rect.width, (p[1] - firstPoint[1]) * rect.height) < 4) return;
        var record = { id: App.uid('m'), name: '', a: firstPoint, b: p, mm: null, draft: '' };
        if (pendingRule) {
          setRule(record, pendingRule);
          record.name = App.measureRules.get(pendingRule).label;
          if (pendingPart) {
            record.partId = pendingPart.id;
            record.partName = pendingPart.name;
          }
        }
        records.push(record);
        firstPoint = null;
        adding = false;
        pendingRule = '';
        pendingPart = null;
        templateInput.value = '';
        showUnlocatedRules();
        select(record);
      }
      function lineShown(record) {
        if (selected) return record === selected;
        if (App.measureRules.measured(record)) return true;
        return !adding && candidateMode !== 'measured' &&
          (candidateMode === 'all' || !record.referenceLine || !!record.ruleId);
      }
      function lineAt(event) {
        var rect = stage.getBoundingClientRect();
        var nearest = null, distance = event.pointerType === 'touch' ? 22 : 12;
        records.forEach(function (record) {
          if (!lineShown(record)) return;
          var x = event.clientX - rect.left - record.a[0] * rect.width;
          var y = event.clientY - rect.top - record.a[1] * rect.height;
          var dx = (record.b[0] - record.a[0]) * rect.width;
          var dy = (record.b[1] - record.a[1]) * rect.height;
          var along = limited((x * dx + y * dy) / (dx * dx + dy * dy || 1));
          var gap = Math.hypot(x - along * dx, y - along * dy);
          if (gap < distance) {
            nearest = record;
            distance = gap;
          }
        });
        return nearest;
      }
      async function loadOriginalForZoom() {
        if (originalRequested || !photo.original || (!photo.original.dataUrl && !photo.original.uploaded)) return;
        originalRequested = true;
        try {
          var src = photo.original.dataUrl;
          if (!src) {
            var blob = await App.api.downloadPhotoOriginal(context.projectId, photo.id);
            if (closed) return;
            src = originalUrl = URL.createObjectURL(blob);
          }
          var original = new Image();
          original.src = src;
          await original.decode();
          if (!closed) image.src = src;
        } catch (_) {
          // 元写真を表示できない場合も、読み込み済みの写真で採寸を続けられる。
        }
      }
      var photoView = App.measureViewport(viewport, stage, find('[data-zoom]'), width / height, {
        zoom: function (scale) {
          zoomScale = scale;
          if (scale > 1) loadOriginalForZoom();
          repaint();
        },
        zoomTarget: function () {
          if (firstPoint) return firstPoint;
          if (selected) return selected.a.map(function (n, i) { return (n + selected.b[i]) / 2; });
        },
        pan: function () { placeGrips(); placeMarkers(); },
        tap: tapPhoto,
        startGrip: function (key) {
          if (!selected || !adjusting) return null;
          if (key !== 'move') {
            activeEnd = key;
            endButtons.forEach(function (control) {
              control.setAttribute('aria-pressed', String(control.dataset.end === activeEnd));
            });
            placeGrips();
          }
          return { key: key, record: selected, a: selected.a.slice(), b: selected.b.slice() };
        },
        moveGrip: function (grip, difference) {
          if (selected === grip.record) move(grip.key, difference, grip.a, grip.b);
        },
        cancelGrip: function (grip) {
          grip.record.a = grip.a;
          grip.record.b = grip.b;
          repaint();
        }
      });
      adjust.addEventListener('click', function () {
        if (!selected) return;
        menu.open = false;
        adjusting = !adjusting;
        if (adjusting) photoView.reveal(selected[activeEnd]);
        else {
          showNudge = false;
          photoView.targetChanged();
        }
        repaint();
      });
      endButtons.forEach(function (target) {
        target.addEventListener('click', function () {
          if (!selected || !adjusting) return;
          activeEnd = target.dataset.end;
          photoView.reveal(selected[activeEnd], true);
          repaint();
        });
      });
      function nudge(key, direction, step) {
        var rect = stage.getBoundingClientRect();
        if (!selected || !rect.width || !rect.height) return;
        move(key, [direction[0] * step / rect.width, direction[1] * step / rect.height], selected.a, selected.b);
      }
      box.querySelectorAll('[data-nudge]').forEach(function (control) {
        control.addEventListener('click', function () {
          if (!selected || !adjusting) return;
          nudge(activeEnd, control.dataset.nudge.split(',').map(Number), 1);
          if (zoomScale > 1) photoView.reveal(selected[activeEnd]);
        });
      });
      grips.forEach(function (grip) {
        grip.addEventListener('keydown', function (event) {
          var directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
          if (!selected || !directions[event.key]) return;
          event.preventDefault();
          nudge(grip.dataset.grip, directions[event.key], event.shiftKey ? 10 : 1);
        });
      });
      add.addEventListener('click', function () {
        adding = !adding;
        pendingRule = '';
        pendingPart = null;
        templateInput.value = '';
        clearSelection();
        firstPoint = null;
        detectionNote = '';
        repaint();
      });
      templateInput.addEventListener('change', function () {
        beginRule(templateInput.value, null);
      });
      async function detectMore() {
        if (detecting || saving) return;
        detecting = detect.disabled = true;
        detectionNote = '';
        repaint();
        try {
          var target = find('[data-detect-target]').value || context.label;
          var found = await App.photo.detectMeasurementCandidates(photo, context.projectId, target);
          if (closed) return;
          var added = 0;
          function near(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]) < .025; }
          function sameLine(candidate, line) {
            return (near(candidate.a, line.a) && near(candidate.b, line.b)) ||
              (near(candidate.a, line.b) && near(candidate.b, line.a));
          }
          found.forEach(function (item) {
            var source = item.candidateEndpoints || { a: item.a, b: item.b };
            var existing = records.find(function (record) {
              // 調整済みの線を重ねず、初回の検出位置も重複から除く。
              return sameLine(item, record) || sameLine(source, record) ||
                record.candidateEndpoints && sameLine(source, record.candidateEndpoints);
            });
            if (existing) {
              if (!existing.candidateEndpoints) existing.candidateEndpoints = source;
              var samePosition = sameLine(item, existing);
              if (existing.referenceLine && !item.referenceLine && samePosition) {
                existing.referenceLine = false;
                if (!existing.draft) existing.name = item.name;
                added++;
              }
              // 当初の候補と実際に測った箇所が異なる場合は分類を引き継がない。
              if (item.ruleId && !existing.ruleId && samePosition && !matchedRules.has(existing.id)) {
                matchedRules.set(existing.id, item);
              }
              return;
            }
            records.push(editableCandidate(item));
            added++;
          });
          analysisFailed = false;
          if (added) showUnlocatedRules();
          if (selected) renderRuleOptions();
          if (!added && records.length) detectionNote = '追加の候補はありません。写真の矢印か番号をタップしてください。';
        } catch (_) {
          if (closed) return;
          analysisFailed = true;
          detectionNote = '写真を再解析できませんでした。寸法線を追加できます。';
        } finally {
          if (!closed) {
            detecting = detect.disabled = false;
            repaint();
          }
        }
      }
      detect.addEventListener('click', function () {
        menu.open = false;
        detectMore();
      });
      function changeCandidateMode(mode) {
        candidateMode = guidesToggle.value = mode;
        detectionNote = '';
        menu.open = false;
        repaint();
        menu.querySelector('summary').focus({ preventScroll: true });
      }
      guidesToggle.addEventListener('change', function () { changeCandidateMode(guidesToggle.value); });
      find('[data-show-reference]').addEventListener('click', function () { changeCandidateMode('all'); });
      find('[data-toggle-nudge]').addEventListener('click', function () {
        showNudge = !showNudge;
        menu.open = false;
        repaint();
        adjust.focus({ preventScroll: true });
      });
      remove.addEventListener('click', function () {
        if (!selected) return;
        records.splice(records.indexOf(selected), 1);
        clearSelection();
        showUnlocatedRules();
        repaint();
      });
      function close(didSave) {
        closed = true;
        photoView.release();
        cancelAnimationFrame(viewportFrame);
        window.removeEventListener('resize', requestViewportFit);
        if (visual) {
          visual.removeEventListener('resize', requestViewportFit);
          visual.removeEventListener('scroll', requestViewportFit);
        }
        if (originalUrl) URL.revokeObjectURL(originalUrl);
        App.ui.closeModal(overlay);
        resolve(didSave);
      }
      closeButton.addEventListener('click', function () { if (!saving) close(false); });
      find('[data-photo-settings]').addEventListener('click', function () {
        if (saving) return;
        menu.open = false;
        App.measureSharing.open(context.projectId, pointRecord, {
          ...photo, measurements: records.filter(App.measureRules.measured), dimensionSelections: photoSettings.selections
        }, {
          config: photoSettings,
          original: photo,
          isNew: context.isNew,
          apply: function (next) {
            photoSettings = next;
            knownParts = App.measureRules.parts(App.store.getElement(next.pointId), photo.id);
            updatePhotoTitle();
            if (selected) renderPartChoices();
          },
          remove: function () { close(false); }
        });
      });
      save.addEventListener('click', async function () {
        if (saving) return;
        var invalid = records.find(function (record) { return Number.isNaN(record.mm); });
        if (invalid) {
          adjusting = false;
          select(invalid);
          valueInput.focus();
          return;
        }
        var measurements = records.filter(App.measureRules.measured).map(function (record) {
          var measurement = { id: record.id, name: record.name || '寸法', a: record.a, b: record.b, mm: record.mm,
            lineWidth: record.lineWidth || 'medium', textWeight: record.textWeight || 'bold' };
          if (record.customName) measurement.customName = true;
          if (record.candidateEndpoints) measurement.candidateEndpoints = record.candidateEndpoints;
          if (record.ruleId && record.partId) {
            measurement.ruleId = record.ruleId;
            measurement.partId = record.partId;
            measurement.partName = record.partName;
          }
          return measurement;
        });
        saving = save.disabled = closeButton.disabled = true;
        try {
          await App.store.saveMeasuredPhoto(context.projectId, context.pointId, photo, measurements, context.isNew,
            photoSettings.recipients, photoSettings.selections, photoSettings);
          close(true);
          App.measure.showPoint(photoSettings.pointId);
          App.ui.toast('物件に保存しました · 寸法 ' + measurements.length + ' 件');
        } catch (failure) {
          App.ui.toast(failure.message || '物件への保存に失敗しました', 6000);
          saving = save.disabled = closeButton.disabled = false;
        }
      });
      showUnlocatedRules();
      closeButton.focus({ preventScroll: true });
      repaint();
      if (!context.isNew) detectMore();
    });
  }

  function selectedDestination() {
    return { projectId: App.store.currentProjectId(), pointId: pointSelect.value };
  }

  async function takeFiles(files, destination) {
    if (!files.length || processing || App.input.isWaitingForProject()) return;
    var projectId = destination.projectId;
    var target = projectId === App.store.currentProjectId() && App.store.getElement(destination.pointId);
    if (!target) {
      status.textContent = '撮影・選択を始めた物件と撮影ポイントを開いてから、写真を取り込んでください';
      return;
    }
    var done = 0, failures = [];
    processing = true;
    renderGallery();
    try {
      for (var i = 0; i < files.length && App.store.currentProjectId() === projectId; i++) {
        status.textContent = '写真を解析中 ' + (i + 1) + ' / ' + files.length;
        await new Promise(function (resolve) { setTimeout(resolve, 30); });
        try {
          var image = await App.photo.prepareMeasurement(files[i], target.label);
          if (App.store.currentProjectId() !== projectId) break;
          if (await editPhoto(image.photo, image.candidates, {
            projectId: projectId, pointId: target.id, label: target.label, isNew: true, analysisFailed: image.analysisFailed
          })) done++;
        } catch (err) {
          failures.push(files[i].name + '（' + err.message + '）');
        }
      }
    } finally {
      processing = false;
      renderGallery();
      status.textContent = '保存 ' + done + ' 枚' + (failures.length ? ' · 取り込みエラー ' + failures.join('、') : '');
    }
  }

  App.measure = {
    showPoint: function (pointId) {
      pointByProject[App.store.currentProjectId()] = pointId;
      renderGallery();
    },
    drivePhotoLink: drivePhotoLink,
    annotations: function (photo, width, height, trade) {
      return App.measureSharing.dimensionsFor(photo, trade).map(function (record) {
        return dimension(record, width || photo.w || 1000, height || photo.h || 750, false);
      });
    },
    init: function () {
      pointSelect = document.getElementById('measure-point');
      status = document.getElementById('measure-status');
      list = document.getElementById('measure-gallery');
      cameraButton = document.getElementById('measure-camera-button');
      filesButton = document.getElementById('measure-files-button');
      document.getElementById('measure-case').onclick = App.input.openProjectForm;
      document.getElementById('measure-folder-confirm').onclick = confirmDriveFolder;
      document.getElementById('measure-quantities').onclick = function () {
        var point = App.store.getElement(pointSelect.value);
        if (point) App.measureQuantities.open(point);
        else App.ui.toast('撮影ポイントを選んでください');
      };
      var camera = document.getElementById('measure-camera'), files = document.getElementById('measure-files');
      [[cameraButton, camera], [filesButton, files]].forEach(function (controls) {
        var trigger = controls[0], input = controls[1], destination = null;
        trigger.addEventListener('click', function () {
          destination = selectedDestination();
          input.click();
        });
        input.addEventListener('cancel', function () { destination = null; });
        input.addEventListener('change', function () {
          var selection = Array.from(input.files || []);
          var selectedTarget = destination || selectedDestination();
          destination = null;
          input.value = '';
          takeFiles(selection, selectedTarget);
        });
      });
      document.getElementById('measure-add-point').addEventListener('click', function () { App.input.openForm(null); });
      pointSelect.addEventListener('change', function () {
        pointByProject[App.store.currentProjectId()] = pointSelect.value;
        status.textContent = '';
        renderGallery();
      });
      App.events.on('change', function () {
        if (App.ui.currentTab() !== 'measure') return;
        renderGallery();
        if (!exportResult || exportResult.projectId !== App.store.currentProjectId()) refreshExportStatus();
      });
      App.events.on('tab', function (tab) {
        if (tab !== 'measure') return;
        renderGallery();
        refreshExportStatus();
      });
      App.events.on('sync', refreshExportStatus);
    }
  };
})();

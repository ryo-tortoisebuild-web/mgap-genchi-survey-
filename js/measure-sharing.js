/* 写真の場所・依頼先と、職人に見せる寸法をまとめて設定する。 */
window.App = window.App || {};

(function () {
  var numbers = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 3 });
  var driveRetentionNotice = 'Driveに保存済みの画像は、物件から写真を削除しても残ります。';

  function dimensionsFor(photo, trade) {
    var all = photo.measurements || [];
    var visible = photo.dimensionSelections && photo.dimensionSelections[trade];
    return trade && Array.isArray(visible) ? all.filter(function (record) { return visible.includes(record.id); }) : all;
  }

  function entries(photo, trade) {
    var visible = new Set(dimensionsFor(photo, trade));
    return (photo.measurements || []).flatMap(function (record, index) {
      if (!visible.has(record)) return [];
      var rule = App.measureRules.get(record.ruleId);
      var name = record.name && record.name !== '寸法' ? record.name : rule?.label || '寸法';
      var part = (record.partName || '').replace(/（写真 \d+）$/, '');
      return [{ record: record, number: index + 1,
        text: [part, name, numbers.format(record.mm) + ' mm'].filter(Boolean).join(' · ') }];
    });
  }

  function location(point, photo) {
    var index = point.photos.findIndex(function (item) { return item.id === photo.id; });
    return [point.label, point.locationText, '写真 ' + (index < 0 ? point.photos.length + 1 : index + 1),
      photo.caption].filter(Boolean).join(' · ');
  }

  function separateArrows(arrow, previous, width, height, radius) {
    var dx = arrow.x2 - arrow.x1, dy = arrow.y2 - arrow.y1;
    var length = Math.hypot(dx, dy);
    if (!length) return arrow;
    var ux = dx / length, uy = dy / length;
    function overlaps(line) {
      return previous.some(function (other) {
        var vx = other.x2 - other.x1, vy = other.y2 - other.y1;
        var span = Math.hypot(vx, vy);
        if (!span || Math.abs(ux * vy - uy * vx) > span * .16) return false;
        var ax = other.x1 - line.x1, ay = other.y1 - line.y1;
        var t1 = ax * ux + ay * uy, t2 = t1 + vx * ux + vy * uy;
        var common = Math.min(length, Math.max(t1, t2)) - Math.max(0, Math.min(t1, t2));
        var distance = Math.abs(ux * (ay + vy / 2) - uy * (ax + vx / 2));
        return common > Math.min(length, span) * .30 && distance < radius * .92;
      });
    }
    for (var step of [0, 1, -1, 2, -2, 3, -3]) {
      var offset = step * radius * 1.05;
      var line = { ...arrow, x1: arrow.x1 - uy * offset, x2: arrow.x2 - uy * offset,
        y1: arrow.y1 + ux * offset, y2: arrow.y2 + ux * offset };
      if ([line.x1, line.x2].every(function (x) { return x >= 0 && x <= width; }) &&
          [line.y1, line.y2].every(function (y) { return y >= 0 && y <= height; }) && !overlaps(line)) return line;
    }
    return arrow;
  }

  function drawNumbered(svg, photo, width, height, trade) {
    var rows = entries(photo, trade);
    var arrows = App.measure.annotations(photo, width, height, trade);
    var radius = Math.min(width, height) * Math.min(.028, .33 / Math.ceil(Math.sqrt(rows.length || 1)));
    var gap = radius * 2.35, used = [], visibleArrows = [];
    var leaders = App.draw.svgEl('g'), badges = App.draw.svgEl('g');
    arrows.forEach(function (source, i) {
      var arrow = separateArrows(source, visibleArrows, width, height, radius);
      visibleArrows.push(arrow);
      for (var end of [1, 2]) {
        var x0 = source['x' + end], y0 = source['y' + end], x1 = arrow['x' + end], y1 = arrow['y' + end];
        if (x0 === x1 && y0 === y1) continue;
        var extension = { x1: x0, y1: y0, x2: x1, y2: y1, 'stroke-linecap': 'round' };
        svg.appendChild(App.draw.svgEl('line', { ...extension, stroke: '#fff', 'stroke-width': radius * .2 }));
        svg.appendChild(App.draw.svgEl('line', { ...extension, stroke: '#87231e', 'stroke-width': radius * .1,
          'stroke-dasharray': radius * .23 + ' ' + radius * .14 }));
      }
      arrow.hideLabel = true;
      svg.appendChild(App.draw.buildNode(arrow, width, height, { strokeScale: .72 }));
      var dx = arrow.x2 - arrow.x1, dy = arrow.y2 - arrow.y1;
      var length = Math.hypot(dx, dy) || 1;
      var fits = function (p) {
        return p.x >= radius && p.x <= width - radius && p.y >= radius && p.y <= height - radius &&
          used.every(function (other) { return Math.hypot(other.x - p.x, other.y - p.y) >= gap; });
      };
      var place;
      for (var t of [.5, .33, .67, .16, .84]) {
        var x = arrow.x1 + dx * t, y = arrow.y1 + dy * t;
        place = [1.45, -1.45, 2.5, -2.5, 3.6, -3.6].map(function (multiplier) {
          return { x: x - dy * radius * multiplier / length, y: y + dx * radius * multiplier / length, tx: x, ty: y };
        }).find(fits);
        if (place) break;
      }
      if (!place) {
        var mx = (arrow.x1 + arrow.x2) / 2, my = (arrow.y1 + arrow.y2) / 2;
        var bestDistance = Infinity;
        for (var cy = radius * 1.1; cy <= height - radius; cy += gap) {
          for (var cx = radius * 1.1; cx <= width - radius; cx += gap) {
            var cell = { x: cx, y: cy, tx: mx, ty: my };
            var distance = Math.hypot(cx - mx, cy - my);
            if (distance >= bestDistance || !fits(cell)) continue;
            place = cell;
            bestDistance = distance;
          }
        }
      }
      if (!place) return;
      used.push(place);
      var leader = { x1: place.tx, y1: place.ty, x2: place.x, y2: place.y, 'stroke-linecap': 'round' };
      leaders.appendChild(App.draw.svgEl('line', { ...leader, stroke: '#ffffff', 'stroke-width': radius * .2 }));
      leaders.appendChild(App.draw.svgEl('line', { ...leader, stroke: '#8d2620', 'stroke-width': radius * .09 }));
      var pin = App.draw.svgEl('g', { 'data-dimension-number': rows[i].number });
      pin.appendChild(App.draw.svgEl('circle', { cx: place.x, cy: place.y, r: radius * .87,
        fill: '#ffffff', stroke: '#8d2620', 'stroke-width': radius * .15 }));
      var label = App.draw.svgEl('text', { x: place.x, y: place.y + radius * .34,
        fill: '#72221f', 'font-weight': '700', 'font-family': 'sans-serif', 'text-anchor': 'middle',
        'font-size': radius * (rows[i].number >= 100 ? .76 : .98) });
      label.textContent = rows[i].number;
      pin.appendChild(label);
      badges.appendChild(pin);
    });
    svg.append(leaders, badges);
  }

  function button(text, cls) {
    var control = document.createElement('button');
    control.type = 'button';
    control.className = 'btn' + (cls ? ' ' + cls : '');
    control.textContent = text;
    return control;
  }

  function open(projectId, point, photo, editor) {
    var config = editor && editor.config;
    var box = document.createElement('div');
    box.className = 'measure-sharing-editor';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'measure-sharing-title');
    box.innerHTML =
      '<h2 class="modal-title" id="measure-sharing-title">写真設定・依頼先</h2>' +
      '<label class="field">撮影ポイント<select data-destination></select></label>' +
      '<label class="field">写真の場所・対象<input type="text" maxlength="100" data-caption placeholder="例 窓側の壁・下枠"></label>' +
      '<div class="measure-photo-remove" data-removal></div>' +
      '<fieldset class="measure-choice-list"><legend>写真を載せる依頼先</legend><div data-trades></div></fieldset>' +
      '<p class="muted" data-visibility hidden></p>' +
      '<div class="modal-actions" data-actions>' +
      '<button type="button" class="btn" data-close>閉じる</button>' +
      '<button type="button" class="btn btn-primary" data-save>設定を保存</button></div>';

    var destination = box.querySelector('[data-destination]');
    App.state.elements.forEach(function (entry) { destination.add(new Option(entry.label || '名称未設定', entry.id)); });
    destination.value = config ? config.pointId : point.id;
    var caption = box.querySelector('[data-caption]');
    caption.value = (config ? config.caption : photo.caption) || '';
    var visibility = box.querySelector('[data-visibility]');
    function updateVisibility() {
      visibility.hidden = App.store.getElement(destination.value)?.visible !== false;
      visibility.textContent = 'この撮影ポイントは非表示です。依頼書に載せるには撮影ポイントの「表示」を有効にしてください。';
    }
    destination.onchange = updateVisibility;
    updateVisibility();
    var all = photo.measurements || [];
    var recipients = config ? config.recipients : App.store.photoRecipients(point, photo);
    var list = box.querySelector('[data-trades]');
    var overlays = App.ui.openModal(box, { noBackdropClose: true });
    var close = box.querySelector('[data-close]');
    var save = box.querySelector('[data-save]');
    var busy = false;
    close.onclick = function () { if (!busy) App.ui.closeModal(overlays); };

    var settings = App.TRADES.map(function (trade) {
      var row = document.createElement('div');
      row.className = 'measure-trade-setting';
      var include = document.createElement('input');
      include.type = 'checkbox';
      include.checked = recipients.includes(trade.key);
      var tradeLabel = document.createElement('label');
      tradeLabel.className = 'measure-choice';
      tradeLabel.append(include, trade.label);
      var details = document.createElement('details');
      details.className = 'measure-share';
      var summary = document.createElement('summary');
      summary.textContent = trade.label + 'の表示寸法';
      details.append(summary);
      var visible = new Set(dimensionsFor(photo, trade.key).map(function (r) { return r.id; }));
      var options = entries(photo).map(function (entry) {
        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = visible.has(entry.record.id);
        var label = document.createElement('label');
        label.className = 'measure-choice';
        var text = document.createElement('span');
        text.textContent = entry.number + '  ' + entry.text;
        label.append(checkbox, text);
        details.append(label);
        return [entry.record.id, checkbox];
      });
      var file = button('共有用JPEGを保存');
      file.hidden = !!editor;
      file.onclick = async function () {
        if (!current()) return;
        setBusy(true);
        try {
          var where = App.store.getElement(destination.value);
          if (!where) throw new Error('撮影ポイントが見つかりません');
          var preview = { ...photo, caption: caption.value.trim(), dimensionSelections: getSettings().selections };
          var title = location(where, preview) + ' · ' + trade.label;
          var blob = await App.photo.renderMeasuredJpeg(preview, projectId, {
            title: [App.state.project.name, title].filter(Boolean).join('\n'), trade: trade.key
          });
          var url = URL.createObjectURL(blob);
          var link = document.createElement('a');
          link.href = url;
          link.download = title.replace(/[\\/:*?"<>|]/g, '_') + '.jpg';
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
          App.ui.toast('共有用の写真を書き出しました');
        } catch (error) {
          App.ui.toast(error.message || '共有用の写真を作成できませんでした');
        } finally {
          setBusy(false);
        }
      };
      details.append(file);
      include.onchange = function () {
        details.hidden = !include.checked || (!options.length && !!editor);
        if (include.checked) details.open = true;
      };
      details.hidden = !include.checked || (!options.length && !!editor);
      row.append(tradeLabel, details);
      list.append(row);
      return { trade: trade.key, include: include, options: options };
    });

    function current() {
      if (App.store.currentProjectId() === projectId && (editor?.isNew || App.store.getPhoto(photo.id)?.photo === (editor?.original || photo))) return true;
      App.ui.toast('写真が更新されました。開き直してください。');
      return false;
    }
    function setBusy(value) {
      busy = value;
      box.querySelectorAll('button, input, select').forEach(function (node) { node.disabled = value; });
    }
    function getSettings() {
      var selected = settings.filter(function (row) { return row.include.checked; });
      var selections = { ...photo.dimensionSelections };
      selected.forEach(function (row) {
        var visible = row.options.filter(function (option) { return option[1].checked; })
          .map(function (option) { return option[0]; });
        if (visible.length === all.length && !Array.isArray(selections[row.trade])) delete selections[row.trade];
        else selections[row.trade] = visible;
      });
      return { pointId: destination.value, caption: caption.value.trim(),
        recipients: selected.map(function (row) { return row.trade; }), selections: selections };
    }

    var remove = button(editor?.isNew ? 'この写真を取り消す' : '写真を削除', 'btn-danger');
    var removal = box.querySelector('[data-removal]');
    if (!editor?.isNew && (editor?.original || photo).measurementRevision) {
      var notice = document.createElement('p');
      notice.id = App.uid('drive-retention');
      notice.className = 'muted measure-drive-retention';
      notice.textContent = driveRetentionNotice;
      remove.setAttribute('aria-describedby', notice.id);
      removal.append(notice, App.measure.drivePhotoLink(projectId, photo.id));
    }
    removal.appendChild(remove);
    remove.onclick = async function () {
      if (!current()) return;
      if (!editor?.isNew && !await App.ui.confirm(location(point, photo) +
          'を物件から削除しますか？ この写真の採寸と書き込みも削除されます。' + driveRetentionNotice)) return;
      setBusy(true);
      try {
        if (!editor?.isNew) await App.store.removeMeasuredPhoto(projectId, editor?.original || photo);
        App.ui.closeModal(overlays);
        if (editor) editor.remove();
        App.ui.toast(editor?.isNew ? '写真の取り込みを取り消しました' : '物件から写真を削除しました');
      } catch (error) {
        setBusy(false);
        App.ui.toast(error.message);
      }
    };

    save.onclick = async function () {
      if (!current()) return;
      var next = getSettings();
      if (!App.store.getElement(next.pointId)) {
        App.ui.toast('撮影ポイントを選んでください');
        return;
      }
      if (editor) {
        editor.apply(next);
        App.ui.closeModal(overlays);
        return;
      }
      setBusy(true);
      try {
        await App.store.saveMeasuredPhoto(projectId, point.id, photo, all, false, next.recipients, next.selections, next);
        App.ui.closeModal(overlays);
        App.measure.showPoint(next.pointId);
        App.ui.toast('写真設定と依頼先を保存しました');
      } catch (error) {
        setBusy(false);
        App.ui.toast(error.message || '写真設定を保存できませんでした');
      }
    };
  }

  App.measureSharing = { open: open, dimensionsFor: dimensionsFor, entries: entries,
    location: location, drawNumbered: drawNumbered, driveRetentionNotice: driveRetentionNotice };
})();

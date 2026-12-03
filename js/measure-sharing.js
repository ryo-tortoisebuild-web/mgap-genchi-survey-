/* 共有する写真と寸法は採寸後に選ぶ。依頼書の種類によって同じ写真を複製しない。 */
window.App = window.App || {};

(function () {
  function dimensionsFor(photo, trade) {
    var all = photo.measurements || [];
    var visible = photo.dimensionSelections && photo.dimensionSelections[trade];
    return trade && Array.isArray(visible) ? all.filter(function (record) { return visible.includes(record.id); }) : all;
  }

  function open(projectId, point, photo) {
    var box = document.createElement('div');
    box.className = 'measure-sharing-editor';
    box.innerHTML =
      '<h2 class="modal-title">依頼先と寸法</h2><p class="muted" data-summary></p><div data-trades></div>' +
      '<div class="modal-actions"><button type="button" class="btn" data-close>閉じる</button>' +
      '<button type="button" class="btn btn-primary" data-save>設定を保存</button></div>';
    box.querySelector('[data-summary]').textContent = point.visible === false
      ? point.label + ' · 依頼書に載せるには、撮影ポイントの「表示」を有効にしてください。'
      : point.label + ' · 選んだ職人の依頼書に同じ写真を載せます。';
    var all = photo.measurements || [];
    var recipients = App.store.photoRecipients(point, photo);
    var list = box.querySelector('[data-trades]');
    var settings = App.TRADES.map(function (trade) {
      var row = document.createElement('details');
      row.className = 'measure-share';
      row.open = recipients.includes(trade.key);
      var summary = document.createElement('summary');
      summary.textContent = trade.label;
      var include = document.createElement('input');
      include.type = 'checkbox';
      include.checked = row.open;
      var photoLabel = document.createElement('label');
      photoLabel.className = 'measure-choice';
      photoLabel.append(include, '写真を載せる');
      var visible = new Set(dimensionsFor(photo, trade.key).map(function (record) { return record.id; }));
      var dims = document.createElement('fieldset');
      dims.className = 'measure-choice-list';
      dims.disabled = !include.checked;
      dims.hidden = !all.length;
      var heading = document.createElement('legend');
      heading.textContent = '載せる寸法';
      dims.append(heading);
      var options = all.map(function (record) {
        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = visible.has(record.id);
        var label = document.createElement('label');
        label.className = 'measure-choice';
        var text = document.createElement('span');
        text.textContent = (record.name || '寸法') + ' ' + record.mm + ' mm';
        label.append(checkbox, text);
        dims.append(label);
        return [record.id, checkbox];
      });
      include.onchange = function () { dims.disabled = !include.checked; };
      row.append(summary, photoLabel, dims);
      list.append(row);
      return { trade: trade.key, include: include, options: options };
    });
    var overlay = App.ui.openModal(box, { noBackdropClose: true });
    var close = box.querySelector('[data-close]');
    var save = box.querySelector('[data-save]');
    close.onclick = function () { App.ui.closeModal(overlay); };
    save.onclick = async function () {
      var selected = settings.filter(function (row) { return row.include.checked; });
      var selections = Object.assign({}, photo.dimensionSelections);
      selected.forEach(function (row) {
        selections[row.trade] = row.options.filter(function (option) { return option[1].checked; })
          .map(function (option) { return option[0]; });
      });
      if (App.store.getPhoto(photo.id)?.photo !== photo) {
        App.ui.toast('写真が更新されました。依頼先と寸法を開き直してください。');
        return;
      }
      close.disabled = save.disabled = true;
      try {
        await App.store.saveMeasuredPhoto(projectId, point.id, photo, all, false,
          selected.map(function (row) { return row.trade; }), selections);
        App.ui.closeModal(overlay);
        App.ui.toast('依頼先と寸法を保存しました');
      } catch (error) {
        close.disabled = save.disabled = false;
        App.ui.toast(error.message || '依頼先を保存できませんでした');
      }
    };
  }

  App.measureSharing = { open: open, dimensionsFor: dimensionsFor };
})();

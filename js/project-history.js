/* 物件の保存状況、競合時の照合とサーバーの保存履歴。 */
window.App = window.App || {};

(function () {
  var status, button, dialog, title, message, content;
  var formatTime = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23', timeZone: 'Asia/Tokyo' });

  function el(tag, text) {
    var node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function action(label, run) {
    var control = el('button', label);
    control.type = 'button';
    control.className = 'btn';
    control.addEventListener('click', async function () {
      control.disabled = true;
      try { await run(); }
      catch (error) { if (dialog.open) message.textContent = error.message; }
      finally { control.disabled = false; }
    });
    return control;
  }

  function renderStatus() {
    var doc = App.state, sync = (doc && doc._sync) || {};
    var text = '';
    if (doc && doc._saving === 'failed') text = '端末に保存できませんでした';
    else if (doc && doc._saving) text = '端末に保存中';
    else if (sync.conflict) text = '別端末で更新あり・入力は保持済み';
    else if (doc && sync.revision > 0 && !sync.mutationId) text = 'サーバーに保存済み';
    else if (App.sync.hasContent(doc)) text = '端末に保存済み' + (App.api.enabled() ? '・同期待ち' : '');
    if (status.textContent !== text) status.textContent = text;
    status.dataset.conflict = String(!!sync.conflict);
    button.hidden = !App.sync.hasContent(doc) && !sync.revision;
    button.textContent = sync.conflict ? '端末版とサーバー版を確認' : '保存履歴';
    if (!App.api.enabled()) button.hidden = true;
  }

  function savedPhotos(doc) {
    return (doc.elements || []).flatMap(function (point) {
      return (point.photos || []).map(function (photo, index) {
        return { photo: photo, label: (point.label || '撮影ポイント') + '・写真 ' + (index + 1) };
      });
    });
  }

  function preview(doc, label) {
    var panel = el('details');
    var photos = savedPhotos(doc);
    var dimensions = photos.reduce(function (count, item) { return count + (item.photo.measurements || []).length; }, 0);
    panel.append(el('summary', label + '（写真 ' + photos.length + '枚・採寸 ' + dimensions + '件）'));
    if (!photos.length) panel.append(el('p', '写真はありません。'));
    photos.forEach(function (item) {
      var card = el('article');
      var photo = item.photo;
      var source = App.photoSrc(photo);
      if (source) {
        var thumb = el('img');
        thumb.loading = 'lazy';
        thumb.src = source;
        thumb.alt = '';
        card.append(thumb);
      }
      var info = el('div');
      info.append(el('strong', item.label));
      if (photo.caption) info.append(el('p', photo.caption));
      var measures = photo.measurements || [];
      if (measures.length) {
        var list = el('ul');
        measures.forEach(function (measure) {
          var value = measure.mm == null ? '未入力' : Number(measure.mm).toLocaleString('ja-JP') + ' mm';
          list.append(el('li', (measure.name || '寸法') + ' ' + value));
        });
        info.append(list);
      }
      card.append(info);
      panel.append(card);
    });
    return panel;
  }

  function downloadDoc(doc) {
    var copy = Object.assign({}, doc);
    delete copy._sync;
    delete copy._saving;
    var url = URL.createObjectURL(new Blob([JSON.stringify(copy)], { type: 'application/json' }));
    var link = el('a');
    link.href = url;
    link.download = (copy.project.name || '物件').replace(/[\\/:*?"<>|\s]+/g, '_') + '_端末版.json';
    link.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  async function showConflict(id, local, target) {
    var sync = local._sync;
    target.append(el('p', '編集した写真と採寸はこの端末にあります。使う版を確認して選べます。'));
    var device = preview(local, 'この端末の版');
    device.open = true;
    target.append(device, action('端末版をJSONで書き出す', function () { downloadDoc(local); }));
    var remote = await App.api.getProject(id);
    if (!dialog.open || !target.isConnected) return;
    if (!remote.ok || !remote.doc) {
      target.append(el('p', 'サーバー版を取得できません。端末版は書き出せます。'));
      return;
    }
    var server = preview(remote.doc, 'サーバーの版' + (remote.deleted ? '（ゴミ箱）' : ''));
    server.open = true;
    target.append(server);
    if (remote.revision !== sync.conflict.revision) {
      target.append(el('p', 'サーバー版が変わりました。同期後に開き直してください。'));
      return;
    }
    var actions = el('div');
    actions.className = 'sync-history-actions';
    actions.append(action('サーバー版を取り込む', async function () {
      if (!window.confirm('サーバー版に切り替えますか？ この端末の編集は退避されます。')) return;
      if (!await App.sync.useServerVersion(id, remote, sync.mutationId)) throw new Error('物件が更新されました。履歴を開き直してください');
      dialog.close();
      App.ui.toast('サーバー版を取り込みました', 3000);
    }));
    if (!remote.deleted) {
      actions.append(action('端末版を新しい版として保存', async function () {
        if (!window.confirm('端末版を新しい版として保存しますか？ 現在のサーバー版は履歴に残ります。')) return;
        if (!await App.sync.useDeviceVersion(id, remote, sync.mutationId)) throw new Error('物件が更新されました。履歴を開き直してください');
        dialog.close();
        await App.sync.now();
      }));
    }
    target.append(actions);
  }

  async function showHistory(id, target, before) {
    var result = await App.api.projectHistory(id, before);
    if (!dialog.open || !target.isConnected) return;
    if (!result.ok) {
      target.append(el('p', result.status === 404 ? 'この物件のサーバー保存履歴はまだありません。' : result.error));
      return;
    }
    var list = el('ol');
    list.className = 'sync-history-versions';
    for (var version of result.versions) {
      const selected = version;
      var row = el('li');
      var heading = el('p', formatTime.format(selected.updatedAt) + (selected.revision === result.revision ? '（現在）' : '') +
        (selected.deleted ? '（ゴミ箱）' : '') + '　写真 ' + selected.photos + '枚・採寸 ' + selected.dimensions + '件');
      var details = el('div');
      const panel = details;
      row.append(heading, action('内容を見る', async function () {
        var response = await App.api.projectHistoryVersion(id, selected.revision);
        if (!response.ok) throw new Error(response.error);
        if (!dialog.open || !panel.isConnected) return;
        var copy = preview(response.doc, '保存時の写真と採寸');
        copy.open = true;
        panel.replaceChildren(copy);
        if (selected.revision === result.revision) return;
        panel.append(action('この版を復元', async function () {
          await App.store.saveNow();
          var local = await App.store.getStoredProject(id);
          var sync = local && local._sync;
          if (!sync || sync.mutationId || sync.conflict || sync.revision !== result.revision) {
            throw new Error('端末の編集や別端末の更新があります。同期してから履歴を開き直してください');
          }
          if (!window.confirm(formatTime.format(selected.updatedAt) + ' の状態を復元しますか？ 現在の版も履歴に残ります。')) return;
          var saved = await App.api.changeProjectVersion('project_history_restore', {
            projectUid: id, revision: selected.revision, baseRevision: result.revision, mutationId: App.uid('change'),
          });
          if (!saved.ok) throw new Error(saved.error);
          dialog.close();
          App.ui.toast('この物件を復元しました', 3000);
          await App.sync.now();
        }));
      }), details);
      list.append(row);
    }
    target.append(list);
    if (result.nextBefore) {
      var more = action('以前の履歴を表示', async function () {
        await showHistory(id, target, result.nextBefore);
        more.remove();
      });
      target.append(more);
    }
  }

  async function open() {
    var current = App.state;
    if (!current || dialog.open) return;
    var id = current.project.id;
    title.textContent = current.project.name + 'の保存履歴';
    message.textContent = '';
    var view = el('div');
    var loading = el('p', '読み込み中…');
    content.replaceChildren(loading, view);
    dialog.showModal();
    try {
      var local = await App.store.getStoredProject(id);
      if (!dialog.open || !view.isConnected) return;
      if (local && local._sync && local._sync.conflict) await showConflict(id, local, view);
      var archived = await App.store.getSyncDraft(id);
      if (!dialog.open || !view.isConnected) return;
      if (archived) view.append(action('退避した端末版を書き出す', function () { downloadDoc(archived); }));
      var history = el('section');
      history.append(el('h3', 'サーバーの保存履歴'));
      view.append(history);
      await showHistory(id, history);
      if (view.isConnected) message.textContent = '';
    } catch (error) {
      if (dialog.open && view.isConnected) message.textContent = error.message;
    } finally {
      loading.remove();
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    status = document.getElementById('project-save-status');
    button = document.getElementById('project-history-button');
    dialog = document.getElementById('project-history');
    title = document.getElementById('project-history-title');
    message = document.getElementById('project-history-message');
    content = document.getElementById('project-history-content');
    button.addEventListener('click', open);
    ['change', 'stored', 'storageError', 'syncState', 'sync'].forEach(function (event) { App.events.on(event, renderStatus); });
    renderStatus();
  });
})();

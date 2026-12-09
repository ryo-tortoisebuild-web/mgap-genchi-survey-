/* 物件ごとに端末の編集を保持し、サーバーの版と照合して同期する。 */
window.App = window.App || {};

(function () {
  var running = false;
  var inFlight = null;
  var pushTimer;
  var pollTimer;
  var legacyMeta = {};
  var lastResult = { ok: true };

  /* dataURL(JPEG) → Blob */
  function dataUrlToBlob(dataUrl) {
    var comma = dataUrl.indexOf(',');
    var meta0 = dataUrl.slice(0, comma);
    var mime = (meta0.match(/:(.*?);/) || [null, 'image/jpeg'])[1];
    var bin = atob(dataUrl.slice(comma + 1));
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  /* この物件内で、まだサーバーURLの無いBase64画像を集める（写真＋間取り背景） */
  function pendingUploads(doc) {
    var jobs = [];
    App.eachProjectPhoto(doc, function (p) {
      if (p.original && p.original.dataUrl && !p.original.uploaded) {
        jobs.push({ ref: p.original, uid: p.id, dataUrl: p.original.dataUrl, original: true });
      }
      if (p.dataUrl && !p.url) jobs.push({ ref: p, uid: p.id, dataUrl: p.dataUrl });
    });
    (doc.drawings || []).forEach(function (dw) {
      var bg = dw.background;
      if (bg && bg.dataUrl && !bg.url) jobs.push({ ref: bg, uid: 'bg_' + dw.id, dataUrl: bg.dataUrl });
    });
    return jobs;
  }

  /* サーバーへ送るドキュメントを作る（Base64を除去しURLだけ残す） */
  function toServerDoc(doc) {
    return JSON.parse(JSON.stringify(doc, function (key, value) {
      return key === 'dataUrl' || key === '_sync' ? undefined : value;
    }));
  }

  /* 中身が空の新規プレースホルダは同期しない（端末ごとの空「新規物件」乱立を防ぐ） */
  function isEmptyDoc(doc) {
    return !doc.project.caseLink && (!doc.elements || doc.elements.length === 0) &&
           (!doc.drawings || doc.drawings.length === 0) && !doc.project.address && !doc.project.memo &&
           !doc.project.surveyor && (!doc.project.name || doc.project.name === '新規物件');
  }

  function apiErr(r, what) {
    if (r && r.offline) return what + '：サーバーに接続できません';
    return what + '：' + ((r && r.error) || '不明なエラー');
  }

  /* 1物件をサーバーへ保存。resolve({ok, error}) */
  function pushDoc(doc) {
    var snapshot = toServerDoc(doc);
    var state = doc._sync;
    var snapshotImages = {};
    App.eachProjectPhoto(snapshot, function (p) { snapshotImages[p.id] = p; });
    (snapshot.drawings || []).forEach(function (dw) { snapshotImages['bg_' + dw.id] = dw.background; });
    var jobs = pendingUploads(doc);
    var chain = Promise.resolve(null);   // null=エラーなし／文字列=エラー内容
    jobs.forEach(function (job) {
      chain = chain.then(function (err) {
        if (err) return err;             // 1枚でも失敗したら以降は送らない（次回リトライ）
        return App.api.uploadPhoto(doc.project.id, job.uid, dataUrlToBlob(job.dataUrl), job.original)
          .then(function (r) {
            if (job.original && r && r.ok) {
              job.ref.uploaded = snapshotImages[job.uid].original.uploaded = true;
              return null;
            }
            if (r && r.ok && r.url) {
              job.ref.url = snapshotImages[job.uid].url = r.url;
              return null;
            }
            return apiErr(r, job.original ? '元写真の送信に失敗' : '写真の送信に失敗');
          });
      });
    });
    if (snapshot.project.caseLink && snapshot.project.caseLink.signature) {
      var sources = new Map();
      (doc.elements || []).forEach(function (point, pointIndex) {
        (point.photos || []).forEach(function (photo) { sources.set(photo.id, { photo: photo, pointIndex: pointIndex }); });
      });
      sources.forEach(function (source) {
        var photo = source.photo;
        var file = snapshotImages[photo.id];
        var marker = file.measurementRevision;
        if (!marker || file.uploadedMeasurement === marker) return;
        chain = chain.then(async function (error) {
          if (error) return error;
          try {
            var input = Object.assign({}, photo, { measurements: file.measurements });
            var location = App.measureSharing.location(snapshot.elements[source.pointIndex], file);
            var blob = await App.photo.renderMeasuredJpeg(input, snapshot.project.id, {
              title: [snapshot.project.name, location].filter(Boolean).join('\n')
            });
            var result = await App.api.uploadMeasurement(snapshot.project.id, file.id, marker, blob);
            if (!result.ok) return apiErr(result, '採寸画像の送信に失敗');
            file.uploadedMeasurement = marker;
            if (photo.measurementRevision === marker) photo.uploadedMeasurement = marker;
            return null;
          } catch (failure) {
            return '採寸画像の準備に失敗：' + failure.message;
          }
        });
      });
    }
    return chain.then(function (error) {
      if (error) return { ok: false, error: error };
      return App.api.saveProject({
        projectUid: snapshot.project.id,
        baseRevision: state.revision,
        mutationId: state.mutationId,
        doc: snapshot,
      });
    });
  }

  function changeSync(doc, fields) {
    return App.store.updateSyncDoc(doc.project.id, doc, function (saved) {
      saved._sync = Object.assign({}, saved._sync, fields);
      return saved;
    }, null, { metadataOnly: true });
  }

  function conflict(doc, row) {
    var revision = row ? row.revision : null;
    var deleted = row ? !!row.deleted : false;
    var known = doc._sync && doc._sync.conflict;
    if (known && known.revision === revision && known.deleted === deleted) return Promise.resolve();
    return changeSync(doc, { conflict: { revision: revision, deleted: deleted } });
  }

  function sameLegacyDoc(local, remote) {
    if (!pendingUploads(local).length && legacyMeta[local.project.id] &&
        Date.parse(local.project.updatedAt) <= legacyMeta[local.project.id]) {
      // 旧クライアントの確定済み端末キャッシュ。差分があれば取り込み前に退避する。
      return true;
    }
    return JSON.stringify(toServerDoc(local)) === JSON.stringify(remote);
  }

  function editorOpen(id) {
    return App.store.currentProjectId() === id && !!document.querySelector('#modal-root .modal-overlay');
  }

  async function pull(row, local) {
    var remote = await App.api.getProject(row.projectUid);
    if (!remote.ok) return remote;
    if (!remote.doc) return { ok: false, error: '物件の本文を取得できません' };
    var legacy = local && !Number.isSafeInteger((local._sync || {}).revision);
    if (legacy && !sameLegacyDoc(local, remote.doc)) {
      await conflict(local, remote);
      return { ok: false, conflict: true };
    }
    await App.store.applyRemoteDoc(remote.doc, remote.revision, local, remote.deletedAt,
      legacy && JSON.stringify(toServerDoc(local)) !== JSON.stringify(remote.doc));
    return { ok: true };
  }

  function retainUploadedLinks(saved, sent) {
    var assets = new Map();
    App.eachProjectPhoto(sent, function (photo) { assets.set(photo.id, photo); });
    App.eachProjectPhoto(saved, function (photo) {
      var uploaded = assets.get(photo.id);
      if (!uploaded) return;
      if (uploaded.url) photo.url = uploaded.url;
      if (photo.original && uploaded.original && uploaded.original.uploaded) photo.original.uploaded = true;
      if (uploaded.uploadedMeasurement) photo.uploadedMeasurement = uploaded.uploadedMeasurement;
    });
    (sent.drawings || []).forEach(function (drawing) {
      var target = saved.drawings.find(function (item) { return item.id === drawing.id; });
      if (target && drawing.background && drawing.background.url) target.background.url = drawing.background.url;
    });
  }

  async function acknowledge(sent, revision) {
    await App.store.saveNow().catch(function () {});
    var latest = await App.store.getStoredProject(sent.project.id);
    if (!latest || !latest._sync || latest._sync.revision !== sent._sync.revision) return;
    var isSameEdit = latest._sync.mutationId === sent._sync.mutationId;
    await App.store.updateSyncDoc(sent.project.id, latest, function (saved) {
      if (isSameEdit) retainUploadedLinks(saved, sent);
      saved._sync = { revision: revision, mutationId: isSameEdit ? null : saved._sync.mutationId };
      return saved;
    }, null, { metadataOnly: true, onActive: isSameEdit ? function (active) { retainUploadedLinks(active, sent); } : null });
  }

  async function reconcile(doc, row) {
    var state = doc._sync || {};
    if (state.conflict) {
      await conflict(doc, row);
      return { ok: false, conflict: true };
    }
    if (row && state.mutationId && state.sent && state.sent === row.mutationId && state.mutationId !== row.mutationId) {
      await changeSync(doc, { revision: row.revision, sent: null });
      return { ok: true };
    }
    if (row && state.mutationId && state.mutationId === row.mutationId) {
      // 保存応答だけを受け取れなかった場合。再送せず、サーバーの確定済みの版を記録する。
      await acknowledge(doc, row.revision);
      return { ok: true };
    }
    var legacy = !Number.isSafeInteger(state.revision);
    if (row && legacy && !state.mutationId) {
      if (!editorOpen(doc.project.id)) return pull(row, doc);
      return { ok: true };
    }
    if (row && !state.mutationId) {
      if (row.revision !== state.revision && !editorOpen(doc.project.id)) return pull(row, doc);
      return { ok: true };
    }
    if (row ? row.deleted || row.revision !== state.revision : state.revision > 0 || legacyMeta[doc.project.id]) {
      await conflict(doc, row);
      return { ok: false, conflict: true };
    }
    if (isEmptyDoc(doc) && !row) return { ok: true };
    if (legacy || state.sent !== state.mutationId) {
      var mutation = state.mutationId || App.uid('change');
      if (!await changeSync(doc, { revision: state.revision || 0, mutationId: mutation, sent: mutation })) {
        return { ok: true };
      }
      doc = await App.store.getStoredProject(doc.project.id);
    }
    if (!doc._sync.mutationId || doc._sync.conflict || doc._sync.sent !== doc._sync.mutationId) return { ok: true };
    var result = await pushDoc(doc);
    if (result.ok && Number.isSafeInteger(result.revision)) {
      await acknowledge(doc, result.revision);
      return result;
    }
    if (result.code === 'revision_conflict') {
      var latest = await App.store.getStoredProject(doc.project.id);
      if (latest && latest._sync && latest._sync.mutationId) await conflict(latest, result);
      return { ok: false, conflict: true };
    }
    return { ok: false, error: apiErr(result, 'サーバーに保存できませんでした') };
  }

  async function syncProjects() {
    var list = await App.api.listProjects();
    if (!list.ok) return { ok: false, error: apiErr(list, '物件一覧の取得に失敗') };
    if (!list.revisionSync) return { ok: false, error: 'サーバーがこの同期方式に対応していません' };
    if (!running) return { ok: false };
    var rows = new Map(list.projects.map(function (row) { return [row.projectUid, row]; }));
    var trashed = new Set(App.store.listTrashedProjects().map(function (item) { return item.id; }));
    var docs = await App.store.getSyncDocs(rows);
    var error = null;
    var active = App.store.currentProjectId();
    for (var doc of docs) {
      if (!running) break;
      var uid = doc.project.id, row = rows.get(uid), state = doc._sync || {};
      rows.delete(uid);
      if (trashed.has(uid) && !row) {
        if (state.deleted && !state.mutationId && !state.conflict) await App.store.dropProjectLocal(uid);
        continue;
      }
      if (trashed.has(uid) && state.revision === 0 && !state.sent) continue;
      var result = await reconcile(doc, row);
      if (!result.ok && (!result.conflict || uid === active)) error = result;
    }
    for (var row of rows.values()) {
      if (!running) break;
      if (App.store.hasStoredProject(row.projectUid)) continue;
      var result = await pull(row, null);
      if (!result.ok) error = result;
    }
    return error || { ok: true };
  }

  function syncOnce() {
    if (inFlight) return inFlight;
    inFlight = syncProjects().catch(function (error) {
      return { ok: false, error: '同期処理でエラーが発生しました ' + error.message };
    }).then(function (result) {
      inFlight = null;
      lastResult = result;
      App.events.emit('sync', result);
      return result;
    });
    return inFlight;
  }

  function scheduleSync() {
    if (!running) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(syncOnce, 600);
  }

  App.events.on('stored', scheduleSync);
  window.addEventListener('online', function () { if (running) syncOnce(); });

  App.sync = {
    isRunning: function () { return running; },
    lastResult: function () { return lastResult; },
    hasContent: function (doc) { return doc && !isEmptyDoc(doc); },

    setTrashed: async function (doc, deleted) {
      if (!running) throw new Error('サーバーに接続してから操作してください');
      await syncOnce();
      var saved = await App.store.getStoredProject(doc.project.id);
      var state = saved && saved._sync;
      if (!state || !state.revision || state.mutationId || state.conflict || state.deleted === deleted) {
        if (state && state.deleted === deleted && !state.conflict) return;
        throw new Error('保留中の編集を同期してから操作してください');
      }
      var action = deleted ? 'project_delete' : 'project_restore';
      var result = await App.api.changeProjectVersion(action, { projectUid: saved.project.id,
        baseRevision: state.revision, mutationId: App.uid('change') });
      if (!result.ok) throw new Error(result.error);
      var remote = await App.api.getProject(saved.project.id);
      if (!remote.ok) throw new Error(remote.error);
      await App.store.applyRemoteDoc(remote.doc, remote.revision, saved, remote.deletedAt);
    },

    useDeviceVersion: async function (id, remote, expectedMutation) {
      await App.store.saveNow();
      var local = await App.store.getStoredProject(id);
      if (!local || !local._sync || !local._sync.conflict || remote.deleted ||
          local._sync.mutationId !== expectedMutation || local._sync.conflict.revision !== remote.revision) return false;
      var changed = await changeSync(local, { revision: remote.revision, conflict: null, sent: null, mutationId: App.uid('change') });
      if (changed) scheduleSync();
      return changed;
    },

    useServerVersion: async function (id, remote, expectedMutation) {
      await App.store.saveNow();
      var local = await App.store.getStoredProject(id);
      if (!local || !local._sync || !local._sync.conflict || local._sync.mutationId !== expectedMutation ||
          local._sync.conflict.revision !== remote.revision) return false;
      var latest = await App.api.getProject(id);
      if (!latest.ok || latest.revision !== remote.revision) return false;
      return App.store.applyRemoteDoc(latest.doc, latest.revision, local, latest.deletedAt, true);
    },

    start: async function () {
      if (running || !App.api.enabled()) return;
      running = true;
      legacyMeta = await App.store.getSyncMeta();
      pollTimer = setInterval(function () {
        if (navigator.onLine !== false) syncOnce();
      }, App.config.pollIntervalMs || 8000);
      await syncOnce();
    },

    stop: function () {
      running = false;
      clearInterval(pollTimer);
      clearTimeout(pushTimer);
    },

    now: async function () {
      var result = await syncOnce();
      if (result.conflict) App.ui.toast('別端末で更新あり。入力は端末に保持しています', 5000);
      else if (!result.ok) App.ui.toast(result.error + '。保存状況を確認してください', 6000);
      else if (App.state && (App.state._saving || (App.state._sync || {}).mutationId)) App.ui.toast('サーバーへの保存待ちです', 3000);
      else App.ui.toast('同期を確認しました', 2500);
      return result;
    },
  };
})();

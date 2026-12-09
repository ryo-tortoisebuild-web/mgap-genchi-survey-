/* サーバーAPIクライアント（fetchの薄いラッパー）。
   認証はログインで得たトークンを Authorization: Bearer で送る（Cookie不使用でCORSが単純）。 */
window.App = window.App || {};

(function () {
  var TOKEN_KEY = 'genchi_token';

  function base() { return (App.config && App.config.apiBase) || ''; }
  function authHeaders() {
    var token = App.api.getToken();
    return token ? { Authorization: 'Bearer ' + token, 'X-Auth-Token': token } : {};
  }

  App.api = {
    enabled: function () { return !!base(); },

    getToken: function () {
      try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
    },
    setToken: function (t) {
      try { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); } catch (e) {}
    },

    /* JSONで叩く共通処理。ネットワーク不通は {ok:false, offline:true} を返す */
    call: function (action, opts) {
      opts = opts || {};
      var url = base() + '?action=' + encodeURIComponent(action);
      if (opts.query) {
        Object.keys(opts.query).forEach(function (k) {
          url += '&' + encodeURIComponent(k) + '=' + encodeURIComponent(opts.query[k]);
        });
      }
      var headers = authHeaders();
      var init = { method: opts.method || 'GET', headers: headers, cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(20000);
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      return fetch(url, init).then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) { data = data || {}; data.ok = false; data.status = res.status; }
          return data;
        }).catch(function () {
          return { ok: false, error: 'サーバー応答が不正です', status: res.status };
        });
      }).catch(function () {
        return { ok: false, offline: true, error: 'サーバーに接続できません' };
      });
    },

    /* 写真アップロード（multipart）。dataUrl(JPEG) をファイルとして送る */
    uploadPhoto: function (projectUid, photoUid, blob, original) {
      var url = base() + '?action=' + (original ? 'photo_original' : 'photo');
      var fd = new FormData();
      fd.append('projectUid', projectUid);
      fd.append('photoUid', photoUid);
      fd.append('file', blob, photoUid + (original ? '.bin' : '.jpg'));
      var init = { method: 'POST', headers: authHeaders(), body: fd };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(90000);
      return fetch(url, init)
        .then(function (res) {
          if (res.status === 413) return { ok: false, error: '画像サイズが大きすぎます' };
          return res.json();
        })
        .catch(function () { return { ok: false, offline: true }; });
    },

    downloadPhotoOriginal: async function (projectUid, photoUid) {
      var url = base() + '?action=photo_original&projectUid=' + encodeURIComponent(projectUid) +
        '&photoUid=' + encodeURIComponent(photoUid);
      var response = await fetch(url, { headers: authHeaders(), cache: 'no-store' });
      if (!response.ok) throw new Error('元写真を取得できませんでした');
      return response.blob();
    },

    uploadMeasurement: async function (projectUid, photoUid, marker, blob) {
      var form = new FormData();
      form.append('projectUid', projectUid);
      form.append('photoUid', photoUid);
      form.append('marker', marker);
      form.append('file', blob, photoUid + '.jpg');
      try {
        var init = { method: 'POST', headers: authHeaders(), body: form };
        if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) init.signal = AbortSignal.timeout(90000);
        var response = await fetch(base() + '?action=measurement_image', init);
        return await response.json();
      } catch (_) { return { ok: false, error: '採寸画像を送信できませんでした' }; }
    },

    downloadPhotoSource: async function (projectUid, photoUid, original) {
      if (original) return App.api.downloadPhotoOriginal(projectUid, photoUid);
      var url = base() + '?action=photo_source&projectUid=' + encodeURIComponent(projectUid) + '&photoUid=' + encodeURIComponent(photoUid);
      var response = await fetch(url, { headers: authHeaders(), cache: 'no-store' });
      if (!response.ok) throw new Error('画像を取得できませんでした');
      return response.blob();
    },

    // --- 各エンドポイント ---
    status:      function () { return App.api.call('status'); },
    register:    function (u, p, setupKey) { return App.api.call('register', { method: 'POST', body: { username: u, password: p, setupKey: setupKey || '' } }); },
    login:       function (u, p) { return App.api.call('login', { method: 'POST', body: { username: u, password: p } }); },
    logout:      function () { return App.api.call('logout', { method: 'POST' }); },
    me:          function () { return App.api.call('me'); },
    listProjects:function () { return App.api.call('projects'); },
    getProject:  function (uid) { return App.api.call('project', { query: { uid: uid } }); },
    saveProject: function (payload) { return App.api.call('project_save', { method: 'POST', body: payload }); },
    projectHistory: function (uid, before) {
      return App.api.call('project_history', { query: before ? { uid: uid, before: before } : { uid: uid } });
    },
    projectHistoryVersion: function (uid, revision) { return App.api.call('project_history_version', { query: { uid: uid, revision: revision } }); },
    changeProjectVersion: function (action, payload) { return App.api.call(action, { method: 'POST', body: payload }); },
    listTrash:   function () { return App.api.call('trash'); },
    purgeTrash:  function () { return App.api.call('trash_purge'); },

    // --- メンバー管理（管理者のみ） ---
    listMembers:  function () { return App.api.call('members'); },
    addMember:    function (u, p, isAdmin) { return App.api.call('member_add', { method: 'POST', body: { username: u, password: p, isAdmin: !!isAdmin } }); },
    resetMemberPassword: function (id, p) { return App.api.call('member_password', { method: 'POST', body: { id: id, password: p } }); },
    deleteMember: function (id) { return App.api.call('member_delete', { method: 'POST', body: { id: id } }); },
  };
})();

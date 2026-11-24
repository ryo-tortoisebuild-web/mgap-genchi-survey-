/**
 * MGAP LINE受信の既存Apps Scriptに追加する。
 * LINEの案件仕分けと採寸画像の保存は、同じフォルダ選択・作成処理を使う。
 */
function syncGenchiMeasurements() {
  const props = PropertiesService.getScriptProperties();
  const api = props.getProperty("GENCHI_MEASUREMENT_API_URL");
  const key = props.getProperty("GENCHI_MEASUREMENT_WORKER_KEY");
  const rootId = props.getProperty("DRIVE_PROJECT_ROOT_FOLDER_ID");
  if (!/^https:\/\/[^?#]+\/api\.php$/.test(api || "") || !key || key.length < 32 || !rootId) {
    throw new Error("現地調査の接続先、連携専用キー、Drive案件フォルダを設定してください。");
  }
  const context = { api, key, root: DriveApp.getFolderById(rootId), props };
  const stopAt = Date.now() + 4 * 60 * 1000;
  for (let i = 0; i < 8 && Date.now() < stopAt; i++) {
    const job = genchiMeasurementRequest_(context, "measurement_work", {}).job;
    if (!job) return;
    genchiExportMeasurement_(context, job);
  }
}

function genchiMeasurementRequest_(context, action, body, query) {
  const suffix = Object.keys(query || {}).map(key => "&" + key + "=" + encodeURIComponent(query[key])).join("");
  const options = {
    headers: { Authorization: "Bearer " + context.key, "X-Auth-Token": context.key },
    followRedirects: false,
    muteHttpExceptions: true,
  };
  if (body) {
    options.method = "post";
    options.contentType = "application/json";
    options.payload = JSON.stringify(body);
  }
  const response = UrlFetchApp.fetch(context.api + "?action=" + action + suffix, options);
  if (response.getResponseCode() !== 200) throw new Error("現地調査API " + response.getResponseCode());
  return action === "measurement_download" ? response.getBlob() : JSON.parse(response.getContentText());
}

function genchiStop_(code) {
  const error = new Error(code);
  error.genchiCode = code;
  throw error;
}

function genchiInFolder_(file, parentId) {
  const parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === parentId) return true;
  }
  return false;
}

function mgapIsCaseFolder_(folder, root) {
  if (folder.isTrashed()) return false;
  const parents = folder.getParents();
  while (parents.hasNext()) {
    const client = parents.next();
    if (!client.isTrashed() && genchiInFolder_(client, root.getId())) return true;
  }
  return false;
}

function mgapFolderByName_(parent, name) {
  const matches = parent.getFoldersByName(name);
  let candidate = null;
  while (matches.hasNext()) {
    const folder = matches.next();
    if (folder.isTrashed()) continue;
    if (candidate) genchiStop_("folder_ambiguous");
    candidate = folder;
  }
  return candidate || parent.createFolder(name);
}

/* 既存のLINE仕分けと採寸のどちらも、この関数はスクリプトロック取得中に呼ぶ。 */
function resolveMgapCaseFolder_(root, project, props, overrideId) {
  const id = String(project.pageId || "").replace(/-/g, "").toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(id)) genchiStop_("case_missing");
  const key = "MGAP_CASE_DRIVE_" + id;
  const stored = props.getProperty(key);
  if (stored && overrideId && stored !== overrideId) genchiStop_("binding_changed");
  if (stored || overrideId) {
    const folder = DriveApp.getFolderById(stored || overrideId);
    if (!mgapIsCaseFolder_(folder, root)) genchiStop_("binding_changed");
    if (!stored) {
      // 手動で指定した既存フォルダが別案件で使われていれば保留する。
      const registered = props.getProperties();
      if (Object.keys(registered).some(name => name !== key && name.startsWith("MGAP_CASE_DRIVE_") && registered[name] === overrideId)) {
        genchiStop_("binding_changed");
      }
      props.setProperty(key, folder.getId());
    }
    return folder;
  }
  const client = sanitizeForFileName_(project.client || "");
  const name = sanitizeForFileName_(extractProjectName_(project.title || ""));
  const workType = sanitizeForFileName_(project.workType || "");
  if (!client || !name) genchiStop_("case_missing");
  const clientFolder = mgapFolderByName_(root, client);
  const folder = mgapFolderByName_(clientFolder, [client, name, workType].filter(Boolean).join("_"));
  const registered = props.getProperties();
  if (Object.keys(registered).some(other => other !== key && other.startsWith("MGAP_CASE_DRIVE_") && registered[other] === folder.getId())) {
    genchiStop_("folder_ambiguous");
  }
  props.setProperty(key, folder.getId());
  return folder;
}

function genchiMeasurementFolder_(context, job) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(3000)) genchiStop_("transient");
  try {
    if (job.boundNotionId && job.boundNotionId !== job.notionId) genchiStop_("binding_changed");
    let overrideCase = job.folderOverride;
    let overridePhotoFolder = null;
    if (overrideCase && !job.boundFolderId) {
      let chosen;
      try { chosen = DriveApp.getFolderById(overrideCase); } catch (_) { genchiStop_("binding_changed"); }
      if (!chosen) genchiStop_("binding_changed");
      if (!mgapIsCaseFolder_(chosen, context.root)) {
        if (chosen.isTrashed() || chosen.getName() !== "現調写真") genchiStop_("binding_changed");
        const parents = chosen.getParents();
        const matchingParents = [];
        while (parents.hasNext()) {
          const parent = parents.next();
          if (mgapIsCaseFolder_(parent, context.root)) matchingParents.push(parent);
        }
        if (matchingParents.length !== 1) genchiStop_("binding_changed");
        overrideCase = matchingParents[0].getId();
        overridePhotoFolder = chosen;
      }
    }
    const caseFolder = resolveMgapCaseFolder_(context.root, {
      pageId: job.notionId, title: job.title, client: job.client, workType: job.workType,
    }, context.props, job.boundCaseFolderId || overrideCase);
    if (job.boundCaseFolderId && caseFolder.getId() !== job.boundCaseFolderId) genchiStop_("binding_changed");
    if (job.boundFolderId) {
      const folder = DriveApp.getFolderById(job.boundFolderId);
      if (folder.isTrashed() || !genchiInFolder_(folder, caseFolder.getId())) genchiStop_("binding_changed");
      return { caseFolder, folder };
    }
    return { caseFolder, folder: overridePhotoFolder || mgapFolderByName_(caseFolder, "現調写真") };
  } finally {
    lock.releaseLock();
  }
}

function genchiSaveMeasuredFile_(context, job, folder, scope) {
  const name = "採寸_" + job.projectUid + "_" + job.photoUid + ".jpg";
  const blob = genchiMeasurementRequest_(context, "measurement_download", null, scope).setName(name);
  let file = null;
  if (job.driveId) {
    file = DriveApp.getFileById(job.driveId);
  } else {
    const matches = folder.getFilesByName(name);
    if (matches.hasNext()) {
      file = matches.next();
      if (matches.hasNext()) genchiStop_("case_ambiguous");
    }
  }
  if (!file) return folder.createFile(blob);
  if (file.isTrashed() || !genchiInFolder_(file, folder.getId())) genchiStop_("binding_changed");
  genchiUpdateDriveFile_(file.getId(), blob);
  return file;
}

function genchiUpdateDriveFile_(id, blob) {
  // バイナリの上書きは、文字列を受け取る DriveApp.setContent ではなくDrive APIを使う。
  const url = "https://www.googleapis.com/upload/drive/v3/files/" + encodeURIComponent(id) + "?uploadType=media&supportsAllDrives=true";
  const response = UrlFetchApp.fetch(url, {
    method: "patch", headers: { Authorization: "Bearer " + ScriptApp.getOAuthToken() },
    contentType: "image/jpeg", payload: blob.getBytes(), muteHttpExceptions: true,
  });
  if (response.getResponseCode() !== 200) genchiStop_("drive");
}

function genchiExportMeasurement_(context, job) {
  const scope = { id: job.id, lease: job.lease, revision: job.revision };
  function report(stage, data) {
    return genchiMeasurementRequest_(context, "measurement_report", Object.assign({}, scope, data, { stage }));
  }
  try {
    const { caseFolder, folder } = genchiMeasurementFolder_(context, job);
    report("bind", { caseFolderId: caseFolder.getId(), folderId: folder.getId() });
    const file = genchiSaveMeasuredFile_(context, job, folder, scope);
    report("done", { driveId: file.getId() });
  } catch (error) {
    try {
      report("retry", { error: error.genchiCode || "transient" });
    } catch (_) {
      // PHPに結果を返せなければリース期限後に同じ画像を再試行できる。
      console.warn("現地調査のDrive保存結果を返せませんでした。");
    }
  }
}

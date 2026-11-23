/**
 * MGAP帳票連携のApps Scriptに追加する。案件マスター、Drive親フォルダ、
 * Notion認証は帳票連携で使っている設定を参照する。
 */
function syncGenchiMeasurements() {
  const props = PropertiesService.getScriptProperties();
  const api = props.getProperty("GENCHI_MEASUREMENT_API_URL");
  const key = props.getProperty("GENCHI_MEASUREMENT_WORKER_KEY");
  const app = props.getProperty("GENCHI_APP_URL");
  if (!/^https:\/\/[^?#]+\/api\.php$/.test(api || "") || !/^https:\/\/[^?#]+\/$/.test(app || "") || !key || key.length < 32) {
    throw new Error("現地調査のURLと連携専用キーを設定してください。");
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    const context = { api, key, app, projects: null };
    const stopAt = Date.now() + 4 * 60 * 1000;
    for (let i = 0; i < 8 && Date.now() < stopAt; i++) {
      const job = genchiMeasurementRequest_(context, "measurement_work", {}).job;
      if (!job) return;
      genchiExportMeasurement_(context, job);
    }
  } finally {
    lock.releaseLock();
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
  return action === "measurement_original" ? response.getBlob() : JSON.parse(response.getContentText());
}

function genchiExportMeasurement_(context, job) {
  const scope = { id: job.id, lease: job.lease, revision: job.revision };
  function report(stage, data) {
    return genchiMeasurementRequest_(context, "measurement_report", Object.assign({}, scope, data, { stage }));
  }
  let failure = "notion";
  try {
    const project = genchiExistingProject_(context, job);
    failure = "drive";
    const { caseFolder, folder } = genchiExistingFolder_(project, job);
    const target = { notionId: project.id, caseFolderId: caseFolder.getId(), folderId: folder.getId() };
    failure = "transient";
    report("bind", target);

    failure = "drive";
    const file = genchiSaveOriginal_(context, job, folder, scope);
    failure = "transient";
    if (!report("drive", { driveId: file.getId() }).current) {
      report("retry", { error: "transient" });
      return;
    }

    failure = "notion";
    const blockId = genchiWriteNotion_(context.app, project.id, job, file.getUrl());
    failure = "transient";
    report("done", { blockId });
  } catch (error) {
    try {
      report("retry", { error: error.genchiCode || failure });
    } catch (_) {
      // 応答が途切れた場合も、リースの期限後に再開できる。
      console.warn("現地調査の連携結果を返せませんでした。");
    }
  }
}

function genchiStop_(code) {
  const error = new Error(code);
  error.genchiCode = code;
  throw error;
}

function genchiNotionId_(id) {
  return String(id || "").replace(/-/g, "").toLowerCase();
}

function genchiProjectText_(s) {
  return String(s || "").normalize("NFKC").trim().replace(/\s+/g, " ");
}

function genchiExistingProject_(context, job) {
  if (!context.projects) context.projects = notionListProjects_();
  const linkedId = genchiNotionId_(job.notionId);
  if (linkedId && job.boundNotionId && linkedId !== job.boundNotionId) genchiStop_("binding_changed");
  const id = job.boundNotionId || linkedId;
  const name = genchiProjectText_(job.projectName);
  const matches = context.projects.filter(project => id
    ? genchiNotionId_(project.id) === id
    : name && [project.name, stripTitlePrefix_(project.name)].some(title => genchiProjectText_(title) === name));
  if (matches.length > 1) genchiStop_("case_ambiguous");
  if (!matches.length) genchiStop_("case_missing");
  const project = notionGetProject_(matches[0].id);
  if (!id && job.address && project.address && genchiProjectText_(job.address) !== genchiProjectText_(project.address)) {
    genchiStop_("case_missing");
  }
  project.id = genchiNotionId_(project.id);
  return project;
}

function genchiOneFolder_(parent, name, optional) {
  const matches = parent.getFoldersByName(name);
  if (!matches.hasNext()) {
    if (optional) return null;
    genchiStop_("folder_missing");
  }
  const folder = matches.next();
  if (matches.hasNext()) genchiStop_("case_ambiguous");
  if (folder.isTrashed()) genchiStop_("folder_missing");
  return folder;
}

function genchiInFolder_(file, id) {
  const parents = file.getParents();
  while (parents.hasNext()) {
    if (parents.next().getId() === id) return true;
  }
  return false;
}

function genchiExistingFolder_(project, job) {
  const root = getFolderByIdProp_("DRIVE_CLIENT_ROOT_FOLDER_ID");
  if (job.boundCaseFolderId) {
    if (job.folderId && job.folderId !== job.boundCaseFolderId && job.folderId !== job.boundFolderId) genchiStop_("binding_changed");
    const caseFolder = DriveApp.getFolderById(job.boundCaseFolderId);
    const folder = job.boundFolderId === job.boundCaseFolderId ? caseFolder : DriveApp.getFolderById(job.boundFolderId);
    const parents = caseFolder.getParents();
    let underRoot = false;
    while (parents.hasNext() && !underRoot) underRoot = genchiInFolder_(parents.next(), root.getId());
    if (caseFolder.isTrashed() || folder.isTrashed() || !underRoot ||
        (folder.getId() !== caseFolder.getId() && !genchiInFolder_(folder, caseFolder.getId()))) genchiStop_("binding_changed");
    return { caseFolder, folder };
  }
  const client = project.client || "取引先未設定";
  const clientFolder = genchiOneFolder_(root, client, false);
  const caseName = [client, stripTitlePrefix_(project.name), project.workContent].filter(Boolean).join("_");
  const caseFolder = genchiOneFolder_(clientFolder, caseName, false);
  const caseId = caseFolder.getId();
  const child = genchiOneFolder_(caseFolder, "現調写真", true);
  const childId = child ? child.getId() : "";
  if (job.folderId && job.folderId !== caseId && job.folderId !== childId) genchiStop_("binding_changed");
  return { caseFolder, folder: child || caseFolder };
}

function genchiSaveOriginal_(context, job, folder, scope) {
  if (job.driveId) {
    const file = DriveApp.getFileById(job.driveId);
    if (file.isTrashed() || !genchiInFolder_(file, folder.getId())) genchiStop_("binding_changed");
    return file;
  }
  const originalName = String(job.filename || "元写真").replace(/[\/\\\r\n\u0000]/g, "_").slice(0, 150);
  const name = job.projectUid + "_" + job.photoUid + "_" + originalName;
  const matches = folder.getFilesByName(name);
  if (matches.hasNext()) {
    const file = matches.next();
    if (matches.hasNext()) genchiStop_("case_ambiguous");
    if (file.isTrashed()) genchiStop_("binding_changed");
    return file;
  }
  const original = genchiMeasurementRequest_(context, "measurement_original", null, scope);
  return folder.createFile(original.setName(name));
}

function genchiWriteNotion_(app, pageId, job, driveUrl) {
  pageId = pageId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const label = "現地調査・採寸｜";
  const lines = job.dimensions.map(item => String(item.name || "寸法").slice(0, 80) + " " + item.mm + " mm");
  const text = label + String(job.point || "撮影ポイント").slice(0, 150)
    + (lines.length ? "\n" + lines.join("\n") : "\n寸法の入力なし");
  const chunks = [];
  const characters = Array.from(text);
  for (let index = 0; index < characters.length && chunks.length < 90; index += 900) {
    chunks.push({ type: "text", text: { content: characters.slice(index, index + 900).join("") } });
  }
  const richText = chunks.concat([
    { type: "text", text: { content: "\nDriveの元写真", link: { url: driveUrl } } },
    { type: "text", text: { content: " ｜ " } },
    { type: "text", text: { content: "アプリの採寸一覧を開く", link: { url: app + "?project=" + encodeURIComponent(job.projectUid) + "#measure" } } },
  ]);

  const ids = [];
  let cursor = null;
  do {
    const path = "/blocks/" + pageId + "/children?page_size=100";
    const page = notionRequest_(path + (cursor ? "&start_cursor=" + encodeURIComponent(cursor) : ""), "get");
    for (const block of page.results) {
      if (block.type !== "paragraph") continue;
      const existing = block.paragraph.rich_text;
      if (block.id === job.blockId || (existing[0]?.text?.content.startsWith(label) &&
          existing.some(part => part.text?.link?.url === driveUrl))) ids.push(block.id);
    }
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);
  if (ids.length > 1) genchiStop_("case_ambiguous");
  if (ids.length) {
    notionRequest_("/blocks/" + ids[0], "patch", { paragraph: { rich_text: richText } });
    return ids[0];
  }
  const result = notionRequest_("/blocks/" + pageId + "/children", "patch", { children: [
    { type: "paragraph", paragraph: { rich_text: richText } },
  ] });
  return result.results[0].id;
}

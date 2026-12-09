import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const projectUid = 'prj_fixture';
const photoUid = 'ph_fixture';
const notionId = '12345678-1234-4123-8123-123456789abc';
const key = 'test-worker-key-that-is-longer-than-32-characters';
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ii0AAAAASUVORK5CYII=', 'base64');

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('a Notion selection exports to Drive without a LINE worker or web-facing queue', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'genchi-export-test-'));
  const serverDir = join(workdir, 'server');
  const db = join(workdir, 'db.sqlite');
  const port = await reservePort();
  const url = new URL(`http://127.0.0.1:${port}/api.php`);
  await cp(new URL('../server/', import.meta.url), serverDir, {
    recursive: true,
    filter: file => !/\/(config\.php|uploads|data)$/.test(file),
  });
  await writeFile(join(serverDir, 'config.php'), `<?php
    return [
      'db'=>['driver'=>'sqlite','sqlite_path'=>${JSON.stringify(db)}],
      'allowed_origins'=>[],'token_ttl_days'=>1,'setup_key'=>'test-registration',
      'original_photo_dir'=>${JSON.stringify(join(workdir, 'originals'))},
      'case_signing_key'=>'${key}',
      'measurement_drive'=>['root_folder_id'=>'root','account_email'=>'integration@example.test',
        'client_id'=>'test','client_secret'=>'test','refresh_token'=>'test']
    ];`);
  const php = spawn('php', ['-d', 'opcache.enable=0', '-S', `127.0.0.1:${port}`, '-t', serverDir], { stdio: ['ignore', 'ignore', 'pipe'] });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('PHP server startup timeout')), 5000);
      php.once('error', error => { clearTimeout(timer); reject(error); });
      php.stderr.once('data', () => { clearTimeout(timer); resolve(); });
    });

    function call(action, token, method, data, query = {}) {
      const requestUrl = new URL(url);
      requestUrl.search = new URLSearchParams({ action, ...query });
      const args = ['--silent', '--show-error', '--max-time', '5', '--request', method,
        '--header', 'Authorization: Bearer ' + token, '--write-out', '\n%{http_code}'];
      if (Array.isArray(data)) args.push(...data);
      else if (data !== undefined) args.push('--header', 'Content-Type: application/json', '--data', JSON.stringify(data));
      const output = execFileSync('curl', [...args, requestUrl.href]);
      const status = Number(output.subarray(-3));
      const bytes = output.subarray(0, -4);
      return { status, data: JSON.parse(bytes) };
    }

    const { data: account } = call('register', '', 'POST', {
      setupKey: 'test-registration', username: 'fixture', password: 'fixture-only-password',
    });
    assert.ok(account.token);
    assert.equal(call('measurement_work', account.token, 'POST', {}).status, 404);
    assert.equal(call('notion_cases', '', 'GET', undefined, { q: '101' }).status, 401);
    assert.equal(call('measurement_status', key, 'GET', undefined).status, 401);

    const inputFile = join(workdir, 'fixture.png');
    await writeFile(inputFile, original);
    function upload(picture, file) {
      return call('photo_original', account.token, 'POST', [
        '--form', 'projectUid=' + projectUid, '--form', 'photoUid=' + picture,
        '--form', 'file=@' + file,
      ]);
    }
    assert.equal(upload(photoUid, inputFile).status, 200);
    assert.equal(upload(photoUid, inputFile).status, 200);
    const different = join(workdir, 'different.png');
    await writeFile(different, Buffer.concat([original, Buffer.from('different')]));
    assert.equal(upload(photoUid, different).status, 409);

    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
    const two = Buffer.concat([jpeg, Buffer.from('edited')]);
    const filesForUpload = [join(workdir, 'measurement-one.jpg'), join(workdir, 'measurement-two.jpg')];
    await Promise.all([writeFile(filesForUpload[0], jpeg), writeFile(filesForUpload[1], two)]);
    function stage(uid, photo, marker, revision = 0) {
      return call('measurement_image', account.token, 'POST', [
        '--form', 'projectUid=' + uid, '--form', 'photoUid=' + photo,
        '--form', 'marker=' + marker, '--form', 'file=@' + filesForUpload[revision],
      ]);
    }
    function signedCase(id, title) {
      const data = { notionPageId: id.replaceAll('-', ''), title, client: '取引先', workType: 'クロス', address: 'テスト住所' };
      return { ...data, signature: createHmac('sha256', key).update(JSON.stringify(data)).digest('hex') };
    }
    const project = { id: projectUid, name: '採寸テスト101', address: 'テスト住所' };
    const picture = { id: photoUid, original: { name: '窓.png' }, measurements: [{ name: '枠の幅', mm: 1777 }] };
    const doc = { project, elements: [{ label: '洋室の窓', photos: [picture] }] };
    const revisions = new Map();
    function save(data = doc) {
      const uid = data.project.id;
      const result = call('project_save', account.token, 'POST', {
        projectUid: uid, doc: data, baseRevision: revisions.get(uid) || 0, mutationId: randomUUID(),
      });
      assert.equal(result.status, 200);
      revisions.set(uid, result.data.revision);
    }
    function status(uid = projectUid, picture = photoUid) {
      return call('measurement_status', account.token, 'GET', undefined, { projectUid: uid }).data.photos[picture];
    }
    save();
    assert.equal(status(), undefined);
    picture.measurementRevision = 'mx_one';
    assert.equal(stage(projectUid, photoUid, 'mx_one').status, 200);
    save();
    assert.equal(status(), undefined, 'photos without a selected Notion case never go to Drive');
    project.caseLink = signedCase(notionId, '施工：採寸テスト101');
    save();

    const current = call('project', account.token, 'GET', undefined, { uid: projectUid }).data;
    const oldSnapshot = structuredClone(doc);
    oldSnapshot.elements[0].photos[0].measurementRevision = 'mx_rejected';
    oldSnapshot.elements[0].photos[0].measurements[0].mm = 99;
    assert.equal(stage(projectUid, photoUid, 'mx_rejected', 1).status, 200);
    const pendingBefore = status();
    const stale = { projectUid, doc: oldSnapshot, baseRevision: current.revision - 1, mutationId: randomUUID() };
    assert.equal(call('project_save', account.token, 'POST', stale).data.code, 'revision_conflict');
    assert.equal(call('project_save', account.token, 'POST', { projectUid, doc: oldSnapshot }).data.code, 'revision_required');
    assert.deepEqual(status(), pendingBefore, 'rejected writes cannot change Drive jobs');
    assert.equal(call('project', account.token, 'GET', undefined, { uid: projectUid }).data.doc.elements[0].photos[0].measurements[0].mm, 1777);

    const history = call('project_history', account.token, 'GET', undefined, { uid: projectUid }).data;
    assert.deepEqual(history.versions.map(version => [version.revision, version.photos, version.dimensions]), [[3, 1, 1], [2, 1, 1], [1, 1, 1]]);
    assert.equal(call('project_history', '', 'GET', undefined, { uid: projectUid }).status, 401);
    assert.equal(call('project_delete', account.token, 'POST', { projectUid }).data.code, 'revision_required');

    const historyUid = 'prj_history_fixture';
    const historyDoc = { ...structuredClone(doc), project: { id: historyUid, name: '履歴試験' } };
    save(historyDoc);
    historyDoc.elements[0].photos[0].measurements[0].mm = 2222;
    save(historyDoc);
    const restore = { projectUid: historyUid, revision: 1, baseRevision: 2, mutationId: randomUUID() };
    assert.equal(call('project_history_restore', account.token, 'POST', restore).data.revision, 3);
    assert.equal(call('project_history_restore', account.token, 'POST', restore).data.revision, 3, 'retry leaves exactly one new revision');
    assert.equal(call('project_history_restore', account.token, 'POST', { ...restore, mutationId: randomUUID() }).status, 409);
    assert.equal(call('project', account.token, 'GET', undefined, { uid: historyUid }).data.doc.elements[0].photos[0].measurements[0].mm, 1777);
    assert.equal(call('project_history_version', account.token, 'GET', undefined, { uid: historyUid, revision: 2 }).data.doc.elements[0].photos[0].measurements[0].mm, 2222);

    const stateFile = join(workdir, 'fake-drive.json');
    const fixture = fileURLToPath(new URL('./fake-drive.php', import.meta.url));
    const root = { id: 'root', name: '案件マスター', parents: [], mimeType: 'application/vnd.google-apps.folder' };
    let state = { files: { root }, sequence: 0, loseFolderResponse: '取引先_採寸テスト101_クロス', loseImageResponse: true };
    const writeState = () => writeFile(stateFile, JSON.stringify(state));
    const run = async () => {
      const result = JSON.parse(execFileSync('php', [fixture, serverDir, stateFile]));
      state = JSON.parse(await readFile(stateFile, 'utf8'));
      return result;
    };
    const retryNow = () => execFileSync('php', ['-r',
      `(new PDO('sqlite:' . $argv[1]))->exec('UPDATE measurement_exports SET due_at=0');`, db]);
    const folders = () => Object.values(state.files).filter(file => file.mimeType === root.mimeType);
    const images = () => Object.values(state.files).filter(file => file.mimeType === 'image/jpeg');
    const addFolder = (id, name, parent) => { state.files[id] = { ...root, id, name, parents: [parent] }; };

    state.scope = 'https://www.googleapis.com/auth/drive.file';
    await writeState();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status().error, 'drive_account');
    assert.equal(state.fileRequests || 0, 0, 'a file-scoped token must not look up or create production folders');
    delete state.scope;
    state.accountEmail = 'other@example.test';
    await writeState();
    retryNow();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status().error, 'drive_account');
    assert.equal(state.fileRequests || 0, 0, 'a different Google account must not touch production folders');
    delete state.accountEmail;
    retryNow();
    await writeState();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    const target = folders().find(file => file.name === '取引先_採寸テスト101_クロス');
    assert.ok(target, 'a missing case folder is created on the initial save');
    assert.equal(images().length, 0);
    retryNow();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    const album = folders().find(file => file.name === '現調写真');
    const dedicated = folders().find(file => file.name === '現調アプリ写真' && file.parents[0] === album.id);
    assert.ok(dedicated, 'the dedicated folder is created inside the existing photo album');
    assert.equal(call('measurement_status', account.token, 'GET', undefined, { projectUid }).data.appFolderId, dedicated.id);
    const driveId = images()[0].id;
    assert.equal(images()[0].bytes, jpeg.toString('base64'));
    retryNow();
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status().fileId, driveId);
    assert.equal(status().done, true);
    assert.equal(images().length, 1, 'a lost upload response keeps the original Drive file ID');
    assert.equal(folders().filter(file => file.name === target.name).length, 1);

    picture.measurements[0].mm = 1999;
    picture.measurementRevision = 'mx_two';
    assert.equal(stage(projectUid, photoUid, 'mx_two', 1).status, 200);
    save();
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status().fileId, driveId);
    assert.equal(images().length, 1);
    assert.equal(images()[0].parents[0], dedicated.id);
    assert.equal(images()[0].bytes, two.toString('base64'));

    // Reproduce an image exported before the dedicated folder was introduced.
    state.files[driveId].parents = [album.id];
    await writeState();
    picture.measurementRevision = 'mx_legacy_update';
    assert.equal(stage(projectUid, photoUid, 'mx_legacy_update').status, 200);
    save();
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status().fileId, driveId);
    assert.equal(images().length, 1);
    assert.equal(images()[0].parents[0], album.id, 'an old image is updated where it was originally saved');
    assert.equal(images()[0].bytes, jpeg.toString('base64'));

    // A separate producer creates a similarly named folder during the next folder creation.
    const otherUid = 'prj_other';
    const otherCase = signedCase('99999999-1234-4123-8123-123456789abc', '施工：別の現場');
    const other = { project: { id: otherUid, caseLink: otherCase }, elements: [{ photos: [picture] }] };
    state.raceName = '取引先_別の現場_クロス';
    await writeState();
    assert.equal(stage(otherUid, photoUid, picture.measurementRevision).status, 200);
    save(other);
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status(otherUid).error, 'folder_ambiguous');
    assert.equal(images().length, 1, 'a name collision must never send the image');
    const named = folders().filter(file => file.name === '取引先_別の現場_クロス');
    assert.equal(named.length, 2);
    const confirmed = named.find(f => f.id.startsWith('concurrent_'));
    addFolder('photos_a', '現調写真', confirmed.id);
    addFolder('photos_b', '現調写真', confirmed.id);
    addFolder('outside_root', '別の案件領域', 'another_root');
    await writeState();
    other.project.driveFolderOverride = 'outside_root';
    save(other);
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status(otherUid).error, 'binding_changed');
    assert.equal(images().length, 1);

    other.project.driveFolderOverride = 'photos_b';
    state.raceName = '現調アプリ写真';
    await writeState();
    save(other);
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status(otherUid).error, 'folder_ambiguous');
    const duplicateApps = folders().filter(file => file.parents[0] === 'photos_b' && file.name === '現調アプリ写真');
    assert.equal(duplicateApps.length, 2);
    assert.equal(images().length, 1);
    other.project.driveFolderOverride = duplicateApps[1].id;
    save(other);
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status(otherUid).done, true);
    assert.equal(images().filter(file => file.parents[0] === duplicateApps[1].id).length, 1);

    const existingUid = 'prj_existing';
    const existingCase = signedCase('88888888-1234-4123-8123-123456789abc', '施工：既存案件');
    const client = folders().find(file => file.name === '取引先');
    addFolder('existing_case', '取引先_既存案件_クロス', client.id);
    addFolder('existing_album', '現調写真', 'existing_case');
    const beforeExisting = folders().length;
    await writeState();
    assert.equal(stage(existingUid, photoUid, 'mx_legacy_update').status, 200);
    save({ project: { id: existingUid, caseLink: existingCase }, elements: [{ photos: [picture] }] });
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    const count = folders().length;
    assert.equal(count, beforeExisting + 1, 'only the dedicated folder is created in the existing case');
    const existingApp = folders().find(file => file.parents[0] === 'existing_album');
    assert.equal(existingApp.name, '現調アプリ写真');
    assert.equal(images().filter(file => file.parents[0] === existingApp.id).length, 1);

    const foreignUid = 'prj_waiting_other_case';
    const foreign = { project: { id: foreignUid, caseLink: existingCase }, elements: [{ photos: [picture] }] };
    assert.equal(stage(foreignUid, photoUid, 'mx_legacy_update').status, 200);
    save(foreign); // A job already waiting before switching to the pilot.
    assert.ok(status(foreignUid));
    const configuration = join(serverDir, 'config.php');
    const normalConfig = await readFile(configuration, 'utf8');
    await writeFile(configuration, normalConfig.replace("'root_folder_id'=>'root'", "'root_folder_id'=>''")
      .replace("'case_signing_key'", `'measurement_pilot'=>[
        'notion_page_id'=>'${notionId.replaceAll('-', '')}','case_folder_id'=>'${target.id}','folder_id'=>'${album.id}'
      ], 'case_signing_key'`));

    const pilotStatus = call('measurement_status', account.token, 'GET', undefined, { projectUid }).data;
    assert.equal(pilotStatus.pilot, true);
    assert.equal(pilotStatus.enabled, true, 'the pilot does not require access to the shared project root');
    assert.equal(status(foreignUid), undefined);
    picture.measurementRevision = 'mx_pilot';
    project.driveFolderOverride = 'existing_album';
    assert.equal(stage(projectUid, photoUid, 'mx_pilot').status, 200);
    save();

    state.scope = 'https://www.googleapis.com/auth/drive.file';
    delete state.files[album.id];
    await writeState();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status().error, 'binding_changed');
    assert.equal(folders().length, count - 1, 'missing pilot folders stay missing');
    assert.equal(images().length, 3, 'other jobs and the pilot image were not written');
    state.files[album.id] = album;
    await writeState();

    retryNow();
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status().fileId, driveId);
    assert.equal(images().find(file => file.id === driveId).parents[0], album.id);
    assert.equal(images().length, 3);
    assert.equal(folders().length, count, 'the pilot never creates new folders');

    // New saves for a different case are not enqueued during the pilot either.
    const blockedUid = 'prj_pilot_outside_scope';
    assert.equal(stage(blockedUid, photoUid, 'mx_pilot').status, 200);
    save({ project: { id: blockedUid, caseLink: otherCase }, elements: [{ photos: [picture] }] });
    assert.deepEqual(await run(), { saved: 0, pending: 0 });
    assert.equal(images().length, 3);

    // Misconfigured pilot settings must never fall back to the normal export path.
    const pilotConfig = await readFile(configuration, 'utf8');
    await writeFile(configuration, pilotConfig.replace(`'folder_id'=>'${album.id}'`, "'folder_id'=>''"));
    assert.equal(call('measurement_status', account.token, 'GET', undefined, { projectUid }).data.enabled, false);

    const secondId = existingCase.notionPageId;
    const secondBinding = (folder) => `'additional_cases'=>[[
      'notion_page_id'=>'${secondId}','case_folder_id'=>'existing_case','folder_id'=>'${folder}','title'=>'既存案件'
    ]]`;
    await writeFile(configuration, pilotConfig.replace("'measurement_pilot'=>[",
      `'measurement_pilot'=>[${secondBinding(album.id)},`));
    assert.equal(call('measurement_status', account.token, 'GET', undefined, { projectUid }).data.enabled, false,
      'two cases cannot share a destination');
    await writeFile(configuration, pilotConfig.replace("'measurement_pilot'=>[",
      `'measurement_pilot'=>[${secondBinding('existing_album')},`));
    const dualStatus = call('measurement_status', account.token, 'GET', undefined, { projectUid }).data;
    assert.deepEqual(dualStatus.pilotNotionPageIds, [notionId.replaceAll('-', ''), secondId]);
    assert.deepEqual(dualStatus.pilotDriveSetupCaseIds, [secondId]);
    const secondAlbum = state.files.existing_album;
    delete state.files.existing_album;
    await writeState();
    assert.deepEqual(await run(), { saved: 0, pending: 1 });
    assert.equal(status(foreignUid).error, 'folder_access');
    assert.equal(status().done, true);
    state.files.existing_album = secondAlbum;
    await writeState();
    retryNow();
    assert.deepEqual(await run(), { saved: 1, pending: 0 });
    assert.equal(status(foreignUid).done, true);
    assert.equal(images().find(file => file.id === status(foreignUid).fileId).parents[0], 'existing_album');
    assert.equal(images().find(file => file.id === driveId).parents[0], album.id);
    assert.equal(status(blockedUid), undefined);
  } finally {
    php.kill();
    await new Promise(resolve => php.once('close', resolve));
    await rm(workdir, { recursive: true, force: true });
  }
});

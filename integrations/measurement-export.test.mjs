import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const projectUid = 'prj_fixture';
const photoUid = 'ph_fixture';
const notionId = '12345678-1234-4123-8123-123456789abc';
const key = 'test-worker-key-that-is-longer-than-32-characters';
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ii0AAAAASUVORK5CYII=', 'base64');

function iterator(items) {
  let index = 0;
  return { hasNext: () => index < items.length, next: () => items[index++] };
}

function folder(id, name, parent, index, filesById) {
  const folders = [], files = [];
  const record = {
    getId: () => id,
    getName: () => name,
    getParents: () => iterator(parent ? [parent] : []),
    isTrashed: () => false,
    files,
    getFoldersByName: wanted => iterator(folders.filter(item => item.name === wanted)),
    getFilesByName: wanted => iterator(files.filter(item => item.name === wanted)),
    createFile(blob) {
      const file = {
        name: blob.name,
        bytes: blob.bytes,
        getId: () => id + '_file_' + (files.indexOf(file) + 1),
        getUrl: () => 'https://drive.google.com/file/d/existing_drive_file_id/view',
        getParents: () => iterator([record]),
        isTrashed: () => false,
      };
      files.push(file);
      filesById.set(file.getId(), file);
      return file;
    },
    createFolder(name) {
      return this.addFolder(id + '_folder_' + (folders.length + 1), name);
    },
    addFolder(childId, childName) {
      const child = folder(childId, childName, record, index, filesById);
      child.name = childName;
      folders.push(child);
      return child;
    },
  };
  record.name = name;
  index.set(id, record);
  return record;
}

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

test('existing Notion case produces a single Drive image and shares the LINE folder resolver', async () => {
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
      'measurement_worker_key'=>'${key}'
    ];`);
  const php = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', serverDir], { stdio: ['ignore', 'ignore', 'pipe'] });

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
      return ['measurement_download'].includes(action) && status === 200 ? { status, bytes } : { status, data: JSON.parse(bytes) };
    }

    const { data: account } = call('register', '', 'POST', {
      setupKey: 'test-registration', username: 'fixture', password: 'fixture-only-password',
    });
    assert.ok(account.token);
    assert.equal(call('measurement_work', account.token, 'POST', {}).status, 403);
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
    function save(data = doc) {
      const result = call('project_save', account.token, 'POST', { projectUid: data.project.id, name: data.project.name, doc: data });
      assert.equal(result.status, 200);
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

    const foldersById = new Map(), filesById = new Map(), properties = new Map();
    const root = folder('root', '案件マスター', null, foldersById, filesById);
    const props = {
      getProperty: name => properties.get(name),
      getProperties: () => Object.fromEntries(properties),
      setProperty: (name, value) => properties.set(name, value),
    };
    const vmContext = vm.createContext({
      console,
      extractProjectName_: name => name.split('：').at(-1),
      sanitizeForFileName_: name => name,
      LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
      DriveApp: {
        getFolderById: id => foldersById.get(id),
        getFileById: id => filesById.get(id),
      },
    });
    vm.runInContext(await readFile(new URL('./measurement-worker.gs', import.meta.url), 'utf8'), vmContext);
    vmContext.genchiMeasurementRequest_ = (_, action, data, query) => {
      const result = call(action, key, data ? 'POST' : 'GET', data || undefined, query);
      assert.equal(result.status, 200);
      if (action !== 'measurement_download') return result.data;
      return { bytes: result.bytes, setName(name) { this.name = name; return this; } };
    };
    vmContext.genchiUpdateDriveFile_ = (id, blob) => { filesById.get(id).bytes = blob.bytes; };
    let loseCompletion = true;
    const realRequest = vmContext.genchiMeasurementRequest_;
    vmContext.genchiMeasurementRequest_ = (ctx, action, data, query) => {
      if (data?.stage === 'done' && loseCompletion) {
        loseCompletion = false;
        throw new Error('connection lost after creating the Drive file');
      }
      return realRequest(ctx, action, data, query);
    };
    const worker = { root, props };
    const claim = () => call('measurement_work', key, 'POST', {}).data.job;
    const run = job => vmContext.genchiExportMeasurement_(worker, job);
    const retryNow = () => execFileSync('php', ['-r', `(new PDO('sqlite:' . $argv[1]))->exec('UPDATE measurement_exports SET due_at=0');`, db]);

    const first = claim();
    assert.ok(first);
    assert.equal(claim(), null);
    const firstScope = { id: first.id, lease: first.lease, revision: first.revision };
    assert.equal(call('measurement_download', key, 'GET', undefined, firstScope).status, 409);
    run(first);
    assert.equal(status().error, 'transient');
    const client = root.getFoldersByName('取引先').next();
    const target = client.getFoldersByName('取引先_採寸テスト101_クロス').next();
    const targetPhotos = target.getFoldersByName('現調写真').next();
    assert.equal(targetPhotos.files.length, 1);
    assert.deepEqual(targetPhotos.files[0].bytes, jpeg);
    assert.equal(vmContext.resolveMgapCaseFolder_(root, {
      pageId: notionId, title: '案件名の変更後', client: '取引先', workType: 'クロス',
    }, props), target, 'the existing LINE resolver reuses the case folder even after a title change');

    retryNow();
    run(claim());
    assert.equal(status().done, true);
    const driveId = status().fileId;
    assert.equal(targetPhotos.files.length, 1);
    assert.equal(claim(), null);

    picture.measurements[0].mm = 1999;
    picture.measurementRevision = 'mx_two';
    assert.equal(stage(projectUid, photoUid, 'mx_two', 1).status, 200);
    save();
    run(claim());
    assert.equal(status().done, true);
    assert.equal(status().fileId, driveId);
    assert.equal(targetPhotos.files.length, 1);
    assert.deepEqual(targetPhotos.files[0].bytes, two);

    const otherUid = 'prj_other';
    const otherCase = signedCase('99999999-1234-4123-8123-123456789abc', '施工：別の現場');
    const other = { project: { id: otherUid, caseLink: otherCase }, elements: [{ photos: [picture] }] };
    const sameTitle = '取引先_別の現場_クロス';
    client.addFolder('dup_a', sameTitle);
    const approved = client.addFolder('dup_b', sameTitle);
    assert.equal(stage(otherUid, photoUid, 'mx_two').status, 200);
    save(other);
    run(claim());
    assert.equal(status(otherUid).error, 'folder_ambiguous');
    assert.equal(approved.getFoldersByName('現調写真').hasNext(), false);
    approved.addFolder('photos_a', '現調写真');
    const approvedPhotos = approved.addFolder('photos_b', '現調写真');
    other.project.driveFolderOverride = approvedPhotos.getId();
    save(other);
    run(claim());
    assert.equal(status(otherUid).done, true);
    assert.equal(approvedPhotos.files.length, 1);
  } finally {
    php.kill();
    await new Promise(resolve => php.once('close', resolve));
    await rm(workdir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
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
const blockId = '23456789-1234-4123-8123-123456789abc';
const key = 'test-worker-key-that-is-longer-than-32-characters';
const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ii0AAAAASUVORK5CYII=', 'base64');

function iterator(items) {
  let index = 0;
  return { hasNext: () => index < items.length, next: () => items[index++] };
}

function folder(id, name, parent) {
  const folders = [], files = [];
  const record = {
    getId: () => id,
    getParents: () => iterator(parent ? [parent] : []),
    isTrashed: () => false,
    files,
    getFoldersByName: wanted => iterator(folders.filter(item => item.name === wanted)),
    getFilesByName: wanted => iterator(files.filter(item => item.name === wanted)),
    createFile(blob) {
      const file = {
        name: blob.name,
        bytes: blob.bytes,
        getId: () => 'existing_drive_file_id',
        getUrl: () => 'https://drive.google.com/file/d/existing_drive_file_id/view',
        getParents: () => iterator([record]),
        isTrashed: () => false,
      };
      files.push(file);
      return file;
    },
    addFolder(childId, childName) {
      const child = folder(childId, childName, record);
      child.name = childName;
      folders.push(child);
      return child;
    },
  };
  record.name = name;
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

test('saving a native photo exports its original and updates one Notion record across retries', async () => {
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
      return action === 'measurement_original' && status === 200 ? { status, bytes } : { status, data: JSON.parse(bytes) };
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

    const project = { id: projectUid, name: '採寸テスト101', address: 'テスト住所' };
    const picture = { id: photoUid, original: { name: '窓.png' }, measurements: [{ name: '枠の幅', mm: 1777 }] };
    const doc = { project, elements: [{ label: '洋室の窓', photos: [picture] }] };
    function save() {
      const result = call('project_save', account.token, 'POST', { projectUid, name: project.name, doc });
      assert.equal(result.status, 200);
    }
    function status(picture = photoUid) {
      return call('measurement_status', account.token, 'GET', undefined, { projectUid }).data.photos[picture];
    }
    save();
    assert.equal(status(), undefined, 'pre-existing photos are not exported just by deployment');
    picture.measurementRevision = 'mx_one';
    save();

    const root = folder('root', '案件マスター');
    const client = root.addFolder('client', '取引先');
    const target = client.addFolder('existing_case_id', '取引先_採寸テスト101_クロス');
    const existingPhotoFolder = target.addFolder('existing_picture_id', '現調写真');
    const createOriginal = existingPhotoFolder.createFile;
    existingPhotoFolder.createFile = blob => {
      createOriginal(blob);
      throw new Error('Drive response lost after upload');
    };
    const blocks = [{ id: 'manual', type: 'paragraph', paragraph: { rich_text: [{ text: { content: '既存の本文' } }] } }];
    let dropNotionResponse = true;
    let projects = [{ id: notionId, name: '施工：採寸テスト101' }];
    const vmContext = vm.createContext({
      console,
      notionListProjects_: () => projects,
      notionGetProject_: id => ({ id, name: '施工：採寸テスト101', address: 'テスト住所', client: '取引先', workContent: 'クロス' }),
      stripTitlePrefix_: name => name.split('：').at(-1),
      getFolderByIdProp_: () => root,
      DriveApp: {
        getFolderById: id => [root, client, target, existingPhotoFolder].find(folder => folder.getId() === id),
        getFileById: id => existingPhotoFolder.files.find(file => file.getId() === id),
      },
      notionRequest_(path, method, payload) {
        if (method === 'get') {
          assert.equal(path, '/blocks/' + notionId + '/children?page_size=100');
          return { results: blocks, has_more: false };
        }
        if (path.endsWith('/children')) {
          assert.equal(path, '/blocks/' + notionId + '/children');
          const block = { ...payload.children[0], id: blockId };
          blocks.push(block);
          if (dropNotionResponse) {
            dropNotionResponse = false;
            throw new Error('response lost after commit');
          }
          return { results: [block] };
        }
        assert.equal(path, '/blocks/' + blockId);
        blocks[1].paragraph = payload.paragraph;
        return blocks[1];
      },
    });
    vm.runInContext(await readFile(new URL('./measurement-worker.gs', import.meta.url), 'utf8'), vmContext);
    vmContext.genchiMeasurementRequest_ = (_, action, data, query) => {
      const result = call(action, key, data ? 'POST' : 'GET', data || undefined, query);
      assert.equal(result.status, 200);
      if (action !== 'measurement_original') return result.data;
      return { bytes: result.bytes, setName(name) { this.name = name; return this; } };
    };
    const worker = { app: 'https://example.invalid/survey/', projects: null };
    const claim = () => call('measurement_work', key, 'POST', {}).data.job;
    const run = job => vmContext.genchiExportMeasurement_(worker, job);
    const retryNow = () => execFileSync('php', ['-r', `(new PDO('sqlite:' . $argv[1]))->exec('UPDATE measurement_exports SET due_at=0');`, db]);

    const first = claim();
    assert.ok(first);
    assert.equal(claim(), null, 'another worker cannot claim an active lease');
    const firstScope = { id: first.id, lease: first.lease, revision: first.revision };
    assert.equal(call('measurement_original', key, 'GET', undefined, firstScope).status, 409, 'original requires a verified binding');
    run(first);
    assert.equal(status().drive, false);
    assert.equal(status().error, 'drive');
    assert.equal(existingPhotoFolder.files.length, 1);
    assert.deepEqual(existingPhotoFolder.files[0].bytes, original);

    retryNow();
    run(claim());
    assert.equal(status().drive, true);
    assert.equal(status().error, 'notion');
    assert.equal(blocks.length, 2);
    assert.equal(existingPhotoFolder.files.length, 1);

    retryNow();
    run(claim());
    assert.equal(status().done, true);
    assert.equal(blocks.length, 2);
    assert.equal(existingPhotoFolder.files.length, 1);
    assert.equal(claim(), null);

    picture.measurements[0].mm = 1999;
    picture.measurementRevision = 'mx_two';
    project.name = '改名後のアプリ物件名';
    save();
    run(claim());
    assert.equal(status().done, true);
    assert.equal(blocks.length, 2);
    assert.equal(existingPhotoFolder.files.length, 1);
    assert.equal(blocks[0].paragraph.rich_text[0].text.content, '既存の本文');
    assert.match(blocks[1].paragraph.rich_text[0].text.content, /1999 mm/);
    assert.equal(blocks[1].paragraph.rich_text[1].text.link.url, existingPhotoFolder.files[0].getUrl());

    const next = { ...picture, id: 'ph_next', measurementRevision: 'mx_three' };
    assert.equal(upload(next.id, inputFile).status, 200);
    doc.elements[0].photos.push(next);
    save();
    const nextJob = claim();
    assert.equal(nextJob.boundNotionId, notionId.replaceAll('-', ''));
    assert.equal(nextJob.boundFolderId, existingPhotoFolder.getId());
    doc.elements[0].photos.pop();
    save();
    assert.equal(call('measurement_original', key, 'GET', undefined, nextJob).status, 409, 'removed photos are unavailable to a leased worker');

    projectUidForAmbiguousCase();
    function projectUidForAmbiguousCase() {
      const ambiguousUid = 'prj_ambiguous';
      const ambiguous = { project: { id: ambiguousUid, name: '採寸テスト101' }, elements: [{ photos: [picture] }] };
      assert.equal(call('photo_original', account.token, 'POST', [
        '--form', 'projectUid=' + ambiguousUid, '--form', 'photoUid=' + photoUid, '--form', 'file=@' + inputFile,
      ]).status, 200);
      assert.equal(call('project_save', account.token, 'POST', { projectUid: ambiguousUid, doc: ambiguous }).status, 200);
      projects = projects.concat({ id: 'baaaaaaa-1234-4123-8123-123456789abc', name: '別工事：採寸テスト101' });
      worker.projects = null;
      run(claim());
      const { photos } = call('measurement_status', account.token, 'GET', undefined, { projectUid: ambiguousUid }).data;
      assert.equal(photos[photoUid].error, 'case_ambiguous');
      assert.equal(photos[photoUid].drive, false);
      assert.equal(existingPhotoFolder.files.length, 1);
    }
  } finally {
    php.kill();
    await new Promise(resolve => php.once('close', resolve));
    await rm(workdir, { recursive: true, force: true });
  }
});

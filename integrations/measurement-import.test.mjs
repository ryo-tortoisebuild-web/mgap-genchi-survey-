import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const scripts = await Promise.all(
  ['constants', 'store', 'measure-sharing', 'sync'].map(name =>
    readFile(new URL('../js/' + name + '.js', import.meta.url), 'utf8')),
);

async function survey(project) {
  const data = new Map();
  const database = {
    transaction() {
      const transaction = {
        objectStore() {
          return {
            get(key) {
              const request = { result: structuredClone(data.get(key)) };
              queueMicrotask(() => request.onsuccess());
              return request;
            },
            put(value, key) {
              data.set(key, structuredClone(value));
              queueMicrotask(() => transaction.oncomplete());
            },
          };
        },
      };
      return transaction;
    },
  };
  const indexedDB = {
    open() {
      const request = {};
      queueMicrotask(() => request.onsuccess({ target: { result: database } }));
      return request;
    },
  };
  const context = vm.createContext({ indexedDB, crypto: { randomUUID }, clearTimeout });
  context.window = context;
  for (const script of scripts) vm.runInContext(script, context);
  const app = context.App;

  const uploads = [];
  let serverRevision = 0;
  app.ui = { toast() {} };
  app.photo = {
    async renderMeasuredJpeg(photo, projectId, options) {
      return { measurements: structuredClone(photo.measurements), title: options.title };
    },
  };
  app.api = {
    async uploadMeasurement(projectId, photoId, revision, rendered) {
      uploads.push({ projectId, photoId, revision, rendered });
      return { ok: true };
    },
    async saveProject() {
      return { ok: true, updatedAt: ++serverRevision };
    },
    async listProjects() {
      return { ok: true, projects: [{ projectUid: project.project.id, updatedAt: serverRevision }] };
    },
  };
  await app.store.applyRemoteDoc(structuredClone(project));
  return { app, uploads };
}

function sample() {
  const photo = (id, mm, revision) => ({
    id,
    w: 1280,
    h: 960,
    url: 'https://example.com/' + id + '.jpg',
    original: { uploaded: true, name: id + '.jpg' },
    measurements: [{ id: 'm_' + id, a: [.1, .2], b: [.5, .2], name: '寸法', mm }],
    measurementRevision: revision,
    uploadedMeasurement: revision,
  });
  return {
    app: 'genchi-survey',
    schemaVersion: 1,
    project: { id: 'prj_survey', name: '採寸試験', caseLink: { signature: 'sample' } },
    elements: [{ id: 'el_room', label: '洋室', photos: [
      photo('ph_window', 850, 'mx_window'),
      photo('ph_wall', 2430, 'mx_wall'),
    ] }],
    drawings: [],
  };
}

function readProject(app, project) {
  return app.store.importJSON({ text: async () => JSON.stringify(project) });
}

test('an imported dimension edit uploads a new image for the same photo ID once', async () => {
  const project = sample();
  const { app, uploads } = await survey(project);
  const [window, wall] = project.elements[0].photos;
  const updated = window.measurements[0];
  updated.name = '床〜窓枠下';
  updated.mm = 950;
  updated.b = [.5, .25];

  await readProject(app, project);
  const [after, untouched] = app.state.elements[0].photos;
  assert.notEqual(after.measurementRevision, window.measurementRevision);
  assert.equal(after.uploadedMeasurement, window.uploadedMeasurement);
  assert.equal(after.original.name, window.original.name);
  assert.equal(after.url, window.url);
  assert.equal(untouched.measurementRevision, wall.measurementRevision);
  assert.equal((await app.sync.now()).ok, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].projectId, project.project.id);
  assert.equal(uploads[0].photoId, window.id);
  assert.deepEqual(uploads[0].rendered.measurements, [updated]);

  await readProject(app, project);
  assert.equal((await app.sync.now()).ok, true);
  assert.equal(uploads.length, 1, 'reading the same JSON retains the revision already uploaded');
});

test('a pre-existing image can be re-exported and an old JSON without revisions can be imported', async () => {
  const project = sample();
  const { app, uploads } = await survey(project);
  const [window, wall] = project.elements[0].photos;
  window.measurementRevision = 'mx_reexport';
  // An older export of a matching photo may have no revision bookkeeping.
  delete wall.measurementRevision;
  delete wall.uploadedMeasurement;
  await readProject(app, project);
  assert.equal((await app.sync.now()).ok, true);
  assert.deepEqual(uploads.map(upload => [upload.photoId, upload.revision]), [['ph_window', 'mx_reexport']]);
});

test('a no-op photo save keeps the revision and a normal edit advances it', async () => {
  const project = sample();
  const { app, uploads } = await survey(project);
  await readProject(app, project);
  const point = app.state.elements[0];
  const unchanged = point.photos[0];
  await app.store.saveMeasuredPhoto(project.project.id, point.id, unchanged, structuredClone(unchanged.measurements), false);
  assert.equal(point.photos[0].measurementRevision, 'mx_window');

  const edited = point.photos[0];
  const measurements = structuredClone(edited.measurements);
  measurements[0].name = '窓枠の幅';
  await app.store.saveMeasuredPhoto(project.project.id, point.id, edited, measurements, false);
  assert.notEqual(point.photos[0].measurementRevision, 'mx_window');
  assert.equal((await app.sync.now()).ok, true);
  assert.deepEqual(uploads.map(upload => upload.photoId), ['ph_window']);
});

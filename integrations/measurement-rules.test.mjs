import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const App = {};
const context = vm.createContext({ window: { App }, App, document: {} });
for (const name of ['measure-rules', 'measure-sharing', 'measure-quantities', 'measure-vision']) {
  vm.runInContext(fs.readFileSync(new URL('../js/' + name + '.js', import.meta.url), 'utf8'), context);
}

function part(id, group, values) {
  return { id, group, name: id, values, conflicts: new Set() };
}

test('the catalog covers renovation parts and tracks duplicate measurements without double counting', () => {
  assert.equal(App.measureRules.groups.length, 11);
  const a = { ruleId: 'opening.width', partId: 'window', partName: '窓1', mm: 1500 };
  const b = { ruleId: 'opening.height', partId: 'window', mm: 1000 };
  const point = { photos: [{ id: 'first', measurements: [a, b] }, { id: 'second', measurements: [a] }] };
  const [opening] = App.measureRules.parts(point);
  assert.equal(App.measureRules.parts(point).length, 1);
  assert.equal(opening.values['opening.width'], 1500);
  assert.equal(opening.conflicts.size, 0);
  assert.equal(App.measureRules.measured({ mm: 0, ruleId: 'threshold.upper' }), true);
  assert.equal(App.measureRules.measured({ mm: 0, ruleId: 'floor.width' }), false);
  point.photos[1].measurements = [{ ...a, mm: 1550 }];
  const conflicts = App.measureRules.parts(point)[0];
  const wall = part('壁', 'wall', { 'wall.width': 3000, 'wall.height': 2400 });
  const summary = App.measureQuantities.calculate([wall, conflicts], {});
  assert.equal(summary.openingDeduction, 0);
  assert.match(summary.unmeasured.join(''), /窓1/);
});

test('counts selected surfaces, applies deductions, and keeps material quantities separate', () => {
  const wall = part('壁', 'wall', { 'wall.width': 3600, 'wall.height': 2400 });
  const opening = part('窓', 'opening', { 'opening.width': 1500, 'opening.height': 1000,
    'opening.sill': 800, 'opening.outerHeight': 1100, 'opening.outerWidth': 1600, 'opening.leftGap': 500 });
  const floor = part('床', 'floor', { 'floor.width': 3600, 'floor.depth': 4200 });
  const board = part('巾木', 'baseboard', { 'baseboard.length': 3200 });
  const result = App.measureQuantities.calculate([wall, opening, floor, board], {});
  assert.equal(result.wallGross, 8.64);
  assert.equal(result.openingDeduction, 1.5);
  assert.equal(result.quantities.wall.toFixed(2), '7.14');
  assert.equal(result.quantities.floor, 15.12);
  assert.equal(result.quantities.baseboard, 3.2);
  assert.equal(App.measureQuantities.wallpaperLength(result.walls, 920, 0, 60), 9.84);
  assert.equal(App.measureQuantities.countStock([3200, 1700], 2000, 10), 3);
  const gaps = App.measureQuantities.windowGaps(opening, wall);
  assert.equal(gaps[0][1], 500);
  assert.equal(gaps[1][1], 1500);
});

test('two trades can select different dimensions from the same photo while Drive keeps all dimensions', () => {
  const photo = { measurements: [{ id: 'width' }, { id: 'depth' }] };
  assert.equal(App.measureSharing.dimensionsFor(photo, 'cross').length, 2);
  photo.dimensionSelections = { cross: ['width'], daiku: ['depth'], yuka: [] };
  assert.equal(App.measureSharing.dimensionsFor(photo, 'cross')[0].id, 'width');
  assert.equal(App.measureSharing.dimensionsFor(photo, 'daiku')[0].id, 'depth');
  assert.equal(App.measureSharing.dimensionsFor(photo, 'yuka').length, 0);
  assert.equal(App.measureSharing.dimensionsFor(photo).length, 2);
});

test('on-device photo analysis keeps unlabeled frame candidates and recognizes the same evidence in a floor photo', () => {
  const w = 480, h = 360;
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const dark = x >= 90 && x <= 405 && y >= 100 && y <= 270;
    const nested = x >= 110 && x <= 380 && y >= 120 && y <= 255;
    const p = nested ? 160 : dark ? 25 : 220;
    pixels.set([p, p, p, 255], 4 * (w * y + x));
  }
  context.document.createElement = () => ({ getContext: () => ({
    drawImage() {}, getImageData: () => ({ data: pixels })
  }) });
  const image = { naturalWidth: w, naturalHeight: h };
  const typical = App.measureVision.analyze(image);
  assert(typical.some((line) => line.ruleId === 'opening.outerWidth'));
  assert(typical.some((line) => line.ruleId === 'opening.width'));
  const floor = App.measureVision.analyze(image, '床');
  assert(floor.some((line) => line.ruleId === 'floor.width'));
  assert(floor.some((line) => line.ruleId === 'floor.depth'));
});

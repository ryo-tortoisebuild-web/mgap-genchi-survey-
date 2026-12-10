import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const context = {};
context.window = context;
vm.runInNewContext(await readFile(new URL('../js/measure-estimates.js', import.meta.url), 'utf8'), context);
const { suggest, totals } = context.App.measureEstimates;

function dimension(name, mm, a, b) {
  return Object.freeze({ id: name, name, mm, a: Object.freeze(a), b: Object.freeze(b) });
}

const horizontal = (name, mm) => dimension(name, mm, [.25, .45], [.75, .45]);
const vertical = (name, mm) => dimension(name, mm, [.45, .12], [.45, .88]);

function pointWithPhotos(...dimensions) {
  return Object.freeze({
    label: '玄関',
    photos: Object.freeze(dimensions.map(measurements => Object.freeze({ measurements: Object.freeze(measurements) }))),
  });
}

test('free-form wall and ceiling dimensions make a read-only trial on their own source photo', () => {
  const point = pointWithPhotos(
    [horizontal('入口側の壁幅', 1606), vertical('入口側の壁高', 2330)],
    [horizontal('主天井の幅', 1608), vertical('主天井の奥行', 1946)],
  );
  const before = JSON.stringify(point);
  const [wall, ceiling] = suggest(point);
  assert.equal(wall.amount, 3.74198);
  assert.equal(wall.photoNumber, 1);
  assert.equal(ceiling.amount, 3.129168);
  assert.equal(ceiling.photoNumber, 2);
  assert.deepEqual(Array.from(wall.dimensions, value => value.name), ['入口側の壁幅', '入口側の壁高']);
  const summary = totals([ceiling], [], new Map());
  assert.equal(summary.quantities.size, 1);
  assert.equal(summary.quantities.get('ceiling').amount, 3.129168);
  assert.equal(JSON.stringify(point), before);
});

test('classification already saved, different photos, and ambiguous or distant lines do not make a trial pair', () => {
  const classified = Object.freeze({ ...horizontal('通路の壁幅', 1200), ruleId: 'wall.width', partId: 'wall-1' });
  const point = pointWithPhotos(
    [horizontal('写真をまたぐ壁の幅', 1200), classified, vertical('通路の壁高', 2000)],
    [vertical('写真をまたぐ壁の高さ', 2000), horizontal('床の幅', 1200), vertical('土間の奥行き', 2000)],
    [horizontal('同じ名前の壁幅', 1500), horizontal('同じ名前の壁幅', 1800), vertical('同じ名前の壁の高さ', 2000)],
    [dimension('離れた壁幅', 1500, [.1, .8], [.27, .8]), dimension('離れた壁高', 2000, [.85, .1], [.85, .5])],
    [horizontal('平行な壁幅', 1500), horizontal('平行な壁高', 2000)],
    [horizontal('梁下面の奥行', 330), vertical('梁の縦面高', 400)],
  );
  assert.equal(suggest(point).length, 0);
});

test('floor, baseboard and beam are classified as separate trial surfaces', () => {
  const point = pointWithPhotos(
    [horizontal('床の幅', 2000), vertical('床の奥行', 1500), horizontal('北側巾木の長さ', 2500)],
    [horizontal('梁の長さ', 1609), vertical('梁の縦面高', 400)],
  );
  const candidates = suggest(point);
  const quantities = totals(candidates, [], new Map()).quantities;
  assert.equal(quantities.get('floor').amount, 3);
  assert.equal(quantities.get('baseboard').amount, 2.5);
  assert.equal(quantities.get('ceiling').amount, .6436);
});

test('a classified-size opening is deducted only from its explicitly assigned trial wall', () => {
  const point = pointWithPhotos(
    [horizontal('北壁の幅', 2000), vertical('北壁の高さ', 2300)],
    [horizontal('南壁の幅', 1700), vertical('南壁の高さ', 2300)],
    [horizontal('窓の内幅', 800), vertical('窓枠の内高さ', 1000),
      horizontal('窓枠の外幅', 900), vertical('窓の外高さ', 1100),
      horizontal('扉本体の幅', 800), vertical('扉本体の高さ', 1900)],
  );
  const [north, south, window] = suggest(point);
  assert.equal(window.amount, .8);
  const unchecked = totals([north, south], [window], new Map()).quantities.get('wall');
  assert.equal(unchecked.deduction, 0);
  const assigned = new Map([[window.id, south.id]]);
  assert.equal(totals([north], [window], assigned).quantities.get('wall').deduction, 0);
  const adjusted = totals([north, south], [window], assigned).quantities.get('wall');
  assert.equal(adjusted.deduction, .8);
  assert.equal(adjusted.amount.toFixed(2), '7.71');
  const excessive = totals([south], [{ ...window, amount: 8 }], assigned);
  assert.equal(excessive.quantities.has('wall'), false);
  assert.equal(excessive.invalid.length, 1);
});

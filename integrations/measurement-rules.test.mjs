import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const App = {};
const context = vm.createContext({ window: { App }, App, document: {} });
for (const name of ['draw', 'measure-rules', 'measure-sharing', 'measure-quantities', 'measure-vision', 'measure', 'annotate']) {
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

test('contractor captions keep the photo numbers when some dimensions are hidden', () => {
  const photo = { id: 'window', caption: '窓側の下枠', measurements: [
    { id: 'width', name: '下枠の長さ', mm: 1575 },
    { id: 'depth', name: '寸法', ruleId: 'opening.depth', partName: '窓 1（写真 1）', mm: 100 },
  ], dimensionSelections: { repair: ['depth'] } };
  const [entry] = App.measureSharing.entries(photo, 'repair');
  assert.equal(entry.number, 2);
  assert.equal(entry.text, '窓 1 · 枠の奥行き · 100 mm');
  assert.equal(App.measureSharing.location({ label: '洋室', photos: [photo] }, photo), '洋室 · 写真 1 · 窓側の下枠');
});

test('trade thumbnails share the two-line labels and slimmer measurement strokes with exports', () => {
  context.document.createElementNS = (_, tag) => ({
    tag, attrs: {}, children: [],
    setAttribute(name, value) { this.attrs[name] = value; },
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
  });
  context.document.createElement = () => ({ getContext: () => ({
    measureText(text) { return { width: text.length * 12 }; },
  }) });
  const photo = { w: 1000, h: 750, measurements: [
    { id: 'window', name: '腰窓枠の幅', mm: 1580, a: [.2, .35], b: [.8, .35], lineWidth: 'medium' },
    { id: 'wall', name: '窓側の壁高', mm: 2445, a: [.1, .1], b: [.1, .9] },
  ], dimensionSelections: { cross: ['window'] } };
  const button = { x: 920, y: 95, w: 140, h: 76 };
  const thumb = App.annot.buildOverlay(photo, 'cross', 260, [button]);
  const printed = App.annot.buildOverlay(photo, 'cross');
  for (const svg of [thumb, printed]) {
    const arrow = svg.children[0];
    assert.equal(arrow.children[0].attrs.points, '200,262.5 800,262.5');
    assert.equal(arrow.children[3].attrs['stroke-width'], 2.5);
    assert.equal(svg.children.at(-1).children.length, 1);
    assert.deepEqual(svg.children.at(-1).children[0].children.slice(1).map(n => n.textContent),
      ['腰窓枠の幅', '1,580 mm']);
  }
});

test('shared photos show measured labels next to their arrows without overlapping in a crowded image', () => {
  const node = (tag, attrs) => ({
    tag, attrs, children: [],
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
  });
  context.document.createElement = () => ({ getContext: () => ({
    measureText(text) {
      const size = Number(this.font.match(/ ([.\d]+)px/)[1]);
      return { width: [...text].reduce((sum, char) => sum + (char.charCodeAt(0) < 256 ? .56 : 1) * size, 0) };
    },
  }) });
  App.draw = { ...App.draw, svgEl: node, buildNode: arrow => node('arrow', arrow) };
  App.measure = { annotations: (photo, width, height, trade) => App.measureSharing.dimensionsFor(photo, trade)
    .map((record) => ({ id: record.id, x1: width * .08, x2: width * .60, y1: height * .12, y2: height * .12 })) };
  const width = 390, height = 290;
  const measurements = Array.from({ length: 12 }, (_, i) => ({
    id: 'm' + i, name: i === 0 ? '床〜窓枠下' : '窓まわりの長さ', mm: 950 + i, textWeight: 'normal',
  }));
  const photo = { measurements: measurements.concat({ id: 'candidate', name: '未入力' }),
    dimensionSelections: { repair: ['m0', 'm1'] } };
  const menu = { x: 350, y: 40, w: 66, h: 64 };
  const svg = node('svg');
  App.measureSharing.drawMeasurements(svg, photo, width, height, undefined, 260, [menu]);
  const labels = svg.children.at(-1).children;
  assert.equal(labels.length, 12);
  assert.equal(labels[0].children[1].textContent, '床〜窓枠下');
  assert.equal(labels[0].children[2].textContent, '950 mm');
  assert(labels[0].children[2].attrs['font-size'] * 260 / width <= 8);
  assert.equal(labels[0].children[1].attrs['font-weight'], '400');
  labels.forEach((label, i) => {
    const a = label.children[0].attrs;
    assert.match(label.children.map(n => n.textContent || '').join(' '), new RegExp(950 + i + ' mm'));
    assert(a.x >= 0 && a.y >= 0 && a.x + a.width <= width && a.y + a.height <= height);
    assert(a.x + a.width <= menu.x - menu.w / 2 || a.x >= menu.x + menu.w / 2 ||
      a.y + a.height <= menu.y - menu.h / 2 || a.y >= menu.y + menu.h / 2);
    for (const tip of [{ x: width * .08, y: height * .12 }, { x: width * .60, y: height * .12 }]) {
      assert(tip.x < a.x || tip.x > a.x + a.width || tip.y < a.y || tip.y > a.y + a.height);
    }
    for (const other of labels.slice(0, i)) {
      const b = other.children[0].attrs;
      assert(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
    }
  });

  const filtered = node('svg');
  App.measureSharing.drawMeasurements(filtered, photo, width, height, 'repair');
  assert.deepEqual(filtered.children.at(-1).children.map(n => n.attrs['data-measurement-id']), ['m0', 'm1']);
});

function analyzePicture(shade, label) {
  const w = 480, h = 360;
  const pixels = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const value = shade(x, y);
    pixels.set([value, value, value, 255], 4 * (w * y + x));
  }
  context.document.createElement = () => ({ getContext: () => ({
    drawImage() {}, getImageData: () => ({ data: pixels })
  }) });
  return App.measureVision.analyze({ naturalWidth: w, naturalHeight: h }, label);
}

test('window candidates use the frame and a location name cannot turn it into a floor', () => {
  const picture = (x, y) => {
    const frame = x >= 90 && x <= 405 && y >= 100 && y <= 270;
    const pane = x >= 110 && x <= 380 && y >= 120 && y <= 255;
    return pane ? 160 : frame ? 25 : 220;
  };
  for (const label of ['', '床']) {
    const lines = analyzePicture(picture, label);
    const initial = lines.filter(line => !line.referenceLine);
    const outerWidth = initial.find(line => line.ruleId === 'opening.outerWidth');
    assert(outerWidth);
    assert(Math.abs(outerWidth.a[0] - 90 / 480) < .02);
    assert(Math.abs(outerWidth.b[0] - 405 / 480) < .02);
    assert.equal(outerWidth.a[1], outerWidth.b[1]);
    assert(initial.some(line => line.ruleId === 'opening.width'));
    assert(!initial.some(line => /^(枠の[幅高]|.+方向の境界)/.test(line.name)));
    assert(!lines.some((line) => line.ruleId?.startsWith('floor.')));
    assert(!lines.some((line) => line.ruleId === 'opening.depth'));
  }
});

test('room candidates join visible corners and omit the depth when the floor is cropped', () => {
  const lines = analyzePicture((x, y) => {
    const left = 82 - Math.max(0, y - 262) * .9;
    const right = 400 + Math.max(0, y - 262) * .9;
    if (y < 39) return 195;
    if (x < left || x > right) return 102;
    if (y < 262) return 148;
    return 172 + Math.round(9 * Math.cos(x / 7) * Math.cos(y / 18));
  });
  const floorWidth = lines.find((line) => line.ruleId === 'floor.width');
  assert(floorWidth);
  assert(Math.abs(floorWidth.a[0] - 82 / 480) < .025);
  assert(Math.abs(floorWidth.b[0] - 400 / 480) < .025);
  assert(lines.some((line) => line.ruleId === 'wall.height'));
  assert(!lines.some((line) => line.ruleId === 'floor.depth' || line.ruleId?.startsWith('opening.')));
});

test('low-contrast wall finish alone yields no measurement line', () => {
  const lines = analyzePicture((x, y) => 146 + Math.round(4 * Math.cos((x + y * .7) / 3)));
  assert.equal(lines.length, 0);
});

test('side-by-side openings offer separate width candidates even when their feet are partly obscured', () => {
  const lines = analyzePicture((x, y) => {
    if (y < 65) return 175;
    if (y < 122) return 202;
    if (y >= 310) return 155;
    if (x >= 87 && x < 208 && y < 292) return 46;
    if (x >= 224 && x < 365 && y < 286) return 65;
    if (y >= 270 && x >= 175 && x < 295) return 115;
    return 202;
  }, '玄関');
  const widths = lines.filter(line => line.name === '枠の幅候補' && !line.referenceLine);
  assert(widths.some(line => line.a[0] < .23 && line.b[0] > .38 && line.b[0] < .49));
  assert(widths.some(line => Math.abs(line.a[0] - 224 / 480) < .025 && line.b[0] > .70));
  assert(!widths.some(line => line.a[0] < .23 && line.b[0] > .70));
  assert(widths.every(line => line.mm === undefined && line.ruleId === undefined));
  assert(lines.length > 4);
});

test('door redetection offers a height only when the lower end is visible', () => {
  const doorway = (bottom) => (x, y) => x >= 158 && x < 326 && y >= 54 && y < bottom ? 42 : 218;
  const complete = analyzePicture(doorway(306), '建具').filter(line => !line.referenceLine);
  const width = complete.find(line => line.ruleId === 'door.width');
  const height = complete.find(line => line.ruleId === 'door.height');
  assert(width && height);
  assert(Math.abs(height.b[1] - 306 / 360) < .02);
  const cropped = analyzePicture(doorway(360), '建具').filter(line => !line.referenceLine);
  assert(!cropped.some(line => line.ruleId === 'door.height' || line.name === '枠の高さ候補'));
});

test('strong diagonals are omitted and a gently sloped frame produces an exactly horizontal candidate', () => {
  const lines = analyzePicture((x, y) => {
    if (x > 92 && x < 373 && y > 78 + .07 * x && y < 260) return 65;
    if (y > 319 - .71 * x && y < 331 - .71 * x) return 12;
    return 215;
  }, '玄関');
  const sloped = lines.find(line => Math.abs(line.b[0] - line.a[0]) > .45 &&
    Math.abs(line.candidateEndpoints.b[1] - line.candidateEndpoints.a[1]) > .03);
  assert(sloped);
  const source = sloped.candidateEndpoints;
  assert.equal(sloped.a[0], source.a[0]);
  assert.equal(sloped.b[0], source.b[0]);
  assert.equal(sloped.a[1], (source.a[1] + source.b[1]) / 2);
  assert(lines.some(line => line.a[0] === line.b[0] && Math.abs(line.b[1] - line.a[1]) > .35));
  for (const line of lines) {
    assert(line.a[0] === line.b[0] || line.a[1] === line.b[1]);
    const { a, b } = line.candidateEndpoints;
    const dx = Math.abs(b[0] - a[0]) * 480;
    const dy = Math.abs(b[1] - a[1]) * 360;
    assert(Math.min(dx, dy) <= .10 * Math.max(dx, dy));
  }
});

test('window trim spreads narrow candidates across visible edges and keeps measured fields separate', () => {
  const lines = analyzePicture((x, y) => {
    const outer = x >= 90 && x <= 405 && y >= 100 && y <= 270;
    const inner = x >= 110 && x <= 380 && y >= 120 && y <= 255;
    return inner ? 160 : outer ? 25 : 220;
  }, '窓枠');
  const left = lines.find(line => line.name === '左縦枠の見付け幅候補');
  const sill = lines.find(line => line.name === '下枠の見付け高さ候補');
  assert(left);
  assert.equal(left.a[1], left.b[1]);
  assert(Math.abs(left.a[0] - 90 / 480) < .015);
  assert(Math.abs(left.b[0] - 110 / 480) < .015);
  assert(sill);
  assert.equal(sill.a[0], sill.b[0]);
  assert(Math.abs(sill.a[1] - 270 / 360) < .015);
  assert(Math.abs(sill.b[1] - 255 / 360) < .015);
  assert(!lines.some(line => line.ruleId === 'opening.sillDepth' || line.mm !== undefined));
  const records = ['sillFace', 'sillDepth', 'leftFace', 'rightFace'].map((key, i) => {
    assert(App.measureRules.get('opening.' + key));
    return { ruleId: 'opening.' + key, partId: 'box', mm: [20, 100, 35, 42][i] };
  });
  const [window] = App.measureRules.parts({ photos: [{ id: 'frame', measurements: records }] });
  assert.equal(window.values['opening.sillFace'], 20);
  assert.equal(window.values['opening.sillDepth'], 100);
  assert.equal(window.conflicts.size, 0);
});

test('four visible ceiling boundaries give horizontal and vertical face candidates', () => {
  const trapezoid = (x, y) => y >= 28 && y <= 186 &&
    x >= 58 + .29 * (y - 28) && x <= 424 - .29 * (y - 28);
  const wideFace = (x, y) => trapezoid(x, y) ? 196 : 115;
  const lines = analyzePicture(wideFace, '天井');
  const width = lines.find(line => line.ruleId === 'ceiling.width');
  const depth = lines.find(line => line.ruleId === 'ceiling.depth');
  assert(width);
  assert.equal(width.a[1], width.b[1]);
  assert(width.b[0] - width.a[0] > .52);
  assert(depth);
  assert.equal(depth.a[0], depth.b[0]);
  assert(Math.abs(depth.a[1] - 28 / 360) < .015);
  assert(Math.abs(depth.b[1] - 186 / 360) < .015);
  const automatic = analyzePicture(wideFace, '洋室');
  assert(automatic.some(line => line.name === '天井面の奥行き候補'));
  assert(!automatic.some(line => line.ruleId?.startsWith('ceiling.')));
  const cropped = analyzePicture((x, y) => y <= 186 && x >= 58 + .29 * (y - 28) &&
    x <= 424 - .29 * (y - 28) ? 196 : 115, '天井');
  assert(!cropped.some(line => line.ruleId?.startsWith('ceiling.')));
});

test('a facing ceiling can be proposed with cropped near corners and visible end boundaries', () => {
  const picture = (x, y) => {
    const ceilingFarEdge = 289;
    const ceilingNearEdge = 18 + x * .08;
    const left = 118 - (ceilingFarEdge - y) * 1.08;
    const right = 326 + (ceilingFarEdge - y) * 1.39;
    if (y <= ceilingNearEdge) return 86;
    if (y <= ceilingFarEdge && x >= left && x <= right) return 141;
    return 218;
  };
  const lines = analyzePicture(picture, '洋室2');
  assert(lines.some(line => line.name === '天井面の奥行き候補' && line.a[0] === line.b[0]));
  assert(lines.some(line => line.name === '天井面の幅候補' && line.a[1] === line.b[1]));
  assert(!lines.some(line => line.ruleId?.startsWith('ceiling.')));
});

test('isolated color boundaries remain optional reference lines', () => {
  const lines = analyzePicture((x, y) => {
    if (y < 78) return 215;
    if (y < 150) return 120;
    if (y < 231) return 195;
    return 155;
  }, '洋室');
  assert(lines.length >= 3);
  assert(lines.every(line => line.referenceLine && !line.ruleId));
});

test('photo labels distinguish measured spans and respect previously saved names', () => {
  assert.equal(App.measureRules.photoLabel({ ruleId: 'wall.height' }), '天井高');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'ceiling.width' }), '天井幅');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'ceiling.depth' }), '天井奥行');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.outerHeight' }), '窓外高');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.width' }), '窓内幅');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.width', name: '開口の内幅' }), '窓内幅');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.width', name: '東側窓の内幅' }), '東側窓の内幅');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.width', name: '開口の内幅', customName: true }), '開口の内幅');
  assert.equal(App.measureRules.photoLabel({ name: '窓下枠の奥行き', customName: true, mm: 100 }), '窓下枠の奥行き');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'opening.leftGap' }), '窓左〜壁');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'door.width' }), '建具内幅');
  assert.equal(App.measureRules.photoLabel({ ruleId: 'door.leafWidth' }), '扉幅');
  const legacy = { name: '窓下枠の奥行き', mm: 100 };
  assert.equal(App.measureRules.photoLabel(legacy), '下枠奥行');
  assert.equal(legacy.ruleId, undefined);
  assert.equal(App.measureRules.photoLabel({ name: '下枠の奥行き' }), '下枠の奥行き');
  assert.equal(App.measureRules.photoLabel({ name: '玄関収納の床から棚前面の高さ' }), '玄関収納の床から棚前面の高さ');
  assert.equal(App.measureRules.photoLabel({ name: '寸法' }), '');
  assert.equal(App.measureRules.photoLabel({ name: '枠の幅候補' }), '');
  assert.equal(App.measureRules.photoLabel({ name: '中央の横方向の境界' }), '');
  assert.equal(App.measureRules.photoLabel({ name: '右側の縦方向の境界', mm: 170 }), '右側の縦境界');
  assert.equal(App.measureRules.photoLabel({ name: '寸法', mm: 2439 }), '未分類');
});

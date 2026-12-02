import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { test } from 'node:test';

const source = fs.readFileSync(new URL('../js/measure-viewport.js', import.meta.url), 'utf8');

function setup(target, change = {}) {
  const App = {};
  const stage = { style: {} };
  const buttons = new Map(['out', 'in', 'reset', 'label'].map(name => ['[data-zoom-' + name + ']', {}]));
  const handlers = new Map();
  const rect = { width: 320, height: 390, left: 0, top: 0 };
  let layout;
  const document = { activeElement: { matches: () => false } };
  const viewport = {
    getBoundingClientRect: () => rect,
    addEventListener: (event, callback) => handlers.set(event, callback),
    setPointerCapture() {}
  };
  const controls = { querySelector: (selector) => buttons.get(selector) };
  const context = {
    App, window: { App }, document,
    ResizeObserver: class {
      constructor(callback) { layout = callback; }
      observe() {}
      disconnect() {}
    }
  };
  vm.runInNewContext(source, context);
  const view = App.measureViewport(viewport, stage, controls, 4 / 3, {
    zoom() {}, pan() {}, tap() {}, zoomTarget: () => target, ...change
  });
  return {
    view, stage, rect,
    button: (name) => buttons.get('[data-zoom-' + name + ']'),
    resize: (height) => { rect.height = height; layout(); },
    pointer: (type, id, x, y, handle = null) => handlers.get(type)({
      type, pointerId: id, button: 0, pointerType: 'touch', clientX: x, clientY: y,
      target: { closest: () => handle }, preventDefault() {}
    })
  };
}

function position(stage) {
  return stage.style.transform.match(/-?[\d.]+/g).map(Number);
}

test('shrinking the visible area keeps the selected line reachable at its existing magnification', () => {
  const target = [.5, .84];
  const ui = setup(target);
  ui.button('in').onclick();
  assert.equal(ui.stage.style.width, '480px');

  ui.resize(126);
  const displayedY = position(ui.stage)[1] + target[1] * parseFloat(ui.stage.style.height);
  assert(displayedY > 0 && displayedY < ui.rect.height);
  assert.equal(ui.stage.style.width, '480px');
  assert.equal(ui.button('label').textContent, '150%');

  ui.button('reset').onclick();
  assert.equal(ui.stage.style.height, '126px');
  assert.equal(ui.button('label').textContent, '100%');
});

test('pinching does not commit an endpoint drag or tap an arrow', () => {
  const grip = { key: 'a' };
  const events = [];
  const ui = setup(null, {
    startGrip: () => grip,
    moveGrip: (item) => events.push(['move', item]),
    cancelGrip: (item) => events.push(['cancel', item]),
    tap: () => events.push(['tap'])
  });
  ui.pointer('pointerdown', 1, 100, 160, { dataset: { grip: 'a' } });
  ui.pointer('pointermove', 1, 108, 160);
  ui.pointer('pointerdown', 2, 188, 160);
  ui.pointer('pointermove', 2, 268, 160);
  ui.pointer('pointerup', 2, 268, 160);
  ui.pointer('pointerup', 1, 108, 160);
  assert.deepEqual(events, [['move', grip], ['cancel', grip]]);
  assert.equal(ui.button('label').textContent, '200%');
});

/* 写真と寸法を同じ座標で拡大・移動する。保存する座標は画像内の比率のまま。 */
window.App = window.App || {};

App.measureViewport = function (viewport, stage, controls, aspect, change) {
  var scale = 1, x = 0, y = 0, width = 0, height = 0, viewWidth = 0, viewHeight = 0;
  var levels = [1, 1.5, 2, 3, 4, 6];
  var less = controls.querySelector('[data-zoom-out]');
  var more = controls.querySelector('[data-zoom-in]');
  var reset = controls.querySelector('[data-zoom-reset]');
  var label = controls.querySelector('[data-zoom-label]');
  var pointers = new Map(), drag = null, pinch = null, lastRevealed = null;

  function boundedOffset(offset, content, available) {
    return content <= available ? (available - content) / 2 : Math.min(0, Math.max(available - content, offset));
  }
  function frame() {
    x = boundedOffset(x, width * scale, viewWidth);
    y = boundedOffset(y, height * scale, viewHeight);
    stage.style.width = width * scale + 'px';
    stage.style.height = height * scale + 'px';
    stage.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  }
  function layout() {
    var rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height || (rect.width === viewWidth && rect.height === viewHeight)) return;
    var target = lastRevealed || change.zoomTarget();
    var tx = target && x + target[0] * width * scale, ty = target && y + target[1] * height * scale;
    var keepTarget = width && target && tx >= 0 && tx <= viewWidth && ty >= 0 && ty <= viewHeight;
    var centerX = width ? (viewWidth / 2 - x) / (width * scale) : .5;
    var centerY = height ? (viewHeight / 2 - y) / (height * scale) : .5;
    var fitWidth = Math.min(rect.width, rect.height * aspect);
    // キーボードで縦だけが狭くなったときは拡大中の大きさを維持する。
    width = scale > 1 && rect.width === viewWidth ? Math.max(fitWidth, width) : fitWidth;
    viewWidth = rect.width;
    viewHeight = rect.height;
    height = width / aspect;
    x = viewWidth / 2 - centerX * width * scale;
    y = viewHeight / 2 - centerY * height * scale;
    frame();
    if (keepTarget && scale > 1) reveal(target, false);
    change.zoom(scale);
  }
  function center() { return [viewWidth / 2, viewHeight / 2]; }
  function zoom(next, focus, anchor) {
    next = Math.max(1, Math.min(6, next));
    focus = focus || center();
    anchor = anchor || [(focus[0] - x) / scale, (focus[1] - y) / scale];
    x = focus[0] - anchor[0] * next;
    y = focus[1] - anchor[1] * next;
    var changed = scale !== next;
    scale = next;
    if (scale === 1) {
      width = Math.min(viewWidth, viewHeight * aspect);
      height = width / aspect;
    }
    frame();
    less.disabled = reset.disabled = scale === 1;
    more.disabled = scale === 6;
    label.textContent = Math.round(scale * 100) + '%';
    if (changed) change.zoom(scale);
    else change.pan();
  }
  function zoomIn() {
    var next = levels.find(function (level) { return level > scale + .001; }) || 6;
    var target = scale === 1 && change.zoomTarget();
    if (target) zoom(next, center(), [target[0] * width, target[1] * height]);
    else zoom(next);
  }
  more.onclick = zoomIn;
  less.onclick = function () { zoom(levels.slice().reverse().find(function (level) { return level < scale - .001; }) || 1); };
  reset.onclick = function () {
    lastRevealed = null;
    zoom(1);
  };

  function reveal(point, force) {
    lastRevealed = point;
    if (scale === 1) return;
    var tx = x + point[0] * width * scale, ty = y + point[1] * height * scale;
    if (!force && tx > 32 && ty > 32 && tx < viewWidth - 32 && ty < viewHeight - 32) return;
    x = viewWidth / 2 - point[0] * width * scale;
    y = viewHeight / 2 - point[1] * height * scale;
    frame();
    change.pan();
  }
  function coordinates(event) { return [event.clientX, event.clientY]; }
  function pair() {
    var points = pointers.values(), a = points.next().value, b = points.next().value;
    var rect = viewport.getBoundingClientRect();
    return { midpoint: [(a[0] + b[0]) / 2 - rect.left, (a[1] + b[1]) / 2 - rect.top],
      distance: Math.hypot(a[0] - b[0], a[1] - b[1]) };
  }

  viewport.addEventListener('pointerdown', function (event) {
    if (event.button !== 0 || pointers.size >= 2) return;
    event.preventDefault(); // 撮影面の操作中に入力欄がぼけて表示位置が変わるのを防ぐ。
    var start = coordinates(event);
    pointers.set(event.pointerId, start);
    viewport.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      lastRevealed = null;
      if (drag && drag.grip && drag.moved) change.cancelGrip(drag.grip);
      drag = null;
      var startPair = pair();
      pinch = { scale: scale, distance: Math.max(1, startPair.distance),
        anchor: [(startPair.midpoint[0] - x) / scale, (startPair.midpoint[1] - y) / scale] };
      return;
    }
    var handle = event.target.closest('[data-grip]');
    if (handle && event.pointerType === 'mouse' && !document.activeElement.matches('input, textarea')) {
      handle.focus({ preventScroll: true });
    }
    drag = { start: start, x: x, y: y, moved: false, target: event.target,
      grip: handle ? change.startGrip(handle.dataset.grip) : null };
  });
  viewport.addEventListener('pointermove', function (event) {
    if (!pointers.has(event.pointerId)) return;
    var current = coordinates(event);
    pointers.set(event.pointerId, current);
    if (pinch) {
      var currentPair = pair();
      zoom(pinch.scale * currentPair.distance / pinch.distance, currentPair.midpoint, pinch.anchor);
    } else if (drag) {
      var dx = current[0] - drag.start[0], dy = current[1] - drag.start[1];
      if (!drag.moved && Math.hypot(dx, dy) < (drag.grip ? 3 : 6)) return;
      drag.moved = true;
      if (drag.grip) {
        change.moveGrip(drag.grip, [dx / (width * scale), dy / (height * scale)]);
      } else if (scale > 1) {
        lastRevealed = null;
        x = drag.x + dx;
        y = drag.y + dy;
        frame();
        change.pan();
      }
    }
  });
  function finish(event) {
    if (!pointers.delete(event.pointerId)) return;
    var ended = drag;
    drag = pinch = null;
    if (!ended) return;
    if (event.type === 'pointerup' && !ended.moved && !ended.grip) change.tap(event, ended.target);
    if (event.type !== 'pointerup' && ended.grip && ended.moved) change.cancelGrip(ended.grip);
  }
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
    viewport.addEventListener(type, finish);
  });

  var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(layout) : null;
  if (observer) observer.observe(viewport);
  else window.addEventListener('resize', layout);
  less.disabled = reset.disabled = true;
  layout();
  return {
    reveal: reveal,
    targetChanged: function () { lastRevealed = null; },
    release: function () {
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', layout);
    }
  };
};

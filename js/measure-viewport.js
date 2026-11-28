/* 写真と寸法を同じ座標で拡大・移動する。保存する座標は画像内の比率のまま。 */
window.App = window.App || {};

App.measureViewport = function (viewport, stage, controls, change) {
  var scale = 1, x = 0, y = 0, width = 0, height = 0;
  var levels = [1, 1.5, 2, 3, 4, 6];
  var less = controls.querySelector('[data-zoom-out]');
  var more = controls.querySelector('[data-zoom-in]');
  var reset = controls.querySelector('[data-zoom-reset]');
  var label = controls.querySelector('[data-zoom-label]');
  var pointers = new Map(), drag = null, pinch = null;

  function frame() {
    x = Math.min(0, Math.max(width * (1 - scale), x));
    y = Math.min(0, Math.max(height * (1 - scale), y));
    stage.style.width = width * scale + 'px';
    stage.style.height = height * scale + 'px';
    stage.style.transform = 'translate(' + x + 'px,' + y + 'px)';
  }
  function layout() {
    var rect = viewport.getBoundingClientRect();
    if (!rect.width || !rect.height || (rect.width === width && rect.height === height)) return;
    if (width && height) {
      x *= rect.width / width;
      y *= rect.height / height;
    }
    width = rect.width;
    height = rect.height;
    frame();
    change.zoom(scale);
  }
  function zoom(next, focus, anchor) {
    next = Math.max(1, Math.min(6, next));
    focus = focus || [width / 2, height / 2];
    anchor = anchor || [(focus[0] - x) / scale, (focus[1] - y) / scale];
    x = focus[0] - anchor[0] * next;
    y = focus[1] - anchor[1] * next;
    var changed = scale !== next;
    scale = next;
    frame();
    less.disabled = reset.disabled = scale === 1;
    more.disabled = scale === 6;
    label.textContent = Math.round(scale * 100) + '%';
    if (changed) change.zoom(scale);
  }
  function zoomFocus() {
    var target = change.zoomTarget();
    if (!target) return;
    var tx = x + target[0] * width * scale, ty = y + target[1] * height * scale;
    if (tx >= 0 && tx <= width && ty >= 0 && ty <= height) return [tx, ty];
  }
  more.onclick = function () { zoom(levels.find(function (level) { return level > scale + .001; }) || 6, zoomFocus()); };
  less.onclick = function () { zoom(levels.slice().reverse().find(function (level) { return level < scale - .001; }) || 1, zoomFocus()); };
  reset.onclick = function () { zoom(1); };

  function coordinates(event) { return [event.clientX, event.clientY]; }
  function pair() {
    var points = pointers.values(), a = points.next().value, b = points.next().value;
    var rect = viewport.getBoundingClientRect();
    return { midpoint: [(a[0] + b[0]) / 2 - rect.left, (a[1] + b[1]) / 2 - rect.top],
      distance: Math.hypot(a[0] - b[0], a[1] - b[1]) };
  }

  viewport.addEventListener('pointerdown', function (event) {
    if (event.button !== 0 || pointers.size >= 2) return;
    var start = coordinates(event);
    pointers.set(event.pointerId, start);
    viewport.setPointerCapture(event.pointerId);
    if (pointers.size === 2) {
      if (drag && drag.grip && drag.moved) change.cancelGrip(drag.grip);
      drag = null;
      var startPair = pair();
      pinch = { scale: scale, distance: Math.max(1, startPair.distance),
        anchor: [(startPair.midpoint[0] - x) / scale, (startPair.midpoint[1] - y) / scale] };
      return;
    }
    var handle = event.target.closest('[data-grip]');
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
      if (!drag.moved && Math.hypot(dx, dy) < (drag.grip ? 1 : 5)) return;
      drag.moved = true;
      if (drag.grip) {
        change.moveGrip(drag.grip, [dx / (width * scale), dy / (height * scale)]);
      } else if (scale > 1) {
        x = drag.x + dx;
        y = drag.y + dy;
        frame();
      }
    }
  });
  function finish(event) {
    if (!pointers.delete(event.pointerId)) return;
    var ended = drag;
    drag = pinch = null;
    if (event.type === 'pointerup' && ended && !ended.moved && !ended.grip) change.tap(event, ended.target);
  }
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(function (type) {
    viewport.addEventListener(type, finish);
  });

  var observer = typeof ResizeObserver === 'function' ? new ResizeObserver(layout) : null;
  if (observer) observer.observe(viewport);
  else window.addEventListener('resize', layout);
  less.disabled = reset.disabled = true;
  layout();
  return function () {
    if (observer) observer.disconnect();
    else window.removeEventListener('resize', layout);
  };
};

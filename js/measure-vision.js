/* 端末内の画像解析。画面上の両端を提案し、実寸は入力値からのみ得る。 */
window.App = window.App || {};

(function () {
  var angles = Array.from({ length: 180 }, function (_, i) {
    var rad = i * Math.PI / 180;
    return [Math.cos(rad), Math.sin(rad)];
  });

  function grayPixels(image, width, height) {
    var canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    var context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(image, 0, 0, width, height);
    var rgba = context.getImageData(0, 0, width, height).data;
    var gray = new Float32Array(width * height);
    for (var i = 0; i < gray.length; i++) {
      gray[i] = rgba[i * 4] * .299 + rgba[i * 4 + 1] * .587 + rgba[i * 4 + 2] * .114;
    }
    var smooth = gray.slice();
    for (var y = 1; y < height - 1; y++) {
      for (var x = 1; x < width - 1; x++) {
        var p = y * width + x;
        smooth[p] = (gray[p] * 4 + (gray[p - 1] + gray[p + 1] + gray[p - width] + gray[p + width]) * 2
          + gray[p - width - 1] + gray[p - width + 1] + gray[p + width - 1] + gray[p + width + 1]) / 16;
      }
    }
    return smooth;
  }

  function strongEdges(gray, width, height, faint) {
    var strength = new Float32Array(gray.length);
    var normals = new Uint8Array(gray.length);
    var histogram = new Uint32Array(256);
    for (var y = 1; y < height - 1; y++) {
      for (var x = 1; x < width - 1; x++) {
        var p = y * width + x;
        var dx = (gray[p + 1] - gray[p - 1]) / 2;
        var dy = (gray[p + width] - gray[p - width]) / 2;
        var value = Math.hypot(dx, dy);
        strength[p] = value;
        normals[p] = (Math.round(Math.atan2(dy, dx) * 180 / Math.PI) + 180) % 180;
        histogram[Math.floor(value)]++;
      }
    }
    var accumulated = 0;
    var threshold = 0;
    var target = width * height * (faint ? .76 : .88);
    while (threshold < histogram.length - 1 && accumulated < target) {
      accumulated += histogram[threshold++];
    }
    var minimum = Math.max(faint ? 1.5 : 4, threshold - 1);
    var edges = [];
    for (var i = 0; i < strength.length; i++) {
      if (strength[i] >= minimum) {
        edges.push({ x: i % width, y: Math.floor(i / width), w: strength[i], normal: normals[i] });
      }
    }
    return edges;
  }

  function edgeSegments(edges, width, height) {
    var distance = Math.ceil(Math.hypot(width, height));
    var stride = distance * 2 + 1;
    var votes = new Float32Array(stride * angles.length);
    edges.forEach(function (edge) {
      for (var da = -11; da <= 11; da++) {
        var angle = (edge.normal + da + 180) % 180;
        var c = angles[angle][0], s = angles[angle][1];
        votes[angle * stride + Math.round(edge.x * c + edge.y * s) + distance] += edge.w;
      }
    });

    var segments = [];
    for (var attempt = 0; attempt < 72; attempt++) {
      var best = 0;
      for (var index = 1; index < votes.length; index++) if (votes[index] > votes[best]) best = index;
      if (!votes[best]) break;
      var theta = Math.floor(best / stride), rho = best % stride - distance;
      for (var d = -3; d <= 3; d++) {
        var row = (theta + d + 180) % 180;
        var center = distance + (row === theta + d ? rho : -rho);
        for (var j = Math.max(0, center - 5); j <= Math.min(stride - 1, center + 5); j++) {
          votes[row * stride + j] = 0;
        }
      }

      var cosine = angles[theta][0], sine = angles[theta][1];
      var projected = new Set();
      edges.forEach(function (edge) {
        var delta = Math.abs(edge.normal - theta);
        if (Math.min(delta, 180 - delta) < 18 && Math.abs(edge.x * cosine + edge.y * sine - rho) < 2.3) {
          projected.add(Math.round(-edge.x * sine + edge.y * cosine));
        }
      });
      var points = Array.from(projected).sort(function (a, b) { return a - b; });
      for (var start = 0, end = 1; end <= points.length; end++) {
        if (end < points.length && points[end] - points[end - 1] <= 16) continue;
        var length = points[end - 1] - points[start];
        if (end - start >= 18 && length >= Math.min(width, height) * .12 && end - start >= length * .55) {
          var ends = [points[start], points[end - 1]].map(function (t) {
            return [(rho * cosine - t * sine) / width, (rho * sine + t * cosine) / height];
          });
          segments.push({ a: ends[0], b: ends[1], length: length });
        }
        start = end;
      }
    }
    segments.sort(function (a, b) { return b.length - a.length; });
    var unique = [];
    segments.forEach(function (line) {
      var redundant = unique.some(function (known) {
        return sameSegment(line, known, .02);
      });
      if (!redundant) unique.push(line);
    });
    return unique;
  }

  function distanceBetween(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
  function sameSegment(a, b, tolerance) {
    return (distanceBetween(a.a, b.a) < tolerance && distanceBetween(a.b, b.b) < tolerance) ||
      (distanceBetween(a.a, b.b) < tolerance && distanceBetween(a.b, b.a) < tolerance);
  }
  function sameEdge(line, other) {
    if (sameSegment(line, other, .025)) return true;
    var d = delta(line);
    var length = Math.hypot(d[0], d[1]);
    if (!length) return false;
    var x = d[0] / length, y = d[1] / length;
    var points = [other.a, other.b].map(function (point) {
      var dx = point[0] - line.a[0], dy = point[1] - line.a[1];
      return [dx * x + dy * y, Math.abs(dy * x - dx * y)];
    });
    if (Math.max(points[0][1], points[1][1]) > .014) return false;
    var low = Math.min(points[0][0], points[1][0]);
    var high = Math.max(points[0][0], points[1][0]);
    return Math.min(high, length) - Math.max(low, 0) >= Math.min(high - low, length) * .68;
  }
  function middle(a, b) { return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; }
  function inside(point) {
    return point && point.every(function (n) { return n >= -.012 && n <= 1.012; });
  }
  function delta(edge) { return [edge.b[0] - edge.a[0], edge.b[1] - edge.a[1]]; }
  function intersection(first, second) {
    var u = delta(first), v = delta(second);
    var cross = u[0] * v[1] - u[1] * v[0];
    if (Math.abs(cross) < .0001) return null;
    var t = ((second.a[0] - first.a[0]) * v[1] - (second.a[1] - first.a[1]) * v[0]) / cross;
    return first.a.map(function (value, i) { return value + u[i] * t; });
  }

  function coverage(edge, a, b, axis) {
    var start = Math.min(edge.a[axis], edge.b[axis]), end = Math.max(edge.a[axis], edge.b[axis]);
    var targetStart = Math.min(a[axis], b[axis]), targetEnd = Math.max(a[axis], b[axis]);
    return Math.max(0, Math.min(end, targetEnd) - Math.max(start, targetStart)) /
      (Math.max(end, targetEnd) - Math.min(start, targetStart) || 1);
  }

  function pairs(segments, axis) {
    var result = [];
    for (var i = 0; i < segments.length; i++) {
      for (var j = i + 1; j < segments.length; j++) {
        var a = segments[i], b = segments[j];
        var gap = middle(b.a, b.b)[axis] - middle(a.a, a.b)[axis];
        if (Math.abs(gap) > .20) result.push(gap > 0 ? [a, b] : [b, a]);
      }
    }
    return result;
  }

  function findFrames(segments) {
    var vertical = segments.filter(function (line) {
      var d = delta(line);
      return Math.abs(d[1]) > .23 && Math.abs(d[0]) < Math.abs(d[1]) * .45;
    }).slice(0, 16);
    var horizontal = segments.filter(function (line) {
      var d = delta(line);
      return Math.abs(d[0]) > .26 && Math.abs(d[1]) < Math.abs(d[0]) * .70;
    }).slice(0, 16);
    var horizontalPairs = pairs(horizontal, 1);
    var frames = [];
    pairs(vertical, 0).forEach(function (sides) {
      horizontalPairs.forEach(function (ends) {
        var tl = intersection(sides[0], ends[0]), tr = intersection(sides[1], ends[0]);
        var br = intersection(sides[1], ends[1]), bl = intersection(sides[0], ends[1]);
        if (![tl, tr, br, bl].every(inside) || Math.max(tl[1], tr[1]) > Math.min(bl[1], br[1]) ||
            Math.max(tl[0], bl[0]) > Math.min(tr[0], br[0])) return;
        var evidence = [coverage(ends[0], tl, tr, 0), coverage(sides[1], tr, br, 1),
          coverage(ends[1], br, bl, 0), coverage(sides[0], bl, tl, 1)];
        if (Math.min.apply(null, evidence) < .65) return;
        var points = [tl, tr, br, bl];
        var area = Math.abs(points.reduce(function (sum, p, i) {
          var q = points[(i + 1) % 4];
          return sum + p[0] * q[1] - p[1] * q[0];
        }, 0)) / 2;
        frames.push({ points: points, area: area,
          score: evidence.reduce(function (sum, n) { return sum + n; }, 0) / 4 + Math.sqrt(area) * .32 });
      });
    });
    return frames.sort(function (a, b) { return b.score - a.score; });
  }

  function proposal(name, a, b) {
    function clamp(p) { return p.map(function (n) { return Math.max(0, Math.min(1, n)); }); }
    return { name: name, a: clamp(a), b: clamp(b) };
  }

  function frameProposals(frames, segments) {
    var outer = frames[0];
    var p = outer.points;
    var result = [
      proposal('枠の上幅候補', p[0], p[1]), proposal('枠の左高さ候補', p[0], p[3]),
      proposal('枠の右高さ候補', p[1], p[2]), proposal('枠の下幅候補', p[3], p[2])
    ];
    var inner = frames.find(function (frame) {
      return frame.area < outer.area * .91 && frame.area > outer.area * .48 &&
        frame.points[0][0] > p[0][0] && frame.points[3][0] >= p[3][0] - .008 &&
        frame.points[1][0] < p[1][0] && frame.points[2][0] <= p[2][0] + .008 &&
        frame.points[0][1] > p[0][1] && frame.points[1][1] > p[1][1] &&
        frame.points[2][1] < p[2][1] && frame.points[3][1] < p[3][1];
    });
    if (inner) {
      var q = inner.points;
      result.push(proposal('内側の幅候補', middle(q[0], q[3]), middle(q[1], q[2])));
      result.push(proposal('内側の高さ候補', middle(q[0], q[1]), middle(q[3], q[2])));
      var near = middle(p[3], p[2]), far = middle(q[3], q[2]);
      var openingDepth = distanceBetween(near, far);
      if (openingDepth > .014 && openingDepth < .12) result.push(proposal('枠の奥行き候補', near, far));
    }
    var above = gapFromFrame(p[0], p[1], segments, -1);
    var below = gapFromFrame(p[3], p[2], segments, 1);
    if (above) result.push(above);
    if (below) result.push(below);
    return result;
  }

  function widthGap(a, b, segments, direction) {
    function transpose(point) { return [point[1], point[0]]; }
    var swapped = segments.map(function (line) { return { a: transpose(line.a), b: transpose(line.b) }; });
    var gap = gapFromFrame(transpose(a), transpose(b), swapped, direction);
    return gap && proposal(direction < 0 ? '枠から左の線まで' : '枠から右の線まで', transpose(gap.a), transpose(gap.b));
  }

  /* 枠の外に、横方向に十分重なる線があるときだけ、見えている線どうしを結ぶ。 */
  function gapFromFrame(a, b, segments, direction) {
    var best = null;
    var bestScore = 0;
    var frameWidth = b[0] - a[0];
    segments.forEach(function (line) {
      var d = delta(line);
      if (Math.abs(d[0]) < .22 || Math.abs(d[1]) > Math.abs(d[0]) * .75) return;
      var left = Math.max(a[0], Math.min(line.a[0], line.b[0]));
      var right = Math.min(b[0], Math.max(line.a[0], line.b[0]));
      var overlap = right - left;
      if (overlap < frameWidth * .42) return;
      function gapAt(x) {
        var from = a[1] + (b[1] - a[1]) * (x - a[0]) / frameWidth;
        var to = line.a[1] + d[1] * (x - line.a[0]) / d[0];
        return [from, to];
      }
      if ([left, right].some(function (x) {
        var points = gapAt(x);
        return (points[1] - points[0]) * direction < .025;
      })) return;
      var x = (left + right) / 2;
      var points = gapAt(x);
      var score = overlap + Math.abs(d[0]) * .25;
      if (score <= bestScore) return;
      bestScore = score;
      best = proposal(direction < 0 ? '枠から上の線まで' : '枠から下の線まで',
        [x, points[0]], [x, points[1]]);
    });
    return best;
  }

  function contextualGroup(label) {
    var groups = [
      ['opening', /窓|サッシ/], ['door', /扉|建具|引戸|引き戸|ドア/],
      ['fixture', /収納|カウンター|機器置場/], ['equipment', /給排水|配管|コンセント|換気口/],
      ['beam', /垂れ壁|下がり天井|梁|柱型/], ['baseboard', /巾木|幅木|廻り縁/],
      ['threshold', /框|敷居|見切り|土間/], ['stair', /階段|踊り場/],
      ['ceiling', /天井/], ['floor', /床|廊下/], ['wall', /壁面|壁$/]
    ].filter(function (group) { return group[1].test(label); });
    return groups.length === 1 ? groups[0][0] : '';
  }

  function identified(line, group, number, field) {
    if (App.measureRules.get(group + '.' + field)) {
      line.ruleId = group + '.' + field;
      line.partNumber = number;
    }
    return line;
  }

  function framesApart(a, b) {
    function bounds(frame) {
      var xs = frame.points.map(function (point) { return point[0]; });
      var ys = frame.points.map(function (point) { return point[1]; });
      return [Math.min.apply(null, xs), Math.min.apply(null, ys), Math.max.apply(null, xs), Math.max.apply(null, ys)];
    }
    var one = bounds(a), two = bounds(b);
    var w = Math.max(0, Math.min(one[2], two[2]) - Math.max(one[0], two[0]));
    var h = Math.max(0, Math.min(one[3], two[3]) - Math.max(one[1], two[1]));
    return w * h < Math.min(a.area, b.area) * .3;
  }

  function addFrameRules(frames, segments, group, number) {
    var points = frames[0].points;
    if (group === 'floor' || group === 'ceiling') {
      var near = proposal(group === 'floor' ? '床の幅候補' : '天井面の幅候補', points[3], points[2]);
      var side = proposal(group === 'floor' ? '床の奥行き候補' : '天井面の奥行き候補', points[0], points[3]);
      return [identified(near, group, number, 'width'), identified(side, group, number, 'depth')];
    }
    var mapping = {
      opening: { 0: 'outerWidth', 1: 'outerHeight', '内側の幅候補': 'width', '内側の高さ候補': 'height',
        '枠の奥行き候補': 'depth', '枠から上の線まで': 'topGap', '枠から下の線まで': 'sill' },
      door: { '内側の幅候補': 'width', '内側の高さ候補': 'height', '枠の奥行き候補': 'depth' },
      fixture: { 0: 'width', 1: 'height' },
      equipment: { '内側の幅候補': 'width', '内側の高さ候補': 'openingHeight' }
    }[group];
    var output = frameProposals(frames, segments).map(function (line, i) {
      return identified(line, group, number, mapping[i] || mapping[line.name]);
    });
    if (group === 'opening') {
      var left = widthGap(points[0], points[3], segments, -1);
      var right = widthGap(points[1], points[2], segments, 1);
      if (left) output.push(identified(left, group, number, 'leftGap'));
      if (right) output.push(identified(right, group, number, 'rightGap'));
    }
    return output;
  }

  function propose(segments, label) {
    var frames = findFrames(segments);
    var hint = contextualGroup(label || '');
    var result = [];
    if (frames.length) {
      var used = [frames[0]];
      for (var frame of frames.slice(1)) {
        if (used.length === 3) break;
        if (used.every(function (other) { return framesApart(other, frame); })) used.push(frame);
      }
      used.forEach(function (frame, i) {
        var group = ['door', 'fixture', 'equipment', 'floor', 'ceiling'].indexOf(hint) !== -1 ? hint : 'opening';
        var nearby = frames.filter(function (other) { return other !== frame && !framesApart(frame, other); });
        var suggested = addFrameRules([frame].concat(nearby), segments, group, i + 1);
        result.push.apply(result, i ? suggested.filter(function (line) { return line.ruleId; }).slice(0, 4) : suggested);
      });
    }
    var edgesByDirection = [0, 0];
    var fields = {
      wall: ['width', 'height'], beam: ['length', 'rise'], baseboard: ['length', null],
      threshold: ['length', 'face'], stair: ['width', 'rise'], fixture: ['width', 'height']
    }[hint];
    for (var line of segments) {
      var d = delta(line);
      var orientation = Math.abs(d[0]) >= Math.abs(d[1]) ? 0 : 1;
      if (edgesByDirection[orientation] >= 4 || result.some(function (candidate) { return sameEdge(line, candidate); })) continue;
      var candidate = proposal(orientation === 0 ? '横方向の線' : '縦方向の線', line.a, line.b);
      if (fields && fields[orientation] && edgesByDirection[orientation] === 0) {
        identified(candidate, hint, 1, fields[orientation]);
      }
      result.push(candidate);
      edgesByDirection[orientation]++;
    }
    return result;
  }

  App.measureVision = {
    analyze: function (image, label) {
      var scale = Math.min(1, 720 / Math.max(image.naturalWidth, image.naturalHeight));
      var width = Math.round(image.naturalWidth * scale), height = Math.round(image.naturalHeight * scale);
      if (Math.min(width, height) < 48) return [];
      var gray = grayPixels(image, width, height);
      var lines = edgeSegments(strongEdges(gray, width, height, false), width, height);
      // 線が取れなかったときだけ、薄い境界をもう一度探す。
      if (!lines.length) lines = edgeSegments(strongEdges(gray, width, height, true), width, height);
      return propose(lines, label);
    }
  };
})();

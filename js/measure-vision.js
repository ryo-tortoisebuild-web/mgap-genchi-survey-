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
  function sameEdge(line, other, separation) {
    if (sameSegment(line, other, .025)) return true;
    var d = delta(line);
    var length = Math.hypot(d[0], d[1]);
    if (!length) return false;
    var x = d[0] / length, y = d[1] / length;
    var points = [other.a, other.b].map(function (point) {
      var dx = point[0] - line.a[0], dy = point[1] - line.a[1];
      return [dx * x + dy * y, Math.abs(dy * x - dx * y)];
    });
    if (Math.max(points[0][1], points[1][1]) > (separation || .014)) return false;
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

  function direction(line, axis) {
    var d = delta(line);
    return Math.abs(d[axis]) >= Math.abs(d[1 - axis]);
  }

  function measurementAxis(line, scene) {
    var dx = Math.abs(line.b[0] - line.a[0]) * scene.width;
    var dy = Math.abs(line.b[1] - line.a[1]) * scene.height;
    // 強く傾く境界は、水平・垂直に揃えると測る位置がずれるので除く。
    var dominant = Math.max(dx, dy);
    if (!dominant || Math.min(dx, dy) > dominant * .10) return -1;
    return dx >= dy ? 0 : 1;
  }

  function alignCandidate(line, scene) {
    var across = 1 - measurementAxis(line, scene);
    var position = (line.a[across] + line.b[across]) / 2;
    var a = line.a.slice(), b = line.b.slice();
    // 測る方向の両端を保ち、直交する軸だけ両端の中間位置に揃える。
    a[across] = b[across] = position;
    return Object.assign({}, line, { a: a, b: b, candidateEndpoints: { a: line.a, b: line.b } });
  }

  function ordered(line, axis) {
    return line.a[axis] <= line.b[axis] ? [line.a, line.b] : [line.b, line.a];
  }

  function interpolate(a, b, part) {
    return a.map(function (value, axis) { return value + (b[axis] - value) * part; });
  }

  function span(line, axis) { return Math.abs(line.b[axis] - line.a[axis]); }

  function normalPixels(a, b, scene) {
    var x = (b[0] - a[0]) * scene.width, y = (b[1] - a[1]) * scene.height;
    var length = Math.hypot(x, y) || 1;
    return [-y / length, x / length];
  }

  function pixel(scene, x, y) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= scene.width || y >= scene.height) return NaN;
    return scene.gray[y * scene.width + x];
  }

  /* A structural edge separates surfaces along its span. Hairline texture mostly
     disappears when samples are taken a few pixels to either side. */
  function boundary(a, b, scene, margin) {
    var normal = normalPixels(a, b, scene);
    var positive = 0, negative = 0, total = 0, valid = 0;
    for (var i = 1; i <= 23; i++) {
      var p = interpolate(a, b, i / 24);
      var x = p[0] * scene.width, y = p[1] * scene.height;
      var before = pixel(scene, x - normal[0] * margin, y - normal[1] * margin);
      var after = pixel(scene, x + normal[0] * margin, y + normal[1] * margin);
      var contrast = after - before;
      if (!Number.isFinite(contrast)) continue;
      valid++;
      if (contrast > 5) positive++;
      if (contrast < -5) negative++;
      total += Math.min(35, Math.abs(contrast));
    }
    return { coverage: (positive + negative) / Math.max(1, valid),
      continuity: Math.max(positive, negative) / Math.max(1, valid),
      contrast: total / Math.max(1, valid) };
  }

  function coverage(edge, a, b, axis) {
    var ends = ordered(edge, axis);
    var low = Math.min(a[axis], b[axis]), high = Math.max(a[axis], b[axis]);
    return Math.max(0, Math.min(ends[1][axis], high) - Math.max(ends[0][axis], low)) / (high - low || 1);
  }

  function pairs(segments, axis, gap) {
    var result = [];
    for (var i = 0; i < segments.length; i++) {
      for (var j = i + 1; j < segments.length; j++) {
        var a = segments[i], b = segments[j];
        var separation = middle(b.a, b.b)[axis] - middle(a.a, a.b)[axis];
        if (Math.abs(separation) > gap) result.push(separation > 0 ? [a, b] : [b, a]);
      }
    }
    return result;
  }

  function pointOn(line, value, axis) {
    return interpolate(line.a, line.b, (value - line.a[axis]) / (line.b[axis] - line.a[axis]));
  }

  function joinHorizontal(lines) {
    var result = lines.slice();
    lines.slice(0, 28).forEach(function (line, i) {
      var ends = ordered(line, 0);
      for (var other of lines.slice(i + 1, 34)) {
        var pair = ordered(other, 0);
        var left = ends[0][0] <= pair[0][0] ? ends : pair;
        var right = left === ends ? pair : ends;
        var gap = right[0][0] - left[1][0];
        if (gap < -.035 || gap > .32) continue;
        var matchAt = (right[0][0] + left[1][0]) / 2;
        if (Math.abs(pointOn(line, matchAt, 0)[1] - pointOn(other, matchAt, 0)[1]) > .021) continue;
        if (Math.abs((ends[1][1] - ends[0][1]) / span(line, 0) -
            (pair[1][1] - pair[0][1]) / span(other, 0)) > .15) continue;
        var joined = { a: left[0], b: right[1], pieces: [line, other] };
        if (span(joined, 0) > Math.max(span(line, 0), span(other, 0)) + .08) result.push(joined);
      }
    });
    return result;
  }

  function supportedAcross(line, a, b, scene, memo) {
    var support = coverage(line, a, b, 0);
    if (line.pieces) support = Math.min(1, line.pieces.reduce(function (sum, piece) {
      return sum + coverage(piece, a, b, 0);
    }, 0));
    if (support >= .77) return support;
    if (support < .32) return 0;
    var key = [a, b].flat().map(function (n) { return Math.round(n * 120); }).join(',');
    if (!memo.has(key)) memo.set(key, boundary(a, b, scene, 5).coverage);
    return memo.get(key) >= .69 ? (memo.get(key) + support) / 2 : 0;
  }

  function findFrames(vertical, horizontal, scene) {
    var ends = pairs(horizontal, 1, .16);
    var frames = [];
    var memo = new Map();
    pairs(vertical, 0, .105).forEach(function (sides) {
      ends.forEach(function (rails) {
        var tl = intersection(sides[0], rails[0]), tr = intersection(sides[1], rails[0]);
        var br = intersection(sides[1], rails[1]), bl = intersection(sides[0], rails[1]);
        if (![tl, tr, br, bl].every(inside) || Math.max(tl[1], tr[1]) >= Math.min(bl[1], br[1]) ||
            Math.max(tl[0], bl[0]) >= Math.min(tr[0], br[0])) return;
        var sideSupport = [coverage(sides[0], tl, bl, 1), coverage(sides[1], tr, br, 1)];
        if (Math.min.apply(null, sideSupport) < .64) return;
        var topSupport = supportedAcross(rails[0], tl, tr, scene, memo);
        var bottomSupport = supportedAcross(rails[1], bl, br, scene, memo);
        if (Math.min(topSupport, bottomSupport) < .51) return;
        var sizeX = (tr[0] - tl[0] + br[0] - bl[0]) / 2;
        var sizeY = (bl[1] - tl[1] + br[1] - tr[1]) / 2;
        if (sizeX < .12 || sizeY < .15) return;
        var heightEnds = [sides[0], sides[1]].map(function (side, i) {
          return ordered(side, 1)[1][1] - [bl, br][i][1];
        });
        var points = [tl, tr, br, bl];
        var area = sizeX * sizeY;
        var score = (topSupport + bottomSupport + sideSupport[0] + sideSupport[1]) / 4;
        // Rail endpoints that meet the jambs are stronger evidence than a
        // counter or skirting line running well past the frame.
        var railOffset = rails.reduce(function (sum, rail, i) {
          var extent = ordered(rail, 0);
          var corners = i ? [bl, br] : [tl, tr];
          return sum + Math.abs(corners[0][0] - extent[0][0]) + Math.abs(corners[1][0] - extent[1][0]);
        }, 0);
        frames.push({ points: points, width: sizeX, height: sizeY, area: area,
          heightEnds: heightEnds, score: score + Math.sqrt(area) * .17 - railOffset * .75 });
      });
    });
    frames.sort(function (a, b) { return b.score - a.score; });
    return frames.slice(0, 120).map(function (frame) {
      var p = frame.points;
      var sharpness = [boundary(p[0], p[3], scene, 5), boundary(p[1], p[2], scene, 5)];
      frame.score += Math.min(sharpness[0].continuity, sharpness[1].continuity) * .23;
      return frame;
    }).sort(function (a, b) { return b.score - a.score; });
  }

  function proposal(name, a, b) {
    function clamp(p) { return p.map(function (n) { return Math.max(0, Math.min(1, n)); }); }
    return { name: name, a: clamp(a), b: clamp(b) };
  }

  function identified(line, group, number, field) {
    var rule = App.measureRules.get(group + '.' + field);
    if (rule) {
      line.ruleId = rule.id;
      line.partNumber = number;
    }
    return line;
  }

  function suggestion(group, number, field, a, b) {
    var rule = App.measureRules.get(group + '.' + field);
    return identified(proposal(rule.label, a, b), group, number, field);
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

  function innerFrame(outer, frames) {
    var p = outer.points;
    return frames.find(function (frame) {
      if (frame.area < outer.area * .58 || frame.area > outer.area * .87) return false;
      var q = frame.points;
      var insets = [q[0][0] - p[0][0], p[1][0] - q[1][0], p[2][0] - q[2][0], q[3][0] - p[3][0],
        q[0][1] - p[0][1], q[1][1] - p[1][1], p[2][1] - q[2][1], p[3][1] - q[3][1]];
      return Math.min.apply(null, insets) > .004 && Math.max.apply(null, insets) < .075;
    });
  }

  function overlapsFrame(frame, other) {
    var a = frame.points, b = other.points;
    var width = Math.min(a[1][0], b[1][0]) - Math.max(a[0][0], b[0][0]);
    var height = Math.min(a[3][1], b[3][1]) - Math.max(a[0][1], b[0][1]);
    return Math.max(0, width) * Math.max(0, height) > Math.min(frame.area, other.area) * .38;
  }

  function floorSide(point, sign, scene) {
    var reach = Math.min(.082, sign < 0 ? point[0] - .005 : .995 - point[0]);
    if (reach < .055) return null;
    var best = null;
    for (var slope of [.65, .9, 1.15, 1.4, 1.7, 2.05]) {
      var distance = Math.min(reach, (.978 - point[1]) / slope);
      if (distance < .045) continue;
      var end = [point[0] + sign * distance, point[1] + distance * slope];
      var start = interpolate(point, end, .12);
      var evidence = boundary(start, end, scene, 5);
      var score = evidence.continuity + evidence.contrast / 35;
      if (evidence.continuity >= .65 && evidence.contrast >= 7 && (!best || best.score < score)) {
        best = { a: point, b: end, score: score };
      }
    }
    return best;
  }

  function floorCorner(line, index, scene) {
    var extent = ordered(line, 0);
    var sign = index ? 1 : -1;
    var target = extent[index][0];
    var best = null;
    for (var offset = -.045; offset <= .155; offset += .01) {
      var x = target + offset * sign;
      if (x < .025 || x > .975) continue;
      var point = pointOn(line, x, 0);
      var inner = pointOn(line, x - sign * .048, 0);
      var to = pointOn(line, x + sign * .034, 0);
      var inEdge = boundary(inner, point, scene, 4);
      var outEdge = boundary(point, to, scene, 4);
      if (inEdge.coverage < .45 || inEdge.contrast < outEdge.contrast + 1.8) continue;
      var side = floorSide(point, sign, scene);
      if (!side) continue;
      var score = side.score + (inEdge.contrast - outEdge.contrast) / 20 - Math.abs(offset) * .85;
      if (!best || best.score < score) best = { point: point, score: score };
    }
    return best;
  }

  function forwardEdges(floor, segments, scene) {
    return floor.corners.map(function (corner, i) {
      var sign = i ? 1 : -1;
      return segments.find(function (line) {
        var p = ordered(line, 1);
        return distanceBetween(p[0], corner.point) < .028 && p[1][1] - p[0][1] > .14 &&
          (p[1][0] - p[0][0]) * sign > .035 &&
          boundary(p[0], p[1], scene, 7).continuity > .61;
      });
    });
  }

  function floorDepth(floor, horizontal, segments, scene) {
    var back = floor.corners;
    if (!back.every(Boolean)) return null;
    var sides = forwardEdges(floor, segments, scene);
    if (!sides.every(Boolean)) return null;
    for (var front of horizontal) {
      var y = middle(front.a, front.b)[1];
      if (y > .955 || y < middle(back[0].point, back[1].point)[1] + .115) continue;
      var near = sides.map(function (side) { return intersection(side, front); });
      if (!near.every(function (point, i) {
        return inside(point) && distanceBetween(point, ordered(sides[i], 1)[1]) < .045 &&
          distanceBetween(point, ordered(front, 0)[i]) < .045;
      })) continue;
      return suggestion('floor', 1, 'depth', middle(back[0].point, back[1].point), middle(near[0], near[1]));
    }
    return null;
  }

  function roomBoundaries(segments, horizontal, scene, hint) {
    var floors = [];
    var ceilings = [];
    horizontal.forEach(function (line) {
      var center = middle(line.a, line.b);
      var extent = ordered(line, 0);
      if (center[1] < .18 && span(line, 0) >= .38 && extent[0][1] > .025) ceilings.push(line);
      if (center[1] < (hint === 'floor' ? .55 : .62) || center[1] > .966 || span(line, 0) < .47 ||
          span(line, 1) > span(line, 0) * .34 || !visiblyFloored(line, scene)) return;
      var cross = boundary(line.a, line.b, scene, 8);
      if (cross.coverage < .38 || cross.contrast < 4) return;
      var corners = extent.map(function (point) {
        for (var wall of segments) {
          if (wall === line || span(wall, 1) < .13 || direction(wall, 0)) continue;
          var hit = intersection(wall, line);
          if (!inside(hit) || distanceBetween(hit, point) > .065) continue;
          var ends = ordered(wall, 1);
          if (ends[0][1] > hit[1] - .12 || Math.abs(ends[1][1] - hit[1]) > .063) continue;
          return { point: hit, wall: wall };
        }
        return null;
      });
      if (span(line, 0) > .51 && middle(line.a, line.b)[1] < .91 && cross.contrast < 16) {
        corners = corners.map(function (corner, i) { return corner || floorCorner(line, i, scene); });
      }
      if (!corners.some(Boolean) || corners.some(function (corner) {
        return corner && (corner.point[0] < .028 || corner.point[0] > .972 || corner.point[1] > .961);
      })) return;
      floors.push({ line: line, corners: corners,
        score: cross.continuity * .32 + span(line, 0) + corners.filter(Boolean).length * .24 });
    });
    floors.sort(function (a, b) { return b.score - a.score; });
    return { floors: floors.slice(0, 3), ceilings: ceilings };
  }

  function roomSuggestions(room, horizontal, segments, scene) {
    var floor = room.floors[0];
    if (!floor) return [];
    var result = [];
    var left = floor.corners[0], right = floor.corners[1];
    if (left && right && right.point[0] - left.point[0] > .48) {
      result.push(suggestion('floor', 1, 'width', left.point, right.point));
      var depth = floorDepth(floor, horizontal, segments, scene);
      if (depth) result.push(depth);
    }
    var tops = floor.corners.map(function (corner) {
      if (!corner || !corner.wall) return null;
      var wallTop = ordered(corner.wall, 1)[0];
      for (var ceiling of room.ceilings) {
        var hit = intersection(corner.wall, ceiling);
        if (!inside(hit) || corner.point[1] - hit[1] < .35 ||
            distanceBetween(hit, wallTop) > .095 && (distanceBetween(hit, wallTop) > .21 ||
              boundary(hit, wallTop, scene, 8).continuity < .65) ||
            hit[0] < ordered(ceiling, 0)[0][0] - .05 || hit[0] > ordered(ceiling, 0)[1][0] + .05) continue;
        return { point: hit, ceiling: ceiling };
      }
      return null;
    });
    if (tops[0] && tops[1] && tops[0].ceiling === tops[1].ceiling) {
      var across = crossing(left.wall, right.wall, 1, .33);
      if (across) result.push(suggestion('wall', 1, 'width', across[0], across[1]));
    }
    var heightSide = tops.findIndex(Boolean);
    if (heightSide >= 0) {
      var corner = floor.corners[heightSide].point;
      var edge = tops[heightSide].point;
      var floorEnd = ordered(floor.line, 0)[1 - heightSide][0];
      var x = (heightSide ? Math.min(corner[0], edge[0]) : Math.max(corner[0], edge[0])) +
        Math.sign(floorEnd - corner[0]) * .045;
      var limits = crossing(tops[heightSide].ceiling, floor.line, 0, x, true);
      if (limits) result.push(suggestion('wall', 1, 'height', limits[0], limits[1]));
    }
    return result;
  }

  function crossing(first, second, axis, location, absolute) {
    var a = ordered(first, axis), b = ordered(second, axis);
    var from = Math.max(a[0][axis], b[0][axis]), to = Math.min(a[1][axis], b[1][axis]);
    if (from >= to) return null;
    var at = absolute ? location : from + (to - from) * location;
    if (at < from || at > to) return null;
    var ends = [pointOn(first, at, axis), pointOn(second, at, axis)];
    return ends.every(inside) ? ends : null;
  }

  function frameSide(points, a, b) {
    return { a: points[a], b: points[b] };
  }

  function ceilingFace(frames, hint, scene) {
    // 通常の写真では上方にある、手前ほど広がる天井面だけを対象にする。
    var frame = frames.find(function (item) {
      var p = item.points;
      var upper = p[1][0] - p[0][0], lower = p[2][0] - p[3][0];
      var turns = Math.abs(upper - lower) / Math.max(upper, lower);
      if (item.width < .53 || item.height < .24 || Math.min(upper, lower) < .34 ||
          Math.max(p[0][0], p[3][0]) > .34 || Math.min(p[1][0], p[2][0]) < .66 ||
          Math.max(p[0][1], p[1][1]) > .40 || turns < .12) return false;
      if (hint !== 'ceiling' && (upper <= lower || Math.max(p[2][1], p[3][1]) > .53)) return false;
      return [frameSide(p, 0, 3), frameSide(p, 1, 2), frameSide(p, 0, 1), frameSide(p, 3, 2)]
        .every(function (line) {
          var evidence = boundary(line.a, line.b, scene, 6);
          return evidence.continuity > .64 && evidence.contrast > 7;
        });
    });
    if (!frame) return [];
    var p = frame.points;
    var width = crossing(frameSide(p, 0, 3), frameSide(p, 1, 2), 1, .54);
    var depth = crossing(frameSide(p, 0, 1), frameSide(p, 3, 2), 0, .50);
    if (!width || !depth) return [];
    return ceilingDimensions(width, depth, hint);
  }

  function ceilingDimensions(width, depth, hint) {
    return hint === 'ceiling' ? [
      suggestion('ceiling', 1, 'width', width[0], width[1]),
      suggestion('ceiling', 1, 'depth', depth[0], depth[1])
    ] : [
      proposal('天井面の幅候補', width[0], width[1]),
      proposal('天井面の奥行き候補', depth[0], depth[1])
    ];
  }

  function ceilingWithCroppedCorners(rails, segments, hint, scene) {
    // 手前の両端が見切れていても、中央の手前・奥と左右の境界が写る場合がある。
    for (var back of rails) {
      var center = middle(back.a, back.b);
      if (span(back, 0) < .24 || center[1] < .55 || center[1] > .93 ||
          boundary(back.a, back.b, scene, 6).continuity < .62) continue;
      var sides = ordered(back, 0).map(function (corner, i) {
        var sign = i ? 1 : -1;
        return segments.find(function (line) {
          var ends = ordered(line, 1), swing = (ends[0][0] - ends[1][0]) * sign;
          return span(line, 1) > .16 && swing > .13 &&
            distanceBetween(ends[1], corner) < .045 &&
            boundary(line.a, line.b, scene, 6).continuity > .64;
        });
      });
      if (!sides.every(Boolean)) continue;
      var near = rails.find(function (line) {
        var at = pointOn(line, center[0], 0);
        var ends = ordered(line, 0);
        return at && at[1] > .022 && at[1] < .32 && span(line, 0) > .63 &&
          ends[0][0] < .18 && ends[1][0] > .82 &&
          boundary(line.a, line.b, scene, 6).continuity > .60;
      });
      if (!near) continue;
      var width = crossing(sides[0], sides[1], 1, .25);
      var depth = crossing(near, back, 0, .61);
      if (width && depth) return ceilingDimensions(width, depth, hint);
    }
    return [];
  }

  function fullWallCandidate(horizontal, segments, scene) {
    for (var top of horizontal) {
      var a = middle(top.a, top.b);
      if (a[1] > .24 || a[1] < .035 || span(top, 0) < .56 ||
          boundary(top.a, top.b, scene, 7).continuity < .58) continue;
      for (var base of horizontal) {
        var b = middle(base.a, base.b);
        if (b[1] < .68 || b[1] > .94 || b[1] - a[1] < .47 || span(base, 0) < .55 ||
            !visiblyFloored(base, scene) || boundary(base.a, base.b, scene, 7).continuity < .54) continue;
        var visibleSide = segments.some(function (side) {
          if (span(side, 1) < .5 || span(side, 0) > .22) return false;
          var upper = intersection(side, top), lower = intersection(side, base);
          if (!inside(upper) || !inside(lower) || lower[1] - upper[1] < .48 ||
              coverage(side, upper, lower, 1) < .70) return false;
          return ordered(top, 0).some(function (end) { return distanceBetween(end, upper) < .10; }) &&
            ordered(base, 0).some(function (end) { return distanceBetween(end, lower) < .14; });
        });
        if (!visibleSide) continue;
        var hits = crossing(top, base, 0, .36);
        if (hits) return [proposal('床から天井までの候補', hits[0], hits[1])];
      }
    }
    return [];
  }

  function wallGap(a, b, lines, axis, scene) {
    var midpoint = middle(a, b);
    for (var line of lines) {
      var at = pointOn(line, midpoint[axis], axis);
      var ends = ordered(line, axis);
      if (!inside(at) || midpoint[axis] < ends[0][axis] + .015 || midpoint[axis] > ends[1][axis] - .015) continue;
      var separation = Math.abs(at[1 - axis] - midpoint[1 - axis]);
      if (separation < .035 || separation > .55 || boundary(line.a, line.b, scene, 8).continuity < .56) continue;
      return [midpoint, at];
    }
    return null;
  }

  function surfaceDetail(a, b, scene, direction) {
    var total = 0, count = 0;
    for (var offset of [.022, .034, .048, .063, .077]) {
      for (var i = 3; i <= 21; i++) {
        var p = interpolate(a, b, i / 24);
        var x = p[0] * scene.width, y = (p[1] + offset * direction) * scene.height;
        var change = Math.abs(pixel(scene, x - 4, y) - pixel(scene, x + 4, y));
        if (!Number.isFinite(change)) continue;
        total += Math.min(18, change);
        count++;
      }
    }
    return total / (count || 1);
  }

  function visiblyFloored(line, scene) {
    var below = surfaceDetail(line.a, line.b, scene, 1);
    return below >= 3.1 && below >= surfaceDetail(line.a, line.b, scene, -1) * 1.13 + .25;
  }

  function darkWindowTrim(outer, inner, scene) {
    var a = outer.points, b = inner.points;
    var contrastingSides = 0;
    for (var i of [1, 2, 3]) {
      var j = (i + 1) % 4;
      var matches = 0;
      for (var t of [.16, .29, .43, .57, .71, .84]) {
        var edge = interpolate(a[i], a[j], t);
        var pane = interpolate(b[i], b[j], t);
        function shade(position) {
          var p = interpolate(edge, pane, position);
          return pixel(scene, p[0] * scene.width, p[1] * scene.height);
        }
        var trim = shade(.48);
        if (trim + 16 < shade(-.85) && trim + 18 < shade(1.8)) matches++;
      }
      if (matches >= 3) contrastingSides++;
    }
    return contrastingSides >= 2;
  }

  function windowHead(frame, inner, scene) {
    var p = frame.points, q = inner.points;
    var best = 0;
    var head = [p[0], p[1]];
    for (var fraction = .12; fraction <= .60; fraction += .08) {
      var a = [p[0][0], interpolate(p[0], q[0], fraction)[1]];
      var b = [p[1][0], interpolate(p[1], q[1], fraction)[1]];
      var darkInward = 0, score = 0;
      for (var i = 3; i <= 13; i++) {
        var point = interpolate(a, b, i / 16);
        var x = point[0] * scene.width, y = point[1] * scene.height;
        var outer = pixel(scene, x, y - 7);
        var trim = (pixel(scene, x, y + 4) + pixel(scene, x, y + 8)) / 2;
        if (outer - trim > 13) {
          darkInward++;
          score += Math.min(65, outer - trim);
        }
      }
      if (darkInward < 7 || score <= best) continue;
      best = score;
      head = [a, b];
    }
    return head;
  }

  function trimFaceCandidates(outer, inner, scene) {
    var p = outer.points, q = inner.points;
    return [
      ['左縦枠の見付け幅候補', 0, 3, 1],
      ['右縦枠の見付け幅候補', 1, 2, 1],
      ['下枠の見付け高さ候補', 3, 2, 0],
      ['上枠の見付け高さ候補', 0, 1, 0]
    ].map(function (face) {
      var edge = frameSide(p, face[1], face[2]), inset = frameSide(q, face[1], face[2]);
      var ends = crossing(edge, inset, face[3], .55);
      if (!ends) return null;
      var size = distanceBetween(ends[0], ends[1]);
      if (size < .013 || size > .067 || [edge, inset].some(function (line) {
        var evidence = boundary(line.a, line.b, scene, 5);
        return evidence.continuity < .66 || evidence.contrast < 9;
      })) return null;
      // 画像から取れるのは縁の位置まで。正面と奥行きは実際の貼る面を確認して選ぶ。
      return proposal(face[0], ends[0], ends[1]);
    }).filter(Boolean);
  }

  function narrowFrameFaces(frame, segments, existing, scene) {
    var p = frame.points;
    return [
      ['左縦枠の見付け幅候補', 0, 3, 1],
      ['右縦枠の見付け幅候補', 1, 2, 1],
      ['下枠の見付け高さ候補', 3, 2, 0]
    ].map(function (face) {
      if (existing.some(function (line) { return line.name === face[0]; })) return null;
      var edge = frameSide(p, face[1], face[2]), axis = face[3];
      var extent = ordered(edge, axis);
      if (boundary(edge.a, edge.b, scene, 5).continuity < .66) return null;
      var nearest = null, score = 0;
      for (var neighbor of segments) {
        if (span(neighbor, axis) < span(edge, axis) * .61) continue;
        var pairs = [.26, .54, .74].map(function (fraction) {
          return crossing(edge, neighbor, axis, extent[0][axis] + span(edge, axis) * fraction, true);
        });
        if (!pairs.every(Boolean)) continue;
        var gaps = pairs.map(function (pair) { return pair[1][1 - axis] - pair[0][1 - axis]; });
        if (Math.abs(gaps[1]) < .007 || Math.abs(gaps[1]) > .05 ||
            gaps.some(function (gap) { return Math.abs(gap - gaps[1]) > Math.abs(gaps[1]) * .45; })) continue;
        var support = boundary(pairs[0][1], pairs[2][1], scene, 4);
        var rank = support.continuity + Math.min(support.contrast, 36) / 60 - Math.abs(gaps[1]) * 8;
        if (support.continuity < .65 || support.contrast < 9 || rank <= score) continue;
        nearest = pairs[1];
        score = rank;
      }
      return nearest ? proposal(face[0], nearest[0], nearest[1]) : null;
    }).filter(Boolean);
  }

  function frameReturn(near, far, scene) {
    var first = delta({ a: near[3], b: far[3] });
    var second = delta({ a: near[2], b: far[2] });
    if (first[0] < .013 || second[0] > -.013 || first[1] > -.02 || second[1] > -.02) return null;
    var edges = [[near[3], far[3]], [near[2], far[2]]];
    if (!edges.every(function (pair) {
      var evidence = boundary(pair[0], pair[1], scene, 4);
      return evidence.continuity > .77 && evidence.contrast > 10;
    })) return null;
    return edges[0];
  }

  function frameSpans(points, group, number, widthRule, heightRule, row, column) {
    var across = crossing(frameSide(points, 0, 3), frameSide(points, 1, 2), 1, row);
    var down = crossing(frameSide(points, 0, 1), frameSide(points, 3, 2), 0, column);
    var result = [];
    if (across) result.push(suggestion(group, number, widthRule, across[0], across[1]));
    if (down) result.push(suggestion(group, number, heightRule, down[0], down[1]));
    return result;
  }

  function frameSuggestions(frame, frames, room, hint, number, scene, segments, allowUnclassified) {
    var p = frame.points;
    var top = middle(p[0], p[1])[1], base = middle(p[3], p[2])[1];
    var ratio = frame.width * scene.width / (frame.height * scene.height);
    var inner = innerFrame(frame, frames);
    var threshold = surfaceDetail(p[3], p[2], scene, 1) > 2.7 ||
      hint === 'door' && boundary(p[3], p[2], scene, 6).continuity > .65;
    var door = hint !== 'opening' && base > .72 && base < .965 &&
      top < (hint === 'door' ? .41 : .27) && frame.height > .47 && ratio > .36 && ratio < .75 &&
      Math.max(span(frameSide(p, 0, 1), 1), span(frameSide(p, 3, 2), 1)) < .052 &&
      frame.heightEnds.every(function (extension) { return extension > -.045 && extension < .085; }) && threshold;
    var stableJambs = span({ a: p[0], b: p[3] }, 0) < .095 && span({ a: p[1], b: p[2] }, 0) < .095;
    var trim = inner && stableJambs && darkWindowTrim(frame, inner, scene);
    var windowShape = base < (hint === 'opening' ? .93 : .79) && top > .07 && ratio > .60 &&
      frame.height < (hint === 'opening' ? .78 : .62);
    var window = windowShape && (trim || hint === 'opening');
    var result = [];
    if (door) {
      var q = inner ? inner.points : p;
      result.push.apply(result, frameSpans(q, 'door', number, 'width', 'height', .17, .22));
      var reveal = inner && frameReturn(p, q, scene);
      if (reveal) result.push(suggestion('door', number, 'depth', reveal[0], reveal[1]));
      return result;
    }
    if (window) {
      var head = trim ? windowHead(frame, inner, scene) : [p[0], p[1]];
      result.push.apply(result, frameSpans([head[0], head[1], p[2], p[3]], 'opening', number,
        'outerWidth', 'outerHeight', .12, .15));
      if (inner) {
        var pane = inner.points;
        result.push.apply(result, frameSpans(pane, 'opening', number, 'width', 'height', .59, .57));
        var depth = frameReturn(p, pane, scene);
        if (depth) result.push(suggestion('opening', number, 'depth', depth[0], depth[1]));
        if (trim) result.push.apply(result, trimFaceCandidates(frame, inner, scene));
      }
      result.push.apply(result, narrowFrameFaces(frame, segments, result, scene));
      var sill = wallGap(p[3], p[2], room.floors.map(function (floor) { return floor.line; }), 0, scene);
      var upper = wallGap(head[0], head[1], room.ceilings, 0, scene);
      if (sill && sill[1][1] > sill[0][1]) result.push(suggestion('opening', number, 'sill', sill[0], sill[1]));
      if (upper && upper[1][1] < upper[0][1]) result.push(suggestion('opening', number, 'topGap', upper[0], upper[1]));
      var wall = room.floors[0];
      if (wall && wall.corners.every(function (corner) { return corner && corner.wall; })) {
        var left = wallGap(head[0], p[3], [wall.corners[0].wall], 1, scene);
        var right = wallGap(head[1], p[2], [wall.corners[1].wall], 1, scene);
        if (left && left[1][0] < left[0][0]) result.push(suggestion('opening', number, 'leftGap', left[0], left[1]));
        if (right && right[1][0] > right[0][0]) result.push(suggestion('opening', number, 'rightGap', right[0], right[1]));
      }
      return result;
    }
    if (!hint && allowUnclassified && windowShape && stableJambs && frame.score > .99) {
      var faces = narrowFrameFaces(frame, segments, [], scene);
      if (faces.length >= 2) {
        var width = crossing(frameSide(p, 0, 3), frameSide(p, 1, 2), 1, .10);
        var height = crossing(frameSide(p, 0, 1), frameSide(p, 3, 2), 0, .12);
        if (width) faces.unshift(proposal('枠の幅候補', width[0], width[1]));
        if (height) faces.unshift(proposal('枠の高さ候補', height[0], height[1]));
        return faces;
      }
    }
    if (hint === 'fixture') {
      return [suggestion('fixture', number, 'width', p[0], p[1]),
        suggestion('fixture', number, 'height', p[0], p[3])];
    }
    return result;
  }

  function tapeEdges(edges, scene) {
    var tape = new Set();
    edges.slice(0, 18).forEach(function (line, i) {
      var axis = direction(line, 0) ? 0 : 1;
      var across = 1 - axis;
      var ends = ordered(line, axis);
      for (var next of edges.slice(i + 1, 22)) {
        var neighbor = ordered(next, axis);
        var low = Math.max(ends[0][axis], neighbor[0][axis]);
        var high = Math.min(ends[1][axis], neighbor[1][axis]);
        if (high - low < .28 || high - low < Math.min(span(line, axis), span(next, axis)) * .65) continue;
        var corners = [low, high].map(function (x) {
          return [pointOn(line, x, axis), pointOn(next, x, axis)];
        });
        var sizes = corners.map(function (pair) { return pair[1][across] - pair[0][across]; });
        if (Math.abs(sizes[0] - sizes[1]) > .021 || Math.abs(sizes[0]) < .013 || Math.abs(sizes[0]) > .058) continue;
        var inside = stripeVariation(corners, scene, [.25, .5, .75]);
        var outside = stripeVariation(corners, scene, [-.35, 1.35]);
        // Printed graduations cause frequent high-contrast changes across
        // several tracks inside a narrow stripe.
        if (inside <= .19 || inside <= outside * 1.7 + .04) continue;
        edges.forEach(function (part) {
          var extent = ordered(part, axis);
          var at = (Math.max(low, extent[0][axis]) + Math.min(high, extent[1][axis])) / 2;
          if (at <= low || at >= high || high - low < span(part, axis) * .55) return;
          var position = pointOn(part, at, axis)[across];
          var first = pointOn(line, at, axis)[across], second = pointOn(next, at, axis)[across];
          var swing = (extent[1][across] - extent[0][across]) / (span(part, axis) || 1);
          var slope = (ends[1][across] - ends[0][across]) / (span(line, axis) || 1);
          if (position >= Math.min(first, second) - .010 && position <= Math.max(first, second) + .010 &&
              span(part, axis) >= .20 && Math.abs(swing - slope) < .10) tape.add(part);
        });
        tape.add(line);
        tape.add(next);
      }
    });
    return tape;
  }

  function stripeVariation(corners, scene, tracks) {
    var changed = 0, observations = 0;
    tracks.forEach(function (track) {
      var a = interpolate(corners[0][0], corners[0][1], track);
      var b = interpolate(corners[1][0], corners[1][1], track);
      var length = Math.hypot((a[0] - b[0]) * scene.width, (a[1] - b[1]) * scene.height);
      var step = 4 / length;
      for (var t = .06; t < .94; t += step) {
        var p = interpolate(a, b, t), n = interpolate(a, b, t + step);
        var difference = pixel(scene, p[0] * scene.width, p[1] * scene.height) -
          pixel(scene, n[0] * scene.width, n[1] * scene.height);
        if (!Number.isFinite(difference)) continue;
        if (Math.abs(difference) > 17) changed++;
        observations++;
      }
    });
    return changed / (observations || 1);
  }

  function openingBase(left, right, scene) {
    if (Math.abs(left.bottom[1] - right.bottom[1]) > .060 ||
        Math.max(left.bottom[1], right.bottom[1]) > .973) return null;
    var best = null, bestScore = 0;
    // 縦枠の検出は端付近で途切れるため、近くの敷居線だけを確認する。
    for (var offset of [0, -.012, .012, -.024, .024, -.036]) {
      var a = [left.bottom[0], left.bottom[1] + offset];
      var b = [right.bottom[0], right.bottom[1] + offset];
      if (Math.max(a[1], b[1]) > .977) continue;
      var edge = boundary(a, b, scene, 7);
      var score = edge.continuity + Math.min(25, edge.contrast) / 100 - Math.abs(offset) * 2;
      if (edge.continuity < .52 || edge.contrast < 7 || score <= bestScore) continue;
      best = { a: a, b: b };
      bestScore = score;
    }
    return best;
  }

  function headStrength(left, right, scene) {
    var whole = boundary(left.head, right.head, scene, 6);
    if (whole.continuity < .61 || whole.contrast < 9) return 0;
    var start = interpolate(left.head, right.head, .10);
    var end = interpolate(left.head, right.head, .90);
    return Math.min(whole.continuity, boundary(left.head, start, scene, 6).continuity,
      boundary(end, right.head, scene, 6).continuity);
  }

  /* 枠らしい両側と上端が写っていれば、種類が不明でも幅を選べるようにする。 */
  function frameEdges(vertical, horizontal, scene) {
    var result = [];
    for (var rail of horizontal) {
      if (span(rail, 0) < .14 || boundary(rail.a, rail.b, scene, 5).coverage < .47) continue;
      var extent = ordered(rail, 0);
      var jambs = vertical.map(function (jamb) {
        var ends = ordered(jamb, 1);
        var hit = intersection(jamb, rail);
        if (!inside(hit) || Math.abs(hit[1] - ends[0][1]) > .075 ||
            ends[1][1] - hit[1] < .19 || hit[0] < extent[0][0] - .018 || hit[0] > extent[1][0] + .018) return null;
        var strength = boundary(hit, ends[1], scene, 5);
        return strength.coverage >= .49 ? {
          head: hit, end: ends[0], bottom: ends[1], score: strength.continuity
        } : null;
      }).filter(Boolean).sort(function (a, b) { return b.score - a.score; });
      var distinct = [];
      jambs.forEach(function (jamb) {
        if (distinct.every(function (other) { return Math.abs(other.head[0] - jamb.head[0]) > .032; })) distinct.push(jamb);
      });
      distinct.sort(function (a, b) { return a.head[0] - b.head[0]; });
      var ends = extent.map(function (corner) {
        return distinct.filter(function (jamb) {
          return distanceBetween(jamb.head, corner) < .075 && distanceBetween(jamb.head, jamb.end) < .044 && jamb.score > .52;
        }).sort(function (a, b) {
          return distanceBetween(a.head, corner) - distanceBetween(b.head, corner);
        })[0];
      });
      var leftEnd = ends[0], rightEnd = ends[1];
      var separated = false;
      if (leftEnd && rightEnd && rightEnd.head[0] - leftEnd.head[0] >= .12 &&
          headStrength(leftEnd, rightEnd, scene) > .61) {
        separated = distinct.slice(1, -1).some(function (jamb) {
          if (jamb.head[0] - leftEnd.head[0] < .092 || rightEnd.head[0] - jamb.head[0] < .092) return false;
          var x = jamb.head[0];
          var before = pointOn(rail, x - .016, 0), after = pointOn(rail, x + .016, 0);
          return boundary(before, after, scene, 6).continuity < .53;
        });
        // 見えている上枠の両端と左右の縦枠が交わる全幅を優先する。
        var wholeWidth = proposal('枠の幅候補', leftEnd.head, rightEnd.head);
        if (separated) wholeWidth.referenceLine = true;
        result.push(wholeWidth);
        var base = !separated && openingBase(leftEnd, rightEnd, scene);
        var height = base && crossing({ a: leftEnd.head, b: rightEnd.head }, base, 0, .19);
        if (height) result.push(proposal('枠の高さ候補', height[0], height[1]));
      }
      for (var i = 0; i < distinct.length - 1; i++) {
        var left = distinct[i];
        var rightIndex = distinct.findIndex(function (other) { return other.head[0] - left.head[0] >= .095; });
        var right = distinct[rightIndex];
        if (!right || right.head[0] - left.head[0] > .55 || coverage(rail, left.head, right.head, 0) < .75) continue;
        var width = proposal('枠の幅候補', left.head, right.head);
        if (!separated || headStrength(left, right, scene) < .76 ||
            distanceBetween(left.head, left.end) > .035 || distanceBetween(right.head, right.end) > .035) {
          width.referenceLine = true;
        }
        result.push(width);
        if (Math.abs(left.bottom[1] - right.bottom[1]) < .065 && left.bottom[1] < .973 &&
            right.bottom[1] < .973) {
          var side = left.score >= right.score ? left : right;
          var sideHeight = proposal('枠の高さ候補', side.head, side.bottom);
          sideHeight.referenceLine = true;
          result.push(sideHeight);
        }
      }
    }
    return result;
  }

  function edgeOptions(segments, scene) {
    var shortest = Math.min(scene.width, scene.height) * .15;
    return segments.map(function (line) {
      var axis = measurementAxis(line, scene);
      if (line.length < shortest || axis < 0) return null;
      var cross = boundary(line.a, line.b, scene, 6);
      return { line: line, axis: axis, cross: cross, score: Math.sqrt(line.length) * (.32 + cross.coverage + cross.continuity) };
    }).filter(function (item) {
      return item && item.cross.coverage > .42 && item.cross.continuity > .39 && item.cross.contrast > 7.2;
    }).sort(function (a, b) { return b.score - a.score; });
  }

  function comparableEdge(a, b) {
    if (a.name === '枠の幅候補' && b.name === a.name) return sameSegment(a, b, .041);
    var short = Math.min(distanceBetween(a.a, a.b), distanceBetween(b.a, b.b));
    var long = Math.max(distanceBetween(a.a, a.b), distanceBetween(b.a, b.b));
    return short > long * .48 && (sameEdge(a, b, .021) || sameEdge(b, a, .021));
  }

  function edgeName(line, axis) {
    var at = middle(line.a, line.b)[1 - axis];
    if (axis === 0) return (at < .31 ? '上部' : at > .68 ? '足元' : '中央') + 'の横方向の境界';
    return (at < .31 ? '左側' : at > .68 ? '右側' : '中央') + 'の縦方向の境界';
  }

  function propose(segments, label, scene) {
    var hint = contextualGroup(label || '');
    var tape = tapeEdges(segments, scene);
    segments = segments.filter(function (line) { return !tape.has(line); });
    var vertical = segments.filter(function (line) {
      return span(line, 1) > .17 && span(line, 0) < span(line, 1) * .48;
    }).slice(0, 25);
    var rails = segments.filter(function (line) {
      return span(line, 0) > .105 && span(line, 1) < span(line, 0) * .62;
    });
    var horizontal = joinHorizontal(rails);
    var room = roomBoundaries(segments, horizontal, scene, hint);
    var result = roomSuggestions(room, horizontal, segments, scene).filter(function (line) {
      return measurementAxis(line, scene) >= 0;
    });
    var frames = findFrames(vertical, horizontal.filter(function (line) {
      return !line.pieces || span(line, 0) < .83;
    }).slice(0, 34), scene);
    if (!hint || hint === 'wall') {
      if (!result.some(function (line) { return line.ruleId === 'wall.height'; })) {
        result.push.apply(result, fullWallCandidate(horizontal, segments, scene));
      }
    }
    if (!hint || hint === 'ceiling') {
      var ceiling = ceilingFace(frames, hint, scene);
      if (!ceiling.length) ceiling = ceilingWithCroppedCorners(horizontal, segments, hint, scene);
      result.push.apply(result, ceiling);
    }
    var picked = [];
    for (var i = 0; i < frames.length && picked.length < 3; i++) {
      var frame = frames[i];
      if (picked.some(function (other) { return overlapsFrame(frame, other); })) continue;
      var suggestions = frameSuggestions(frame, frames, room, hint, picked.length + 1, scene, segments, i < 20);
      suggestions = suggestions.filter(function (line) { return measurementAxis(line, scene) >= 0; });
      if (!suggestions.length) continue;
      picked.push(frame);
      result.push.apply(result, suggestions);
    }

    var confirmed = result.length;
    function add(candidate) {
      if (result.some(function (known) { return comparableEdge(candidate, known); })) return false;
      result.push(candidate);
      return true;
    }
    var framesShown = 0;
    var partialFrames = frameEdges(vertical, rails, scene);
    partialFrames.sort(function (a, b) { return Number(!!a.referenceLine) - Number(!!b.referenceLine); });
    for (var option of partialFrames) {
      if (result.length >= confirmed + 12) break;
      if (measurementAxis(option, scene) < 0) continue;
      if (framesShown >= 4 || picked.some(function (frame) { return inFrame(option, frame); })) {
        option.referenceLine = true;
      }
      if (add(option) && !option.referenceLine) framesShown++;
    }

    // 画面全体から候補を拾う。最初に各位置から1本ずつ採り、残りは根拠が強い順に補う。
    var coverageByArea = new Map();
    var counts = [0, 0];
    var fields = { beam: ['length', 'rise'], baseboard: ['length', null],
      threshold: ['length', 'face'], stair: ['width', null] }[hint];
    var edges = edgeOptions(segments, scene);
    for (var spread of [true, false]) {
      for (var item of edges) {
        if (result.length >= confirmed + 24) break;
        var line = item.line;
        var axis = item.axis;
        var name = edgeName(line, axis);
        var inArea = coverageByArea.get(name) || 0;
        if (inArea >= (spread ? 1 : 4)) continue;
        var candidate = proposal(name, line.a, line.b);
        if (fields && fields[axis] && !counts[axis] && item.cross.continuity > .51 && item.cross.contrast > 8) {
          identified(candidate, hint, 1, fields[axis]);
        } else {
          // 直線として見えるだけで部位や両端の根拠が薄いものは参考線にする。
          candidate.referenceLine = true;
        }
        if (add(candidate)) {
          coverageByArea.set(name, inArea + 1);
          counts[axis]++;
        }
      }
    }
    if (!result.some(function (line) { return !line.referenceLine; })) {
      var corners = result.find(function (line) {
        return /方向の境界$/.test(line.name) && joinsBoundaries(line, segments, scene);
      });
      if (corners) delete corners.referenceLine;
    }
    return result.map(function (line) { return alignCandidate(line, scene); });
  }

  function joinsBoundaries(line, segments, scene) {
    var axis = measurementAxis(line, scene);
    if (span(line, axis) < .20) return false;
    var ends = ordered(line, axis);
    var joined = ends.map(function (end) {
      return segments.some(function (side) {
        if (direction(side, axis) || span(side, 1 - axis) < .11) return false;
        var at = intersection(line, side);
        if (!inside(at) || distanceBetween(at, end) > .047) return false;
        var extent = ordered(side, 1 - axis);
        return at[1 - axis] >= extent[0][1 - axis] - .028 && at[1 - axis] <= extent[1][1 - axis] + .028;
      });
    });
    // 写真の端で切れた線を採寸箇所として扱わない。
    return joined.every(Boolean) && ends[0][axis] > .035 && ends[1][axis] < .965;
  }

  function inFrame(line, frame) {
    var x = frame.points.map(function (point) { return point[0]; });
    var y = frame.points.map(function (point) { return point[1]; });
    return [line.a, line.b].every(function (point) {
      return point[0] >= Math.min.apply(null, x) - .025 && point[0] <= Math.max.apply(null, x) + .025 &&
        point[1] >= Math.min.apply(null, y) - .025 && point[1] <= Math.max.apply(null, y) + .025;
    });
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
      return propose(lines, label, { gray: gray, width: width, height: height });
    }
  };
})();

/* 保存済みの未分類寸法を読み、画面を閉じるまでの試算候補を作る。 */
window.App = window.App || {};

(function () {
  var axes = {
    floor: [/^(.*?)(床(?:面)?|土間)(?:の)?(?:全幅|幅)$/, /^(.*?)(床(?:面)?|土間)(?:の)?(?:奥行き?|長さ)$/],
    wall: [/^(.*?)(壁(?:面)?)(?:の)?(?:全幅|幅|長さ)$/, /^(.*?)(壁(?:面)?)(?:の)?(?:高さ|高)$/],
    beam: [/^(.*?)(梁|下がり天井|柱型)(?:の)?(?:側面(?:の)?)?長さ$/, /^(.*?)(梁|下がり天井|柱型)(?:の)?(?:縦面|側面)(?:の)?(?:高さ|高)$/],
    ceiling: [/^(.*?)(天井(?:面)?)(?:の)?(?:全幅|幅)$/, /^(.*?)(天井(?:面)?)(?:の)?(?:奥行き?|長さ)$/],
    baseboard: [/^(.*?)(巾木|廻り縁)(?:の)?(?:取り付け区間の)?長さ$/],
    opening: [/^(.*?)(窓(?:枠)?|建具開口|開口)(?:の)?内幅$/, /^(.*?)(窓(?:枠)?|建具開口|開口)(?:の)?内(?:高さ|高)$/],
    outerOpening: [/^(.*?)(窓|窓枠)(?:の)?外幅$/, /^(.*?)(窓|窓枠)(?:の)?外(?:高さ|高)$/],
  };
  var number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });

  function classify(name) {
    var cleaned = name.normalize('NFKC').replace(/\s+/g, '');
    for (var [group, patterns] of Object.entries(axes)) {
      for (var [axis, pattern] of patterns.entries()) {
        var match = pattern.exec(cleaned);
        if (!match) continue;
        var prefix = match[1].replace(/の$/, '');
        // 「床」と「土間」など、異なる部位の寸法を組み合わせない。
        var kind = match[2].replace(/^(床|壁|天井)面$/, '$1').replace(/^窓枠$/, '窓');
        return { group: group, axis: axis, label: prefix + kind };
      }
    }
    return null;
  }

  function plausiblePair(first, second) {
    function segment(record) {
      var points = [record.a, record.b];
      if (!points.every(function (point) {
        return Array.isArray(point) && point.length === 2 && point.every(function (n) {
          return Number.isFinite(n) && n >= 0 && n <= 1;
        });
      })) return null;
      var dx = points[1][0] - points[0][0], dy = points[1][1] - points[0][1];
      var length = Math.hypot(dx, dy);
      return length >= .007 ? { points: points, dx: dx / length, dy: dy / length } : null;
    }
    var a = segment(first), b = segment(second);
    if (!a || !b || Math.abs(a.dx * b.dx + a.dy * b.dy) > .85) return false;
    return [0, 1].every(function (axis) {
      var aa = a.points.map(function (p) { return p[axis]; });
      var bb = b.points.map(function (p) { return p[axis]; });
      return Math.max(Math.min(...aa), Math.min(...bb)) - Math.min(Math.max(...aa), Math.max(...bb)) <= .12;
    });
  }

  function suggest(point) {
    var result = [];
    (point.photos || []).forEach(function (photo, index) {
      var groups = new Map();
      (photo.measurements || []).forEach(function (record) {
        if (record.ruleId || record.partId || !Number.isFinite(record.mm) || record.mm <= 0 ||
            record.mm > 999999 || typeof record.name !== 'string') return;
        var shape = classify(record.name);
        if (!shape) return;
        var key = shape.group + ':' + shape.label;
        if (!groups.has(key)) groups.set(key, { group: shape.group, label: shape.label, values: [] });
        var values = groups.get(key).values;
        // 同じ名前で寸法線が複数あるときは、どの線の組み合わせか確定できない。
        values[shape.axis] = values[shape.axis] === undefined ? record : null;
      });
      var openings = new Map();
      groups.forEach(function (item, key) {
        var [first, second] = item.values;
        if (!first || (item.group !== 'baseboard' && (!second || !plausiblePair(first, second)))) return;
        var group = item.group === 'outerOpening' ? 'opening' : item.group;
        var candidate = {
          id: index + ':' + key, group: group, name: item.label, photoNumber: index + 1,
          dimensions: item.values.map(function (record) { return { id: record.id, name: record.name, mm: record.mm }; }),
          amount: second ? first.mm * second.mm / 1000000 : first.mm / 1000,
        };
        if (group !== 'opening') result.push(candidate);
        else if (!openings.has(item.label) || item.group === 'opening') openings.set(item.label, candidate);
      });
      result.push(...openings.values());
    });
    return result;
  }

  function totals(areas, openings, assignedWalls) {
    var quantities = new Map();
    var invalid = [];
    areas.forEach(function (area) {
      var deductions = area.group === 'wall' ? openings.reduce(function (sum, opening) {
        return assignedWalls.get(opening.id) === area.id ? sum + opening.amount : sum;
      }, 0) : 0;
      if (deductions > area.amount) {
        invalid.push('写真 ' + area.photoNumber + 'の' + area.name);
        return;
      }
      var group = area.group === 'beam' ? 'ceiling' : area.group;
      var quantity = quantities.get(group) || { amount: 0, deduction: 0 };
      quantity.amount += area.amount - deductions;
      quantity.deduction += deductions;
      quantities.set(group, quantity);
    });
    return { quantities: quantities, invalid: invalid };
  }

  function photoPreview(photo, photoNumber, records) {
    var source = App.photoSrc(photo);
    if (!source) return null;
    var details = document.createElement('details');
    details.className = 'measure-trial-preview';
    var summary = document.createElement('summary');
    summary.textContent = '写真 ' + photoNumber + 'の寸法線を確認';
    details.append(summary);
    details.addEventListener('toggle', function load() {
      if (!details.open) return;
      details.removeEventListener('toggle', load);
      var frame = document.createElement('div');
      frame.className = 'measure-trial-image';
      var image = document.createElement('img');
      image.alt = '写真 ' + photoNumber + 'の採寸箇所';
      image.addEventListener('load', function () {
        var width = image.naturalWidth, height = image.naturalHeight;
        var svg = App.draw.svgEl('svg', { viewBox: '0 0 ' + width + ' ' + height, 'aria-hidden': 'true' });
        // 表示専用のオブジェクトを作り、元の写真や寸法には追加しない。
        App.measureSharing.drawMeasurements(svg, { measurements: records }, width, height);
        frame.append(svg);
      }, { once: true });
      image.addEventListener('error', function () {
        frame.textContent = '写真を表示できませんでした。写真番号と寸法で確認してください。';
      }, { once: true });
      frame.append(image);
      details.append(frame);
      image.src = source;
    });
    return details;
  }

  function panel(point, jobs) {
    var candidates = suggest(point);
    var checked = new Set(), assignedWalls = new Map();
    var section = document.createElement('section');
    section.className = 'measure-trial';
    section.hidden = true;
    section.innerHTML = '<fieldset class="measure-choice-list"><legend>保存済みの寸法から試算</legend>' +
      '<p>写真番号と寸法を確認し、同じ面は1件だけ選んでください。</p>' +
      '<div data-trial-candidates></div>' +
      '<p role="status" data-trial-total></p></fieldset>';
    var list = section.querySelector('[data-trial-candidates]');
    var result = section.querySelector('[data-trial-total]');
    var uid = App.uid('trial');
    var filters, areas = [], openings = [], selectors = [];

    function candidateLabel(item) {
      return '写真 ' + item.photoNumber + '・' + item.name;
    }

    function dimensions(item) {
      return item.dimensions.map(function (record) {
        return record.name + ' ' + App.measureSharing.valueLabel(record);
      }).join(' × ');
    }

    function renderResult() {
      var selected = areas.filter(function (item) { return checked.has(item.id); });
      var summary = totals(selected, openings, assignedWalls);
      var rows = Array.from(summary.quantities, function ([job, quantity]) {
        var unit = job === 'baseboard' ? ' m' : ' ㎡';
        var note = job === 'wall' ? (quantity.deduction
          ? '（開口控除 ' + number.format(quantity.deduction) + ' ㎡）' : '（開口控除前）') : '';
        return jobs[job] + ' ' + number.format(quantity.amount) + unit + note;
      });
      var text = rows.length ? '試算小計　' + rows.join(' ／ ') : '';
      if (summary.invalid.length) {
        text += (text ? ' ／ ' : '') + '要確認　開口の面積が壁を超えています（' + summary.invalid.join('、') + '）';
      }
      result.textContent = text;
    }

    function updateWallOptions() {
      var selected = areas.filter(function (item) { return item.group === 'wall' && checked.has(item.id); });
      selectors.forEach(function ([opening, select]) {
        select.replaceChildren(new Option('控除しない', ''));
        selected.forEach(function (wall) { select.append(new Option(candidateLabel(wall), wall.id)); });
        select.value = assignedWalls.get(opening.id) || '';
        select.disabled = !selected.length;
      });
    }

    function render(selectedJobs) {
      var key = Array.from(selectedJobs).sort().join(',');
      if (filters === key) return;
      filters = key;
      areas = candidates.filter(function (item) {
        return selectedJobs.has(item.group === 'beam' ? 'ceiling' : item.group);
      });
      openings = selectedJobs.has('wall') && areas.some(function (item) { return item.group === 'wall'; })
        ? candidates.filter(function (item) { return item.group === 'opening'; }) : [];
      section.hidden = areas.length === 0;
      list.replaceChildren();
      var groups = new Map();
      areas.concat(openings).forEach(function (item) {
        if (!groups.has(item.photoNumber)) groups.set(item.photoNumber, { items: [], element: null });
        groups.get(item.photoNumber).items.push(item);
      });
      groups.forEach(function (group, photoNumber) {
        var photo = point.photos[photoNumber - 1];
        var outer = document.createElement('div');
        outer.className = 'measure-trial-photo';
        var recordIds = new Set(group.items.flatMap(function (item) {
          return item.dimensions.map(function (record) { return record.id; });
        }));
        var preview = photoPreview(photo, photoNumber, photo.measurements.filter(function (record) {
          return recordIds.has(record.id) && Array.isArray(record.a) && Array.isArray(record.b);
        }));
        if (preview) outer.append(preview);
        list.append(outer);
        group.element = outer;
      });
      selectors = [];
      areas.forEach(function (item, index) {
        var row = document.createElement('div');
        row.className = 'measure-choice measure-trial-choice';
        var input = document.createElement('input');
        input.type = 'checkbox';
        input.id = uid + '-part-' + index;
        input.checked = checked.has(item.id);
        var label = document.createElement('label');
        label.htmlFor = input.id;
        label.textContent = candidateLabel(item) + '　' + dimensions(item);
        input.addEventListener('change', function () {
          if (input.checked) checked.add(item.id);
          else {
            checked.delete(item.id);
            assignedWalls.forEach(function (wallId, openingId) {
              if (wallId === item.id) assignedWalls.delete(openingId);
            });
          }
          updateWallOptions();
          renderResult();
        });
        row.append(input, label);
        groups.get(item.photoNumber).element.append(row);
      });
      openings.forEach(function (item, index) {
        var row = document.createElement('div');
        row.className = 'field measure-trial-opening';
        var label = document.createElement('label');
        var select = document.createElement('select');
        select.id = uid + '-opening-' + index;
        label.htmlFor = select.id;
        label.textContent = candidateLabel(item) + '　' + dimensions(item) + ' を差し引く壁';
        select.addEventListener('change', function () {
          if (select.value) assignedWalls.set(item.id, select.value);
          else assignedWalls.delete(item.id);
          renderResult();
        });
        row.append(label, select);
        groups.get(item.photoNumber).element.append(row);
        selectors.push([item, select]);
      });
      updateWallOptions();
      renderResult();
    }

    return { element: section, render: render };
  }

  App.measureEstimates = { suggest: suggest, totals: totals, panel: panel };
})();

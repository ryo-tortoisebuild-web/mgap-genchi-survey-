/* 現地採寸の実測値を使う。選んだ施工範囲と製品条件から表示用の数量を計算する。 */
window.App = window.App || {};

(function () {
  var types = {
    floor: ['floor.width', 'floor.depth'],
    wall: ['wall.width', 'wall.height'],
    ceiling: ['ceiling.width', 'ceiling.depth'],
    beam: ['beam.length', 'beam.rise'],
    baseboard: ['baseboard.length']
  };

  function read(part, key) {
    return part.conflicts.has(key) ? undefined : part.values[key];
  }

  function area(part, keys) {
    var w = read(part, keys[0]), h = read(part, keys[1]);
    return w > 0 && h > 0 ? w * h / 1000000 : undefined;
  }

  function calculate(parts, options) {
    var quantities = { floor: 0, wall: 0, ceiling: 0, baseboard: 0 };
    var counts = { floor: 0, wall: 0, ceiling: 0, baseboard: 0 };
    var unmeasured = [], walls = [], floors = [], ceilings = [], baseboard = [];
    var openingDeduction = 0;
    parts.forEach(function (part) {
      if (part.group === 'opening' || part.group === 'door') {
        var keys = options.openingBoundary === 'outer' && part.group === 'opening'
          ? ['opening.outerWidth', 'opening.outerHeight'] : [part.group + '.width', part.group + '.height'];
        var opening = area(part, keys);
        if (opening === undefined) unmeasured.push(part.name + 'の控除寸法');
        else openingDeduction += opening;
        return;
      }
      var keys = types[part.group];
      if (!keys) return;
      var result = keys.length === 2 ? area(part, keys) : read(part, keys[0]) / 1000;
      if (!Number.isFinite(result) || result <= 0) {
        unmeasured.push(part.name);
        return;
      }
      var target = part.group === 'beam' ? 'ceiling' : part.group;
      quantities[target] += result;
      counts[target]++;
      if (part.group === 'wall') walls.push([read(part, keys[0]), read(part, keys[1])]);
      if (part.group === 'floor') floors.push([read(part, keys[0]), read(part, keys[1])]);
      if (target === 'ceiling') ceilings.push([read(part, keys[0]), read(part, keys[1])]);
      if (part.group === 'baseboard') baseboard.push(read(part, keys[0]));
    });
    var wallGross = quantities.wall;
    if (openingDeduction > wallGross) unmeasured.push('開口控除が選択した壁面積を超えています');
    quantities.wall = openingDeduction > wallGross ? undefined : wallGross - openingDeduction;
    return { quantities: quantities, counts: counts, unmeasured: unmeasured, walls: walls, floors: floors,
      ceilings: ceilings, baseboard: baseboard,
      wallGross: wallGross, openingDeduction: openingDeduction };
  }

  function wallpaperLength(walls, width, repeat, allowance) {
    if (!(width > 0) || !(repeat >= 0) || !(allowance >= 0)) return undefined;
    return walls.reduce(function (total, wall) {
      var cut = wall[1] + allowance;
      if (repeat > 0) cut = Math.ceil(cut / repeat) * repeat;
      return total + Math.ceil(wall[0] / width) * cut / 1000;
    }, 0);
  }

  function countStock(lengths, stock, allowance) {
    if (!(stock > 0) || !(allowance >= 0) || allowance >= stock) return undefined;
    var remainder = [];
    var full = 0;
    var usable = stock - allowance;
    lengths.forEach(function (length) {
      full += Math.floor(length / usable);
      if (length % usable > 0) remainder.push(length % usable + allowance);
    });
    var available = [];
    remainder.sort(function (a, b) { return b - a; }).forEach(function (length) {
      var fit = available.findIndex(function (left) { return left >= length; });
      if (fit < 0) available.push(stock - length);
      else available[fit] -= length;
    });
    return full + available.length;
  }

  function windowGaps(part, wall) {
    if (part.group !== 'opening' || wall.group !== 'wall') return [];
    var results = [];
    var top = read(wall, 'wall.height') - read(part, 'opening.sill') - read(part, 'opening.outerHeight');
    var right = read(wall, 'wall.width') - read(part, 'opening.leftGap') - read(part, 'opening.outerWidth');
    if (Number.isFinite(top) && top >= 0 && !part.conflicts.has('opening.topGap') &&
        read(part, 'opening.topGap') === undefined) results.push(['枠上端から天井まで', top]);
    if (Number.isFinite(right) && right >= 0 && !part.conflicts.has('opening.rightGap') &&
        read(part, 'opening.rightGap') === undefined) results.push(['枠右端から壁の角まで', right]);
    return results;
  }

  function open(point) {
    var all = App.measureRules.parts(point);
    var jobs = { floor: '床', wall: '壁クロス', ceiling: '天井クロス', baseboard: '巾木' };
    var box = document.createElement('div');
    box.innerHTML = '<h2 class="modal-title">数量・拾い出し</h2><p class="muted" data-point></p>' +
      '<fieldset class="measure-choice-list"><legend>施工する項目</legend><div class="tag-grid" data-jobs></div></fieldset>' +
      '<div data-scope></div><div data-product></div><div data-result role="status"></div><div data-trial></div>' +
      '<details class="measure-share" data-gaps><summary>窓と壁の寸法からすき間を計算</summary><div data-gap-input></div><p data-gap-result></p></details>' +
      '<div class="modal-actions"><button type="button" class="btn" data-close>閉じる</button></div>';
    var overlay = App.ui.openModal(box, { full: true });
    var find = function (selector) { return box.querySelector(selector); };
    find('[data-point]').textContent = point.label + ' · 選んだ範囲の実測値を集計';
    var trial = App.measureEstimates.panel(point, jobs);
    find('[data-trial]').append(trial.element);
    var selectedJob = new Set();
    var checkedParts = new Set();
    var boundary = 'inner';
    var productInputs = {};
    Object.keys(jobs).forEach(function (job) {
      var input = document.createElement('input');
      input.type = 'checkbox';
      input.addEventListener('change', function () {
        if (input.checked) selectedJob.add(job);
        else selectedJob.delete(job);
        renderOptions();
      });
      var label = document.createElement('label');
      label.className = 'measure-choice';
      label.append(input, ' ' + jobs[job]);
      find('[data-jobs]').append(label);
    });

    function eligible(part) {
      if (part.group === 'opening' || part.group === 'door') return selectedJob.has('wall');
      if (part.group === 'beam') return selectedJob.has('ceiling');
      return selectedJob.has(part.group);
    }

    function renderOptions() {
      var node = find('[data-scope]');
      node.replaceChildren();
      var parts = all.filter(eligible);
      if (parts.length) {
        var section = document.createElement('fieldset');
        section.className = 'measure-choice-list';
        var legend = document.createElement('legend');
        legend.textContent = '集計する区画・壁・開口';
        section.append(legend);
        parts.forEach(function (part) {
          var choice = document.createElement('input');
          choice.type = 'checkbox';
          choice.checked = checkedParts.has(part.id);
          choice.onchange = function () {
            if (choice.checked) checkedParts.add(part.id);
            else checkedParts.delete(part.id);
            renderResult();
          };
          var label = document.createElement('label');
          label.className = 'measure-choice';
          var suffix = part.group === 'opening' || part.group === 'door' ? 'を壁から差し引く' : 'を集計';
          if (part.conflicts.size) suffix += '（同じ箇所に異なる実測値があります）';
          label.append(choice, ' ' + part.name + suffix);
          section.append(label);
        });
        node.append(section);
      }
      if (selectedJob.has('wall') && parts.some(function (part) { return part.group === 'opening'; })) {
        var label = document.createElement('label');
        label.className = 'field';
        var select = document.createElement('select');
        select.append(new Option('窓・開口の内幅と内高さ', 'inner'), new Option('窓枠の外幅と外高さ', 'outer'));
        select.value = boundary;
        select.onchange = function () { boundary = select.value; renderResult(); };
        label.append('窓・開口の控除基準', select);
        node.append(label);
      }
      renderProducts(parts.length > 0);
      renderResult();
      trial.render(selectedJob);
      if (selectedJob.size && !parts.length && trial.element.hidden) {
        node.textContent = 'この撮影ポイントには、選んだ施工に使える寸法の組み合わせがありません。';
      }
    }

    function renderProducts(hasEligibleParts) {
      var section = find('[data-product]');
      section.replaceChildren();
      if (!hasEligibleParts) return;
      var labels = [];
      if (selectedJob.has('floor')) labels.push(['pack', '床材 1箱の施工可能面積（㎡）'], ['waste', '床材の予備率（%）'],
        ['cfWidth', 'CFロールの有効幅（mm）'], ['cfTrim', 'CFの裁ちしろ合計（mm）']);
      if (selectedJob.has('wall') || selectedJob.has('ceiling')) labels.push(['width', 'クロスの有効幅（mm）'], ['repeat', '縦リピート（mm）'],
        ['trim', 'クロス上下の裁ちしろ合計（mm）']);
      if (selectedJob.has('baseboard')) labels.push(['stock', '巾木の定尺（mm）'], ['cut', '巾木1片の切りしろ（mm）']);
      if (!labels.length) return;
      var details = document.createElement('details');
      details.className = 'measure-share';
      var summary = document.createElement('summary');
      summary.textContent = '材料の条件を入れて発注目安を計算';
      details.append(summary);
      labels.forEach(function (item) {
        var label = document.createElement('label');
        label.className = 'field';
        var input = document.createElement('input');
        input.type = 'number';
        input.min = 0;
        input.step = 'any';
        input.inputMode = 'decimal';
        input.value = productInputs[item[0]] ?? '';
        input.oninput = function () {
          productInputs[item[0]] = input.value === '' ? undefined : input.valueAsNumber;
          renderResult();
        };
        label.append(item[1], input);
        details.append(label);
      });
      section.append(details);
    }

    function renderResult() {
      var chosen = all.filter(function (part) { return eligible(part) && checkedParts.has(part.id); });
      var node = find('[data-result]');
      node.replaceChildren();
      if (!chosen.length) return;
      var result = calculate(chosen, { openingBoundary: boundary });
      var table = document.createElement('ul');
      function row(message) {
        var line = document.createElement('li');
        line.textContent = message;
        table.append(line);
      }
      var number = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
      Object.keys(jobs).forEach(function (job) {
        var amount = result.quantities[job];
        if (result.counts[job] && amount !== undefined) {
          row(jobs[job] + 'の施工数量　' + number.format(amount) + (job === 'baseboard' ? ' m' : ' ㎡'));
        }
      });
      if (result.openingDeduction > 0 && result.quantities.wall !== undefined) {
        row('壁の控除前 ' + number.format(result.wallGross) + ' ㎡ ／ 選択した開口 ' + number.format(result.openingDeduction) + ' ㎡');
      }
      if (result.unmeasured.length) {
        row('要確認　' + result.unmeasured.join('、') + '。表示分は確認できた範囲の小計です。');
      } else {
        var p = productInputs;
        if (result.counts.floor && p.pack > 0 && (p.waste ?? 0) >= 0) {
          row('床材の発注目安　' + Math.ceil(result.quantities.floor * (1 + (p.waste || 0) / 100) / p.pack) + ' 箱');
        }
        var cf = wallpaperLength(result.floors, p.cfWidth, 0, p.cfTrim ?? 0);
        if (cf > 0) row('CFの裁断目安　' + number.format(cf) + ' m（区画ごとに幅方向を継ぎ、端材を流用しない場合）');
        var paper = wallpaperLength(result.walls, p.width, p.repeat ?? 0, p.trim ?? 0);
        if (paper > 0) row('壁クロスの裁断目安　' + number.format(paper) + ' m（開口を引かない裁断で計算）');
        var ceilingPaper = wallpaperLength(result.ceilings, p.width, p.repeat ?? 0, p.trim ?? 0);
        if (ceilingPaper > 0) row('天井クロスの裁断目安　' + number.format(ceilingPaper) + ' m（登録した幅方向を継ぐ場合）');
        var stock = countStock(result.baseboard, p.stock, p.cut ?? 0);
        if (stock > 0) row('巾木の発注目安　' + stock + ' 本（定尺の切り分け、長い区間は継ぎあり）');
      }
      node.append(table);
    }

    var windows = all.filter(function (part) { return part.group === 'opening'; });
    var walls = all.filter(function (part) { return part.group === 'wall'; });
    find('[data-gaps]').hidden = !windows.length || !walls.length;
    if (windows.length && walls.length) {
      function picker(labelText, parts) {
        var label = document.createElement('label');
        label.className = 'field';
        var select = document.createElement('select');
        select.append(new Option('選択してください', ''));
        parts.forEach(function (part) { select.append(new Option(part.name, part.id)); });
        label.append(labelText, select);
        find('[data-gap-input]').append(label);
        return select;
      }
      var windowInput = picker('窓', windows), wallInput = picker('その窓がある同じ壁', walls);
      find('[data-gap-input]').addEventListener('change', function () {
        var selectedWindow = windows.find(function (window) { return window.id === windowInput.value; });
        var selectedWall = walls.find(function (wall) { return wall.id === wallInput.value; });
        var outputs = selectedWindow && selectedWall ? windowGaps(selectedWindow, selectedWall) : [];
        find('[data-gap-result]').textContent = outputs.length ? outputs.map(function (result) {
          return result[0] + ' ' + result[1] + ' mm（計算値）';
        }).join(' ／ ') : '同じ基準の実測値が揃うと、未測定のすき間を計算できます。';
      });
    }
    find('[data-close]').onclick = function () { App.ui.closeModal(overlay); };
  }

  App.measureQuantities = { calculate: calculate, wallpaperLength: wallpaperLength, countStock: countStock,
    windowGaps: windowGaps, open: open };
})();

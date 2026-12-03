/* 部位ごとに測る端を定義する。値は実測の入力または同じ基準の実測値から得る。 */
window.App = window.App || {};

(function () {
  var groups = [
    ['floor', '床・廊下', [
      ['width', '床の幅', '床面で、片側の仕上がり壁面から反対側の壁面まで'],
      ['depth', '床の奥行き', '床面で、入口側の境界から奥の仕上がり壁面まで']
    ]],
    ['wall', '壁', [
      ['width', '壁の長さ', '壁面の端の角から反対側の角まで'],
      ['height', '床から天井まで', '同じ壁面の仕上がり床から天井まで']
    ]],
    ['ceiling', '天井', [
      ['width', '天井面の幅', '同じ高さにある天井面の一方の端から反対側の端まで'],
      ['depth', '天井面の奥行き', '同じ高さにある天井面の手前から奥まで']
    ]],
    ['beam', '梁・下がり天井・柱型', [
      ['length', '側面の長さ', '対象の側面の左右端の間'],
      ['rise', '天井の段差・側面高さ', '同じ断面で上の面から下の面まで'],
      ['depth', '側面の奥行き', '手前の出隅から奥の入隅まで'],
      ['front', '柱型の正面幅', '正面を挟む左右の角の間']
    ]],
    ['opening', '窓・開口', [
      ['width', '開口の内幅', '左枠の内側から右枠の内側まで'],
      ['height', '開口の内高さ', '下枠の内側から上枠の内側まで'],
      ['outerWidth', '枠の外幅', '左右の外枠と壁が接する境界の間'],
      ['outerHeight', '枠の外高さ', '上下の外枠と壁が接する境界の間'],
      ['depth', '枠の奥行き', '同じ枠断面で室内側の縁から奥の縁まで'],
      ['sillLength', '窓下枠の長さ', 'シートを貼る下枠の左端から右端まで'],
      ['sillDepth', '窓下枠の奥行き', 'シートを貼る下枠上面の手前の縁から奥の縁まで'],
      ['sillFace', '窓下枠の見付け高さ', 'シートを貼る下枠正面の上端から下端まで'],
      ['leftLength', '左縦枠の長さ', 'シートを貼る左縦枠の上端から下端まで'],
      ['rightLength', '右縦枠の長さ', 'シートを貼る右縦枠の上端から下端まで'],
      ['leftFace', '左縦枠の見付け幅', '左縦枠の正面で、シートを貼る面の左右の縁の間'],
      ['rightFace', '右縦枠の見付け幅', '右縦枠の正面で、シートを貼る面の左右の縁の間'],
      ['headFace', '窓上枠の見付け高さ', 'シートを貼る上枠正面の上端から下端まで'],
      ['sill', '床から枠下端まで', '仕上がり床までの垂直距離。枠の外高さと同じ下端を使う'],
      ['topGap', '枠上端から天井まで', '枠の外側上端から同じ壁の天井まで'],
      ['leftGap', '枠左端から壁の角まで', '同じ壁面上の左の角から枠の外側左端まで'],
      ['rightGap', '枠右端から壁の角まで', '同じ壁面上の枠の外側右端から右の角まで']
    ]],
    ['door', 'ドア・引戸・収納扉', [
      ['width', '建具開口の内幅', '左枠の内側から右枠の内側まで'],
      ['height', '建具開口の内高さ', '仕上がり床または下枠から上枠内側まで'],
      ['leafWidth', '扉本体の幅', '扉本体の左右端の間'],
      ['leafHeight', '扉本体の高さ', '扉本体の上下端の間'],
      ['thickness', '扉の厚み', '扉の木口で表面から裏面まで'],
      ['depth', '建具枠の奥行き', '枠の手前側の縁から奥側の縁まで'],
      ['clearance', '扉下の隙間', '扉下端から仕上がり床まで'],
      ['hinge', '丁番の位置', '扉上端から対象の丁番の中心まで'],
      ['handle', '取っ手の高さ', '仕上がり床から取っ手の中心まで']
    ]],
    ['baseboard', '巾木・廻り縁', [
      ['length', '取り付け区間の長さ', '出入口などで途切れるごとに区切った、取り付け区間の端から端まで'],
      ['height', '巾木・廻り縁の見付け高さ', '取り付け面に沿って材の下端から上端まで'],
      ['thickness', '巾木・廻り縁の厚み', '断面で壁面から材の正面まで']
    ]],
    ['threshold', '玄関框・敷居・見切り', [
      ['length', '框・見切りの長さ', '部材の左端から右端まで'],
      ['depth', '上面の奥行き', '部材上面の手前から奥まで'],
      ['thickness', '材の厚み', '断面で部材の上面から下面まで'],
      ['face', '正面に見える高さ', '部材正面の上端から下端まで'],
      ['upper', '上側の床から部材上端まで', '高い側の仕上がり床から部材上端まで'],
      ['lower', '下側の床から部材上端まで', '低い側の仕上がり床から同じ部材上端まで'],
      ['step', '上下床の段差', '高い方と低い方の仕上がり床の高低差']
    ]],
    ['stair', '階段・段差', [
      ['width', '段の幅', '同じ踏面の横方向の両端'],
      ['run', '踏面の奥行き', '段鼻から蹴込みまで'],
      ['rise', '蹴上げの高さ', '隣り合う踏面の高低差'],
      ['landingWidth', '踊り場の幅', '踊り場の左右端の間'],
      ['landingDepth', '踊り場の奥行き', '踊り場の手前から奥まで']
    ]],
    ['fixture', '造作収納・カウンター・機器置場', [
      ['width', '外幅', '本体の左右端の間'],
      ['height', '外高さ', '本体の上下端の間'],
      ['depth', '外奥行き', '本体の手前から背面まで'],
      ['clearWidth', '設置スペースの内幅', '設置スペースを挟む左右の仕上がり面の間'],
      ['clearHeight', '設置スペースの内高さ', '仕上がり床からスペース上端まで'],
      ['clearDepth', '設置スペースの内奥行き', '設置スペースの手前から一番奥まで'],
      ['gap', '隣の壁との隙間', '本体の端から隣接する壁の仕上がり面まで'],
      ['counter', '天板の高さ', '仕上がり床から天板上面まで']
    ]],
    ['equipment', '給排水・電気・換気', [
      ['height', '設備の芯の高さ', '仕上がり床から配管・器具・開口の中心まで'],
      ['offset', '設備の芯の横位置', '同じ壁面の基準角から芯まで'],
      ['width', '設備開口の幅', '開口の左右内側の間'],
      ['openingHeight', '設備開口の高さ', '開口の上下内側の間'],
      ['diameter', '配管・丸開口の直径', '管または開口の中心を通る、同じ側の縁どうしの間']
    ]]
  ].map(function (group) {
    return {
      id: group[0], label: group[1], rules: group[2].map(function (rule) {
        return { id: group[0] + '.' + rule[0], label: rule[1], guide: rule[2], group: group[0] };
      })
    };
  });
  var rules = new Map();
  var zeroAllowed = new Set(['opening.sill', 'opening.topGap', 'opening.leftGap', 'opening.rightGap',
    'threshold.upper', 'threshold.lower', 'threshold.step', 'door.clearance']);
  groups.forEach(function (group) {
    group.rules.forEach(function (rule) {
      rule.allowZero = zeroAllowed.has(rule.id);
      rules.set(rule.id, rule);
    });
  });

  function measured(record) {
    return Number.isFinite(record.mm) && (record.mm > 0 || record.mm === 0 && zeroAllowed.has(record.ruleId));
  }

  function groupParts(point, excludedPhoto) {
    var parts = new Map();
    (point.photos || []).forEach(function (photo) {
      if (photo.id === excludedPhoto) return;
      (photo.measurements || []).forEach(function (record) {
        var rule = rules.get(record.ruleId);
        if (!rule || !record.partId || !measured(record)) return;
        var part = parts.get(record.partId);
        if (!part) {
          var group = groups.find(function (item) { return item.id === rule.group; });
          part = { id: record.partId, group: rule.group, name: record.partName || group.label, values: {}, conflicts: new Set() };
          parts.set(part.id, part);
        }
        if (part.group !== rule.group) return;
        if (part.values[rule.id] !== undefined && part.values[rule.id] !== record.mm) part.conflicts.add(rule.id);
        part.values[rule.id] = record.mm;
      });
    });
    return Array.from(parts.values());
  }

  App.measureRules = {
    groups: groups, get: function (id) { return rules.get(id); }, parts: groupParts, measured: measured
  };
})();

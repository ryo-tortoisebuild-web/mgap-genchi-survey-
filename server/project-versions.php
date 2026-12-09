<?php
/* 物件本文と版番号を同じトランザクションで確定する。 */
function project_version($pdo, $uid) {
  $query = $pdo->prepare('SELECT p.*, d.doc FROM projects p LEFT JOIN project_docs d ON d.project_id = p.id WHERE p.project_uid = ? LIMIT 1');
  $query->execute([$uid]);
  return $query->fetch();
}

function project_version_conflict($row) {
  json_out(['ok' => false, 'code' => 'revision_conflict', 'error' => '別端末で物件が更新されました',
    'revision' => $row ? (int) $row['revision'] : null, 'deleted' => $row ? (bool) $row['deleted'] : false], 409);
}

function project_saved($uid, $revision, $timestamp) {
  json_out(['ok' => true, 'projectUid' => $uid, 'revision' => (int) $revision, 'updatedAt' => (int) $timestamp]);
}

function project_archived_version($pdo, $pid, $revision) {
  $query = $pdo->prepare('SELECT revision, updated_at, deleted, doc FROM project_history WHERE project_id = ? AND revision = ?');
  $query->execute([$pid, $revision]);
  return $query->fetch();
}

function project_version_summary($row) {
  $doc = json_decode($row['doc'] ?? 'null', true);
  $photos = 0;
  $dimensions = 0;
  foreach ($doc['elements'] ?? [] as $point) {
    foreach ($point['photos'] ?? [] as $photo) {
      $photos++;
      $dimensions += count($photo['measurements'] ?? []);
    }
  }
  return ['revision' => (int) $row['revision'], 'updatedAt' => (int) $row['updated_at'],
    'deleted' => (bool) $row['deleted'], 'photos' => $photos, 'dimensions' => $dimensions];
}

function project_mutation($pdo, $cfg, $user, $body, $operation) {
  $uid = $body['projectUid'] ?? '';
  if (!is_string($uid) || trim($uid) === '') fail('projectUidが必要です');
  $uid = trim($uid);
  $base = $body['baseRevision'] ?? null;
  $mutation = $body['mutationId'] ?? '';
  if (!is_int($base) || $base < 0 || !is_string($mutation) || !preg_match('/\A[A-Za-z0-9_-]{1,80}\z/', $mutation)) {
    json_out(['ok' => false, 'code' => 'revision_required', 'error' => 'アプリを再読み込みしてから保存してください'], 409);
  }
  $current = project_version($pdo, $uid);
  if ($current) {
    if ($current['mutation_id'] === $mutation) project_saved($uid, $current['revision'], $current['updated_at']);
    $receipt = $pdo->prepare('SELECT revision, updated_at FROM project_history WHERE project_id = ? AND mutation_id = ?');
    $receipt->execute([$current['id'], $mutation]);
    if ($saved = $receipt->fetch()) project_saved($uid, $saved['revision'], $saved['updated_at']);
  }
  if ($base !== ($current ? (int) $current['revision'] : 0) || (!$current && $operation !== 'project_save') ||
      ($current && $current['deleted'] && $operation !== 'project_restore') ||
      ($operation === 'project_restore' && !$current['deleted'])) {
    project_version_conflict($current);
  }

  $doc = $body['doc'] ?? null;
  if ($operation === 'project_history_restore') {
    $revision = $body['revision'] ?? null;
    if (!is_int($revision) || $revision < 1) fail('復元する版を指定してください');
    $source = project_archived_version($pdo, $current['id'], $revision);
    if (!$source || !$source['doc']) fail('指定した保存履歴が見つかりません', 404);
    $doc = json_decode($source['doc'], true);
  }
  $writesDoc = $operation === 'project_save' || $operation === 'project_history_restore';
  if ($writesDoc && (!is_array($doc) || ($doc['project']['id'] ?? null) !== $uid)) fail('物件データが不正です');
  $metadata = $writesDoc ? $doc['project'] : $current;
  $now = now_ms();
  $ts = max($now, (int) ($current['updated_at'] ?? 0) + 1);
  $deleted = $operation === 'project_delete' ? 1 : 0;
  $pdo->beginTransaction();
  try {
    if ($current) {
      $pid = (int) $current['id'];
      $update = $pdo->prepare('UPDATE projects SET name=?, address=?, survey_date=?, updated_at=?, deleted=?, deleted_at=?,
        revision=revision+1, mutation_id=? WHERE id=? AND revision=?');
      $update->execute([$metadata['name'] ?? '', $metadata['address'] ?? '', $metadata['surveyDate'] ?? $metadata['survey_date'] ?? '',
        $ts, $deleted, $deleted ? $ts : null, $mutation, $pid, $base]);
      if (!$update->rowCount()) {
        $pdo->rollBack();
        project_version_conflict(project_version($pdo, $uid));
      }
      $pdo->prepare('INSERT INTO project_history (project_id, revision, updated_at, deleted, mutation_id, doc) VALUES (?,?,?,?,?,?)')
        ->execute([$pid, $base, $current['updated_at'], $current['deleted'], $current['mutation_id'], $current['doc']]);
    } else {
      // 物件UIDはユーザー間で共有されるので、別ユーザーとの同時作成も防ぐ。
      $pdo->prepare('INSERT INTO project_creation_keys (uid_hash) VALUES (?)')->execute([hash('sha256', strtolower($uid))]);
      $pdo->prepare('INSERT INTO projects (user_id, project_uid, name, address, survey_date, updated_at, mutation_id) VALUES (?,?,?,?,?,?,?)')
        ->execute([$user['id'], $uid, $metadata['name'] ?? '', $metadata['address'] ?? '', $metadata['surveyDate'] ?? '', $ts, $mutation]);
      $pid = (int) $pdo->lastInsertId();
    }
    if ($writesDoc) {
      $encoded = json_encode($doc, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
      // 旧物件に本文が無い場合も、ここで本文を作る。
      $pdo->prepare('DELETE FROM project_docs WHERE project_id = ?')->execute([$pid]);
      $pdo->prepare('INSERT INTO project_docs (project_id, doc) VALUES (?,?)')->execute([$pid, $encoded]);
    }
    if ($operation === 'project_save') queue_measurement_exports($pdo, $cfg, $pid, $uid, $doc);
    $pdo->commit();
  } catch (Throwable $error) {
    if ($pdo->inTransaction()) $pdo->rollBack();
    $latest = project_version($pdo, $uid);
    if ($latest && $latest['mutation_id'] === $mutation) project_saved($uid, $latest['revision'], $latest['updated_at']);
    if ((int) ($latest['revision'] ?? 0) !== $base || (!$current && (string) $error->getCode() === '23000')) {
      project_version_conflict($latest);
    }
    fail('物件をサーバーに保存できませんでした', 500);
  }
  project_saved($uid, $base + 1, $ts);
}

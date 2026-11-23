<?php
/* 採寸写真の外部連携。ログインした利用者と、専用キーを持つGASの経路を分ける。 */

function measurement_worker_key($cfg) {
  $key = $cfg['measurement_worker_key'] ?? '';
  return is_string($key) && strlen($key) >= 32 ? $key : '';
}

function require_measurement_worker($cfg) {
  $key = measurement_worker_key($cfg);
  if ($key === '' || !hash_equals($key, bearer_token())) fail('連携処理にアクセスできません', 403);
}

function measurement_valid_id($value, $pattern) {
  return is_string($value) && preg_match($pattern, $value);
}

function queue_measurement_exports($pdo, $cfg, $projectId, $projectUid, $doc) {
  if (!measurement_valid_id($projectUid, '/\Aprj_[A-Za-z0-9_-]{1,80}\z/')) return;
  $pdo->prepare('UPDATE measurement_exports SET active=0 WHERE project_id=? AND active=1')->execute([$projectId]);
  if (!is_array($doc) || ($doc['project']['id'] ?? null) !== $projectUid) return;

  $project = $doc['project'];
  $case = $project['caseLink'] ?? [];
  $find = $pdo->prepare('SELECT revision FROM measurement_exports WHERE id=?');
  $insert = $pdo->prepare('INSERT INTO measurement_exports (id, project_id, photo_uid, payload, revision) VALUES (?,?,?,?,?)');
  $update = $pdo->prepare("UPDATE measurement_exports SET active=1, payload=?, due_at=CASE WHEN revision=? THEN due_at ELSE 0 END,
    error_code=CASE WHEN revision=? THEN error_code ELSE '' END, revision=? WHERE id=?");
  $originalDir = original_photo_root($cfg) . '/' . $projectUid;

  foreach (($doc['elements'] ?? []) as $point) {
    foreach (($point['photos'] ?? []) as $photo) {
      $photoUid = $photo['id'] ?? null;
      $marker = $photo['measurementRevision'] ?? null;
      if (!measurement_valid_id($photoUid, '/\Aph_[A-Za-z0-9_-]{1,80}\z/') ||
          !measurement_valid_id($marker, '/\Amx_[A-Za-z0-9_-]{1,80}\z/') ||
          !is_file($originalDir . '/' . $photoUid . '.bin')) continue;
      $dimensions = [];
      foreach (($photo['measurements'] ?? []) as $item) {
        $mm = $item['mm'] ?? null;
        if ((is_int($mm) || is_float($mm)) && $mm > 0 && $mm <= 999999) {
          $dimensions[] = ['name' => (string) ($item['name'] ?? '寸法'), 'mm' => $mm];
        }
      }
      $payload = json_encode([
        'projectUid' => $projectUid,
        'projectName' => (string) ($project['name'] ?? ''),
        'address' => (string) ($project['address'] ?? ''),
        'notionId' => (string) ($case['notionPageId'] ?? ''),
        'folderId' => (string) ($case['driveFolderId'] ?? ''),
        'photoUid' => $photoUid,
        'filename' => (string) ($photo['original']['name'] ?? ''),
        'point' => (string) ($point['label'] ?? '撮影ポイント'),
        'marker' => $marker,
        'dimensions' => $dimensions,
      ], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR);
      $id = hash('sha256', $projectId . ':' . $photoUid);
      $revision = hash('sha256', $payload);
      $find->execute([$id]);
      if ($find->fetch()) $update->execute([$payload, $revision, $revision, $revision, $id]);
      else $insert->execute([$id, $projectId, $photoUid, $payload, $revision]);
    }
  }
}

function claim_measurement_export($pdo) {
  $now = now_ms();
  $q = $pdo->prepare('SELECT e.*, b.notion_id, b.case_folder_id, b.folder_id FROM measurement_exports e
    JOIN projects p ON p.id=e.project_id LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
    WHERE p.deleted=0 AND e.active=1 AND e.completed<>e.revision AND e.lease_until<=? AND e.due_at<=?
    ORDER BY e.due_at, e.id LIMIT 1');
  $q->execute([$now, $now]);
  $row = $q->fetch();
  if (!$row) json_out(['ok' => true, 'job' => null]);

  $lease = random_token();
  $update = $pdo->prepare('UPDATE measurement_exports SET lease=?, lease_until=?
    WHERE id=? AND active=1 AND revision=? AND lease_until<=? AND completed<>revision');
  $update->execute([$lease, $now + 8 * 60 * 1000, $row['id'], $row['revision'], $now]);
  if (!$update->rowCount()) json_out(['ok' => true, 'job' => null]);
  json_out(['ok' => true, 'job' => json_decode($row['payload'], true) + [
    'id' => $row['id'], 'lease' => $lease, 'revision' => $row['revision'],
    'boundNotionId' => $row['notion_id'] ?? '', 'boundCaseFolderId' => $row['case_folder_id'] ?? '',
    'boundFolderId' => $row['folder_id'] ?? '',
    'driveId' => $row['drive_id'], 'blockId' => $row['block_id'],
  ]]);
}

function leased_measurement_export($pdo, $params) {
  $id = $params['id'] ?? null;
  $lease = $params['lease'] ?? null;
  if (!measurement_valid_id($id, '/\A[a-f0-9]{64}\z/') || !measurement_valid_id($lease, '/\A[a-f0-9]{64}\z/')) {
    fail('連携処理のIDが不正です');
  }
  $q = $pdo->prepare('SELECT e.*, p.project_uid, b.notion_id, b.case_folder_id, b.folder_id FROM measurement_exports e
    JOIN projects p ON p.id=e.project_id LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
    WHERE e.id=? AND e.lease=? AND e.lease_until>? AND e.active=1 AND p.deleted=0');
  $q->execute([$id, $lease, now_ms()]);
  $row = $q->fetch();
  if (!$row) fail('連携処理の期限が切れました', 409);
  return $row;
}

function get_measurement_original($pdo, $cfg) {
  $row = leased_measurement_export($pdo, $_GET);
  if ($row['revision'] !== ($_GET['revision'] ?? null) || !$row['folder_id']) fail('連携対象が変わりました', 409);
  $path = original_photo_root($cfg) . '/' . $row['project_uid'] . '/' . $row['photo_uid'] . '.bin';
  $stream = @fopen($path, 'rb');
  if (!$stream) fail('元写真が見つかりません', 404);
  $mime = (new finfo(FILEINFO_MIME_TYPE))->file($path);
  header('Content-Type: ' . $mime);
  header('Content-Length: ' . fstat($stream)['size']);
  header('Content-Disposition: attachment');
  header('Cache-Control: private, no-store');
  header('X-Content-Type-Options: nosniff');
  fpassthru($stream);
  fclose($stream);
  exit;
}

function report_measurement_export($pdo) {
  $body = read_json_body();
  $row = leased_measurement_export($pdo, $body);
  $stage = $body['stage'] ?? '';
  $scope = [$row['id'], $row['lease']];
  $current = $row['revision'] === ($body['revision'] ?? null);
  $notionId = $body['notionId'] ?? '';
  $caseFolderId = $body['caseFolderId'] ?? '';
  $folderId = $body['folderId'] ?? '';
  $driveId = $body['driveId'] ?? '';
  $blockId = $body['blockId'] ?? '';
  $drivePattern = '/\A[A-Za-z0-9_-]{1,128}\z/';
  if ($stage === 'bind') {
    if (!$current) fail('連携対象が変わりました', 409);
    if (!measurement_valid_id($notionId, '/\A[a-f0-9]{32}\z/') ||
        !measurement_valid_id($caseFolderId, $drivePattern) || !measurement_valid_id($folderId, $drivePattern)) fail('案件のIDが不正です');
    if (!$row['notion_id']) {
      try {
        $pdo->prepare('INSERT INTO measurement_case_bindings (project_id, notion_id, case_folder_id, folder_id) VALUES (?,?,?,?)')
            ->execute([$row['project_id'], $notionId, $caseFolderId, $folderId]);
      } catch (PDOException $e) {
        if ($e->getCode() !== '23000') throw $e;
      }
      $row = leased_measurement_export($pdo, $body);
    }
    if ($row['notion_id'] !== $notionId || $row['case_folder_id'] !== $caseFolderId ||
        $row['folder_id'] !== $folderId) fail('連携済みの案件と異なります', 409);
  } elseif ($stage === 'drive') {
    if (!$row['folder_id'] || !measurement_valid_id($driveId, $drivePattern)) fail('元写真のIDが不正です');
    if ($row['drive_id'] && $row['drive_id'] !== $driveId) fail('連携済みの元写真と異なります', 409);
    $pdo->prepare('UPDATE measurement_exports SET drive_id=? WHERE id=? AND lease=?')
        ->execute(array_merge([$driveId], $scope));
  } elseif ($stage === 'done') {
    $revision = $body['revision'] ?? null;
    if (!$row['drive_id'] || !measurement_valid_id($revision, '/\A[a-f0-9]{64}\z/') ||
        !measurement_valid_id($blockId, '/\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z/')) fail('Notion記録のIDが不正です');
    $pdo->prepare("UPDATE measurement_exports SET block_id=?, completed=?, lease='', lease_until=0, due_at=0, error_code='' WHERE id=? AND lease=?")
        ->execute(array_merge([$blockId, $revision], $scope));
  } elseif ($stage === 'retry') {
    $error = $body['error'] ?? '';
    if (!in_array($error, ['case_missing', 'case_ambiguous', 'folder_missing', 'binding_changed', 'drive', 'notion', 'transient'], true)) fail('連携失敗の情報が不正です');
    $delay = $error === 'transient' ? 60000 : 300000;
    $pdo->prepare("UPDATE measurement_exports SET error_code=?, due_at=?, lease='', lease_until=0 WHERE id=? AND lease=?")
        ->execute(array_merge([$error, $current ? now_ms() + $delay : 0], $scope));
  } else {
    fail('連携処理の段階が不正です');
  }
  json_out(['ok' => true, 'current' => $current]);
}

function measurement_export_status($pdo, $cfg) {
  header('Cache-Control: private, no-store');
  $enabled = measurement_worker_key($cfg) !== '';
  $status = [];
  if ($enabled) {
    $q = $pdo->prepare('SELECT e.* FROM measurement_exports e JOIN projects p ON p.id=e.project_id
      WHERE p.project_uid=? AND p.deleted=0 AND e.active=1');
    $q->execute([$_GET['projectUid'] ?? '']);
    foreach ($q->fetchAll() as $row) {
      $data = json_decode($row['payload'], true);
      $status[$row['photo_uid']] = [
        'marker' => $data['marker'], 'done' => $row['revision'] === $row['completed'],
        'drive' => $row['drive_id'] !== '', 'error' => $row['error_code'],
      ];
    }
  }
  json_out(['ok' => true, 'enabled' => $enabled, 'photos' => (object) $status]);
}

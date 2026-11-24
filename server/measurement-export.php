<?php
/* 採寸画像の保管とDrive連携。専用のGAS認証をアプリのログインから分ける。 */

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

function measurement_image_path($cfg, $projectUid, $photoUid, $marker) {
  if (!measurement_valid_id($projectUid, '/\Aprj_[A-Za-z0-9_-]{1,80}\z/') ||
      !measurement_valid_id($photoUid, '/\Aph_[A-Za-z0-9_-]{1,80}\z/') ||
      !measurement_valid_id($marker, '/\Amx_[A-Za-z0-9_-]{1,80}\z/')) return null;
  return original_photo_root($cfg) . '/' . $projectUid . '/measurements/' . $photoUid . '/' . $marker . '.jpg';
}

function store_measurement_image($cfg) {
  $path = measurement_image_path($cfg, $_POST['projectUid'] ?? '', $_POST['photoUid'] ?? '', $_POST['marker'] ?? '');
  if (!$path) fail('採寸画像のIDが不正です');
  $file = $_FILES['file'] ?? null;
  if (!$file || $file['error'] !== UPLOAD_ERR_OK) fail('採寸画像を受信できませんでした');
  if ($file['size'] > ($cfg['max_upload_bytes'] ?? 8 * 1024 * 1024)) fail('採寸画像の容量上限を超えています', 413);
  if ((new finfo(FILEINFO_MIME_TYPE))->file($file['tmp_name']) !== 'image/jpeg') fail('採寸画像はJPEGで送信してください', 415);
  $dir = dirname($path);
  if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) fail('採寸画像の保存先を作成できません', 500);
  $staged = $dir . '/.incoming-' . random_token();
  if (!move_uploaded_file($file['tmp_name'], $staged)) fail('採寸画像を保存できませんでした', 500);
  chmod($staged, 0600);
  // 再試行時に生成したJPEGが僅かに異なっても、先に保存した同じ編集版を使う。
  $saved = @link($staged, $path) || is_file($path);
  unlink($staged);
  if (!$saved) fail('採寸画像を保存できませんでした', 500);
  json_out(['ok' => true]);
}

function queue_measurement_exports($pdo, $cfg, $projectId, $projectUid, $doc) {
  $pdo->prepare('UPDATE measurement_exports SET active=0 WHERE project_id=? AND active=1')->execute([$projectId]);
  if (!is_array($doc) || ($doc['project']['id'] ?? null) !== $projectUid) return;
  $case = verify_notion_case($cfg, $doc['project']['caseLink'] ?? null);
  if (!$case) return;
  $override = $doc['project']['driveFolderOverride'] ?? '';
  if (!measurement_valid_id($override, '/\A[A-Za-z0-9_-]{1,128}\z/')) $override = '';

  $find = $pdo->prepare('SELECT revision FROM measurement_exports WHERE id=?');
  $insert = $pdo->prepare('INSERT INTO measurement_exports (id, project_id, photo_uid, payload, revision) VALUES (?,?,?,?,?)');
  $update = $pdo->prepare("UPDATE measurement_exports SET active=1, payload=?, due_at=CASE WHEN revision=? THEN due_at ELSE 0 END,
    error_code=CASE WHEN revision=? THEN error_code ELSE '' END, revision=? WHERE id=?");
  foreach (($doc['elements'] ?? []) as $point) {
    foreach (($point['photos'] ?? []) as $photo) {
      $photoUid = $photo['id'] ?? '';
      $marker = $photo['measurementRevision'] ?? '';
      $path = measurement_image_path($cfg, $projectUid, $photoUid, $marker);
      if (!$path || !is_file($path)) continue;
      $payload = json_encode([
        'projectUid' => $projectUid, 'photoUid' => $photoUid, 'marker' => $marker,
        'notionId' => $case['notionPageId'], 'title' => $case['title'], 'client' => $case['client'],
        'workType' => $case['workType'], 'folderOverride' => $override,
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
    'boundFolderId' => $row['folder_id'] ?? '', 'driveId' => $row['drive_id'],
  ]]);
}

function leased_measurement_export($pdo, $params) {
  $id = $params['id'] ?? null;
  $lease = $params['lease'] ?? null;
  if (!measurement_valid_id($id, '/\A[a-f0-9]{64}\z/') || !measurement_valid_id($lease, '/\A[a-f0-9]{64}\z/')) {
    fail('連携処理のIDが不正です');
  }
  $q = $pdo->prepare('SELECT e.*, b.notion_id, b.case_folder_id, b.folder_id FROM measurement_exports e
    JOIN projects p ON p.id=e.project_id LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
    WHERE e.id=? AND e.lease=? AND e.lease_until>? AND e.active=1 AND p.deleted=0');
  $q->execute([$id, $lease, now_ms()]);
  $row = $q->fetch();
  if (!$row) fail('連携処理の期限が切れました', 409);
  return $row;
}

function get_measurement_image($pdo, $cfg) {
  $row = leased_measurement_export($pdo, $_GET);
  if ($row['revision'] !== ($_GET['revision'] ?? null) || !$row['folder_id']) fail('連携対象が変わりました', 409);
  $payload = json_decode($row['payload'], true);
  $path = measurement_image_path($cfg, $payload['projectUid'], $payload['photoUid'], $payload['marker']);
  $stream = $path ? @fopen($path, 'rb') : false;
  if (!$stream) fail('採寸画像が見つかりません', 404);
  header('Content-Type: image/jpeg');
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
  $drivePattern = '/\A[A-Za-z0-9_-]{1,128}\z/';
  if ($stage === 'bind') {
    if (!$current) fail('連携対象が変わりました', 409);
    $caseFolderId = $body['caseFolderId'] ?? '';
    $folderId = $body['folderId'] ?? '';
    if (!measurement_valid_id($caseFolderId, $drivePattern) || !measurement_valid_id($folderId, $drivePattern)) fail('案件フォルダのIDが不正です');
    $payload = json_decode($row['payload'], true);
    $notionId = $payload['notionId'];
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
  } elseif ($stage === 'done') {
    $revision = $body['revision'] ?? '';
    $driveId = $body['driveId'] ?? '';
    if (!$row['folder_id'] || !measurement_valid_id($revision, '/\A[a-f0-9]{64}\z/') ||
        !measurement_valid_id($driveId, $drivePattern) || ($row['drive_id'] && $row['drive_id'] !== $driveId)) fail('保存画像のIDが不正です');
    $pdo->prepare("UPDATE measurement_exports SET drive_id=?, completed=?, lease='', lease_until=0, due_at=0, error_code='' WHERE id=? AND lease=?")
        ->execute(array_merge([$driveId, $revision], $scope));
  } elseif ($stage === 'retry') {
    $error = $body['error'] ?? '';
    if (!in_array($error, ['case_missing', 'case_ambiguous', 'folder_ambiguous', 'binding_changed', 'drive', 'transient'], true)) fail('連携失敗の情報が不正です');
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
  $folder = null;
  if ($enabled) {
    $q = $pdo->prepare('SELECT e.*, b.folder_id FROM measurement_exports e JOIN projects p ON p.id=e.project_id
      LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id WHERE p.project_uid=? AND p.deleted=0 AND e.active=1');
    $q->execute([$_GET['projectUid'] ?? '']);
    foreach ($q->fetchAll() as $row) {
      $data = json_decode($row['payload'], true);
      $status[$row['photo_uid']] = [
        'marker' => $data['marker'], 'done' => $row['revision'] === $row['completed'],
        'fileId' => $row['drive_id'], 'error' => $row['error_code'],
      ];
      $folder = $row['folder_id'] ?: $folder;
    }
  }
  json_out(['ok' => true, 'enabled' => $enabled, 'folderId' => $folder, 'photos' => (object) $status]);
}

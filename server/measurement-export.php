<?php
/* 採寸画像の保管と、サーバー内だけで処理するDriveの送信待ちキュー。 */

const GENCHI_APP_PHOTO_FOLDER = '現調アプリ写真';

function measurement_app_folder_id($pdo, $parentId) {
  $find = $pdo->prepare('SELECT folder_id FROM measurement_app_folders WHERE parent_id=?');
  $find->execute([$parentId]);
  return $find->fetchColumn();
}

function measurement_case_key($cfg) {
  $key = $cfg['case_signing_key'] ?? '';
  return is_string($key) && strlen($key) >= 32 ? $key : '';
}

function measurement_drive_configured($cfg) {
  $drive = $cfg['measurement_drive'] ?? [];
  $pilot = measurement_pilot_cases($cfg);
  $root = measurement_valid_id($drive['root_folder_id'] ?? '', '/\A[A-Za-z0-9_-]{1,128}\z/');
  $account = filter_var($drive['account_email'] ?? '', FILTER_VALIDATE_EMAIL);
  return $pilot !== false && ($pilot || ($root && $account)) &&
    !empty($drive['client_id']) && !empty($drive['client_secret']) && !empty($drive['refresh_token']);
}

function measurement_valid_id($value, $pattern) {
  return is_string($value) && preg_match($pattern, $value);
}

/* null は通常運用、false は不完全な試験設定。後者ではDrive処理を停止する。 */
function measurement_pilot($cfg) {
  $pilot = $cfg['measurement_pilot'] ?? null;
  if ($pilot === null) return null;
  return measurement_pilot_case_valid($pilot) ? $pilot : false;
}

function measurement_pilot_case_valid($pilot) {
  if (!is_array($pilot) || !measurement_valid_id($pilot['notion_page_id'] ?? '', '/\A[a-f0-9]{32}\z/')) return false;
  foreach (['case_folder_id', 'folder_id'] as $field) {
    if (!measurement_valid_id($pilot[$field] ?? '', '/\A[A-Za-z0-9_-]{1,128}\z/')) return false;
  }
  return $pilot['case_folder_id'] !== $pilot['folder_id'];
}

function measurement_pilot_cases($cfg) {
  $primary = measurement_pilot($cfg);
  if (!$primary) return $primary;
  $additional = $primary['additional_cases'] ?? [];
  if (!is_array($additional)) return false;
  $cases = [];
  $folders = [];
  foreach (array_merge([$primary], array_values($additional)) as $case) {
    if (!measurement_pilot_case_valid($case)) return false;
    $id = $case['notion_page_id'];
    $parent = $case['case_folder_id'];
    $folder = $case['folder_id'];
    if (isset($cases[$id]) || isset($folders[$parent]) || isset($folders[$folder])) return false;
    $cases[$id] = $case;
    $folders[$parent] = $folders[$folder] = true;
  }
  return $cases;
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
  if ($file['size'] > min(5 * 1024 * 1024, $cfg['max_upload_bytes'] ?? 8 * 1024 * 1024)) fail('採寸画像の容量上限を超えています', 413);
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
  $pilot = measurement_pilot_cases($cfg);
  if ($pilot === false || ($pilot && !isset($pilot[$case['notionPageId']]))) return;
  $override = $doc['project']['driveFolderOverride'] ?? '';
  if ($pilot || !measurement_valid_id($override, '/\A[A-Za-z0-9_-]{1,128}\z/')) $override = '';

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

function claim_measurement_export($pdo, $pilot = null) {
  $now = now_ms();
  $params = [$now, $now];
  $scope = '';
  if ($pilot) {
    $scope = ' AND (' . implode(' OR ', array_fill(0, count($pilot), 'e.payload LIKE ?')) . ')';
    foreach (array_keys($pilot) as $id) $params[] = '%"notionId":"' . $id . '"%';
  }
  $q = $pdo->prepare('SELECT e.*, b.notion_id, b.case_folder_id, b.folder_id FROM measurement_exports e
    JOIN projects p ON p.id=e.project_id LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
    WHERE p.deleted=0 AND e.active=1 AND e.completed<>e.revision AND e.lease_until<=? AND e.due_at<=?' . $scope . '
    ORDER BY e.due_at, e.id LIMIT 1');
  $q->execute($params);
  $row = $q->fetch();
  if (!$row) return null;

  $lease = random_token();
  $update = $pdo->prepare('UPDATE measurement_exports SET lease=?, lease_until=?
    WHERE id=? AND active=1 AND revision=? AND lease_until<=? AND completed<>revision');
  $update->execute([$lease, $now + 8 * 60 * 1000, $row['id'], $row['revision'], $now]);
  if (!$update->rowCount()) return null;
  $row['lease'] = $lease;
  return $row;
}

function leased_measurement_export($pdo, $job) {
  $q = $pdo->prepare('SELECT e.*, b.notion_id, b.case_folder_id, b.folder_id FROM measurement_exports e
    JOIN projects p ON p.id=e.project_id LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
    WHERE e.id=? AND e.lease=? AND e.lease_until>? AND e.active=1 AND p.deleted=0');
  $q->execute([$job['id'], $job['lease'], now_ms()]);
  return $q->fetch() ?: null;
}

function retry_measurement_export($pdo, $job, $error) {
  $row = leased_measurement_export($pdo, $job);
  if (!$row) return;
  $delay = $error === 'transient' ? 60000 : 300000;
  $pdo->prepare("UPDATE measurement_exports SET error_code=?, due_at=?, lease='', lease_until=0 WHERE id=? AND lease=?")
    ->execute([$error, $row['revision'] === $job['revision'] ? now_ms() + $delay : 0, $job['id'], $job['lease']]);
}

function measurement_export_status($pdo, $cfg) {
  header('Cache-Control: private, no-store');
  $enabled = measurement_drive_configured($cfg);
  $pilot = measurement_pilot_cases($cfg);
  $status = [];
  $folder = null;
  $appFolder = null;
  if ($enabled) {
    $q = $pdo->prepare('SELECT e.*, b.folder_id, a.folder_id AS app_folder_id
      FROM measurement_exports e JOIN projects p ON p.id=e.project_id
      LEFT JOIN measurement_case_bindings b ON b.project_id=e.project_id
      LEFT JOIN measurement_app_folders a ON a.parent_id=b.folder_id
      WHERE p.project_uid=? AND p.deleted=0 AND e.active=1');
    $q->execute([$_GET['projectUid'] ?? '']);
    foreach ($q->fetchAll() as $row) {
      $data = json_decode($row['payload'], true);
      if ($pilot && !isset($pilot[$data['notionId']])) continue;
      $status[$row['photo_uid']] = [
        'marker' => $data['marker'], 'done' => $row['revision'] === $row['completed'],
        'fileId' => $row['completed'] !== '' ? $row['drive_id'] : '', 'error' => $row['error_code'],
      ];
      $folder = $row['folder_id'] ?: $folder;
      if (!$pilot) $appFolder = $row['app_folder_id'] ?: $appFolder;
    }
  }
  $ids = $pilot ? array_keys($pilot) : [];
  $setupCases = $pilot ? array_keys(array_filter($pilot, function ($case) { return !empty($case['title']); })) : [];
  json_out(['ok' => true, 'enabled' => $enabled, 'pilot' => $pilot !== null, 'pilotNotionPageIds' => $ids,
    'pilotNotionPageId' => $ids[0] ?? null, 'pilotDriveSetupCaseIds' => $setupCases,
    'folderId' => $appFolder ?: $folder, 'appFolderId' => $appFolder, 'photos' => (object) $status]);
}

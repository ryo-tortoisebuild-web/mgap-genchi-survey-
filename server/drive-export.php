<?php
/* ケース選択、フォルダ確定、採寸JPEGの保存を既存アプリのサーバー上で行う。 */

final class GenchiDriveHold extends RuntimeException {}

function genchi_folder_part($value) {
  // 既存案件フォルダの命名規則と同じ文字置換・長さを使う。
  $value = str_replace(['/', "\\", ':', '*', '?', '"', '<', '>', '|'], '_', $value);
  $value = preg_replace('/[\s\p{Z}\x{FEFF}]+/u', '_', $value);
  $value = trim(preg_replace('/_+/', '_', $value), '_');
  $units = substr(mb_convert_encoding($value, 'UTF-16LE', 'UTF-8'), 0, 160);
  if ($units !== '' && (ord($units[strlen($units) - 1]) & 0xfc) === 0xd8) $units = substr($units, 0, -2);
  return mb_convert_encoding($units, 'UTF-8', 'UTF-16LE');
}

function genchi_folder_valid($folder, $parentId = null) {
  return is_array($folder) && empty($folder['trashed']) &&
    ($folder['mimeType'] ?? '') === GenchiDriveApi::FOLDER &&
    measurement_valid_id($folder['id'] ?? '', '/\A[A-Za-z0-9_-]{1,128}\z/') &&
    ($parentId === null || in_array($parentId, $folder['parents'] ?? [], true));
}

function genchi_unique_folder($drive, $parent, $name) {
  $found = $drive->folders($parent['id'], $name, $parent['driveId'] ?? null);
  if (count($found) > 1) throw new GenchiDriveHold('folder_ambiguous');
  if (!$found) return null;
  $folder = $found[0];
  if (!genchi_folder_valid($folder, $parent['id']) || $folder['name'] !== $name) throw new GenchiDriveHold('transient');
  return $folder;
}

function genchi_folder_reservation($pdo, $drive, $parentId, $name) {
  $key = hash('sha256', $parentId . "\0" . $name);
  $find = $pdo->prepare('SELECT folder_id FROM measurement_folder_reservations WHERE folder_key=?');
  $find->execute([$key]);
  $saved = $find->fetchColumn();
  if ($saved !== false) return $saved;
  $id = $drive->generateId();
  try {
    $pdo->prepare('INSERT INTO measurement_folder_reservations (folder_key, folder_id) VALUES (?,?)')->execute([$key, $id]);
    return $id;
  } catch (PDOException $e) {
    if ($e->getCode() !== '23000') throw $e;
    $find->execute([$key]);
    return $find->fetchColumn();
  }
}

function genchi_get_or_create_folder($pdo, $drive, $parent, $name) {
  $found = genchi_unique_folder($drive, $parent, $name);
  if ($found) return $found;
  $id = genchi_folder_reservation($pdo, $drive, $parent['id'], $name);
  // 作成の直前にも確認する。他の処理で作られた既存フォルダがあれば先に使う。
  $found = genchi_unique_folder($drive, $parent, $name);
  if ($found) return $found;
  $created = $drive->createFolder($id, $parent['id'], $name);
  if (!genchi_folder_valid($created, $parent['id']) || $created['name'] !== $name) {
    throw new GenchiDriveHold('binding_changed');
  }
  // 複数見つかった場合は画像を送らず、利用者の選択を待つ。
  $found = genchi_unique_folder($drive, $parent, $name);
  if (!$found || $found['id'] !== $created['id']) throw new GenchiDriveHold('transient');
  return $found;
}

function genchi_case_folder($drive, $root, $folder) {
  if (!genchi_folder_valid($folder) || count($folder['parents'] ?? []) !== 1) return false;
  $client = $drive->get($folder['parents'][0]);
  return genchi_folder_valid($client, $root['id']);
}

function genchi_app_folder_valid($folder, $parent) {
  return genchi_folder_valid($folder, $parent['id']) && ($folder['name'] ?? '') === GENCHI_APP_PHOTO_FOLDER;
}

function genchi_confirmed_folders($pdo, $drive, $root, $payload, $binding) {
  $case = $photos = $preferredApp = null;
  $override = $payload['folderOverride'];
  if ($binding) {
    if ($binding['notion_id'] !== $payload['notionId']) throw new GenchiDriveHold('binding_changed');
    $case = $drive->get($binding['case_folder_id']);
    $photos = $drive->get($binding['folder_id']);
    if (!genchi_case_folder($drive, $root, $case) || !genchi_folder_valid($photos, $case['id'])) {
      throw new GenchiDriveHold('binding_changed');
    }
    if ($override !== '' && $override !== $case['id'] && $override !== $photos['id']) {
      $preferredApp = $drive->get($override);
      if (!genchi_app_folder_valid($preferredApp, $photos)) throw new GenchiDriveHold('binding_changed');
    }
  } elseif ($override !== '') {
    $chosen = $drive->get($override);
    if (genchi_folder_valid($chosen) && ($chosen['name'] ?? '') === GENCHI_APP_PHOTO_FOLDER &&
        count($chosen['parents'] ?? []) === 1) {
      $preferredApp = $chosen;
      $chosen = $drive->get($chosen['parents'][0]);
    }
    if (!$preferredApp && genchi_case_folder($drive, $root, $chosen)) {
      $case = $chosen;
    } elseif (genchi_folder_valid($chosen) && ($chosen['name'] ?? '') === '現調写真' && count($chosen['parents'] ?? []) === 1) {
      $case = $drive->get($chosen['parents'][0]);
      if (!genchi_case_folder($drive, $root, $case)) throw new GenchiDriveHold('binding_changed');
      $photos = $chosen;
    } else {
      throw new GenchiDriveHold('binding_changed');
    }
  } else {
    $clientName = genchi_folder_part($payload['client']);
    $site = genchi_folder_part(preg_replace('/^[^：:]*[：:]/u', '', $payload['title'], 1));
    $work = genchi_folder_part($payload['workType']);
    if ($clientName === '' || $site === '') throw new GenchiDriveHold('case_missing');
    $client = genchi_get_or_create_folder($pdo, $drive, $root, $clientName);
    $caseName = implode('_', array_filter([$clientName, $site, $work], function ($part) { return $part !== ''; }));
    $case = genchi_get_or_create_folder($pdo, $drive, $client, $caseName);
  }

  $claim = $pdo->prepare('SELECT notion_id FROM measurement_case_bindings WHERE case_folder_id=? AND notion_id<>? LIMIT 1');
  $claim->execute([$case['id'], $payload['notionId']]);
  if ($claim->fetch()) throw new GenchiDriveHold('folder_ambiguous');
  $photos = $photos ?: genchi_get_or_create_folder($pdo, $drive, $case, '現調写真');
  return [$case, $photos, $preferredApp];
}

function genchi_app_folder($pdo, $drive, $parent, $preferred) {
  $bound = measurement_app_folder_id($pdo, $parent['id']);
  if ($bound) {
    if ($preferred && $preferred['id'] !== $bound) throw new GenchiDriveHold('binding_changed');
    $folder = $preferred ?: $drive->get($bound);
    if (!genchi_app_folder_valid($folder, $parent)) throw new GenchiDriveHold('binding_changed');
    return $folder;
  }
  $folder = $preferred ?: genchi_get_or_create_folder($pdo, $drive, $parent, GENCHI_APP_PHOTO_FOLDER);
  try {
    $pdo->prepare('INSERT INTO measurement_app_folders (parent_id, folder_id) VALUES (?,?)')
      ->execute([$parent['id'], $folder['id']]);
  } catch (PDOException $e) {
    if ($e->getCode() !== '23000') throw $e;
    if (measurement_app_folder_id($pdo, $parent['id']) !== $folder['id']) throw new GenchiDriveHold('binding_changed');
  }
  return $folder;
}

function genchi_pilot_folders($drive, $pilot, $payload) {
  if ($payload['notionId'] !== $pilot['notion_page_id']) throw new GenchiDriveHold('binding_changed');
  $photos = $drive->get($pilot['folder_id']);
  if (!$photos && !empty($pilot['title'])) throw new GenchiDriveHold('folder_access');
  // 試験版の認可は「現調写真」のみに絞る。親IDはそのフォルダ自身のメタデータで照合する。
  if (!genchi_folder_valid($photos, $pilot['case_folder_id']) ||
      $photos['id'] !== $pilot['folder_id'] || ($photos['name'] ?? '') !== '現調写真') {
    throw new GenchiDriveHold('binding_changed');
  }
  return [['id' => $pilot['case_folder_id']], $photos];
}

function genchi_drive_bind_case($pdo, $job, $notionId, $caseId, $folderId) {
  $current = leased_measurement_export($pdo, $job);
  if (!$current || $current['revision'] !== $job['revision']) throw new GenchiDriveHold('transient');
  if (!$current['notion_id']) {
    $pdo->prepare('INSERT INTO measurement_case_bindings (project_id, notion_id, case_folder_id, folder_id) VALUES (?,?,?,?)')
      ->execute([$job['project_id'], $notionId, $caseId, $folderId]);
    return;
  }
  if ($current['notion_id'] !== $notionId || $current['case_folder_id'] !== $caseId || $current['folder_id'] !== $folderId) {
    throw new GenchiDriveHold('binding_changed');
  }
}

function genchi_save_drive_image($pdo, $cfg, $drive, $job, $payload, $photos, $pilot, $preferredApp) {
  $current = leased_measurement_export($pdo, $job);
  if (!$current || $current['revision'] !== $job['revision']) throw new GenchiDriveHold('transient');
  $path = measurement_image_path($cfg, $payload['projectUid'], $payload['photoUid'], $payload['marker']);
  $bytes = $path ? @file_get_contents($path) : false;
  if ($bytes === false) throw new GenchiDriveHold('image_missing');

  $id = $current['drive_id'];
  $existing = $id !== '' ? $drive->get($id) : null;
  if (!$existing && $current['completed'] !== '') throw new GenchiDriveHold('binding_changed');
  if ($existing && (!empty($existing['trashed']) || ($existing['mimeType'] ?? '') !== 'image/jpeg' ||
      ($existing['appProperties']['genchiMeasurement'] ?? '') !== $job['id'])) {
    throw new GenchiDriveHold('binding_changed');
  }

  // 旧保存先の既存画像は同じIDと保存先で更新する。新規の画像はアプリ専用フォルダへ送る。
  $folder = $photos;
  if (!$pilot && (!$existing || !in_array($photos['id'], $existing['parents'] ?? [], true))) {
    $folder = genchi_app_folder($pdo, $drive, $photos, $preferredApp);
  }

  // 書き込み前にDriveのIDをDBへ保存する。アップロードの応答が失われても同じIDで再試行する。
  if ($id === '') {
    $id = $drive->generateId();
    $reserve = $pdo->prepare("UPDATE measurement_exports SET drive_id=? WHERE id=? AND lease=? AND revision=? AND active=1 AND drive_id=''");
    $reserve->execute([$id, $job['id'], $job['lease'], $job['revision']]);
    if (!$reserve->rowCount()) throw new GenchiDriveHold('transient');
  }
  if (!$existing) {
    $name = '採寸_' . $payload['projectUid'] . '_' . $payload['photoUid'] . '.jpg';
    $created = $drive->createImage($id, $folder['id'], $name, $job['id'], $bytes);
    if ($created && ($created['id'] ?? '') === $id) return $id;
    $existing = $drive->get($id);
    if (!$existing) throw new GenchiDriveHold('transient');
  }
  if (!empty($existing['trashed']) || ($existing['mimeType'] ?? '') !== 'image/jpeg' ||
      !in_array($folder['id'], $existing['parents'] ?? [], true) ||
      ($existing['appProperties']['genchiMeasurement'] ?? '') !== $job['id']) throw new GenchiDriveHold('binding_changed');
  $updated = $drive->updateImage($id, $bytes);
  if (($updated['id'] ?? '') !== $id) throw new GenchiDriveHold('transient');
  return $id;
}

function run_measurement_drive($pdo, $cfg, $drive, $limit = 8, $seconds = 45) {
  $deadline = microtime(true) + $seconds;
  $root = null;
  $counts = ['saved' => 0, 'pending' => 0];
  $pilot = measurement_pilot_cases($cfg);
  if ($pilot === false) throw new InvalidArgumentException('Drive試験設定が不完全です');
  for ($index = 0; $index < $limit && microtime(true) < $deadline; $index++) {
    $job = claim_measurement_export($pdo, $pilot);
    if (!$job) break;
    try {
      $payload = json_decode($job['payload'], true, 512, JSON_THROW_ON_ERROR);
      $preferredApp = null;
      if ($pilot) {
        $destination = $pilot[$payload['notionId']] ?? null;
        if (!$destination) throw new GenchiDriveHold('binding_changed');
        [$case, $photos] = genchi_pilot_folders($drive, $destination, $payload);
      } else {
        if (!$root) {
          // ファイル単位の認可では既存フォルダが検索から落ち、重複作成につながる。
          $drive->verifyProjectTreeAccount($cfg['measurement_drive']['account_email'] ?? '');
          $root = $drive->get($cfg['measurement_drive']['root_folder_id']);
        }
        if (!genchi_folder_valid($root)) throw new GenchiDriveHold('drive_root');
        $binding = $job['notion_id'] ? $job : null;
        if (!$binding) {
          $q = $pdo->prepare('SELECT notion_id, case_folder_id, folder_id FROM measurement_case_bindings WHERE notion_id=? ORDER BY project_id LIMIT 1');
          $q->execute([$payload['notionId']]);
          $binding = $q->fetch();
        }
        [$case, $photos, $preferredApp] = genchi_confirmed_folders($pdo, $drive, $root, $payload, $binding);
      }
      genchi_drive_bind_case($pdo, $job, $payload['notionId'], $case['id'], $photos['id']);
      genchi_save_drive_image($pdo, $cfg, $drive, $job, $payload, $photos, $pilot, $preferredApp);
      $pdo->prepare("UPDATE measurement_exports SET completed=?, lease='', lease_until=0, due_at=0, error_code='' WHERE id=? AND lease=?")
        ->execute([$job['revision'], $job['id'], $job['lease']]);
      $counts['saved']++;
    } catch (GenchiDriveHold $e) {
      retry_measurement_export($pdo, $job, $e->getMessage());
      $counts['pending']++;
    } catch (GenchiDriveConfigurationException $e) {
      retry_measurement_export($pdo, $job, 'drive_account');
      $counts['pending']++;
    } catch (GenchiDriveHttpException $e) {
      $retry = in_array($e->getCode(), [0, 429, 500, 502, 503, 504], true) ? 'transient' : 'drive';
      retry_measurement_export($pdo, $job, $retry);
      $counts['pending']++;
    } catch (Throwable $e) {
      retry_measurement_export($pdo, $job, 'transient');
      throw $e;
    }
  }
  return $counts;
}

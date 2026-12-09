<?php
/* DB接続（PDO）＋スキーマ自動作成。MySQL/SQLite両対応（本番MySQL・ローカル検証SQLite）。
   タイムスタンプはエポックミリ秒(INTEGER)で保持し方言差を回避。 */

function db_connect($cfg) {
  $d = $cfg['db'];
  if ($d['driver'] === 'sqlite') {
    $dir = dirname($d['sqlite_path']);
    if (!is_dir($dir)) @mkdir($dir, 0775, true);
    $pdo = new PDO('sqlite:' . $d['sqlite_path']);
    $pdo->exec('PRAGMA journal_mode=WAL');
  } else {
    $charset = isset($d['charset']) ? $d['charset'] : 'utf8mb4';
    $dsn = 'mysql:host=' . $d['host'] . ';dbname=' . $d['name'] . ';charset=' . $charset;
    $pdo = new PDO($dsn, $d['user'], $d['pass']);
  }
  $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
  $pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
  db_migrate($pdo, $d['driver']);
  return $pdo;
}

function db_add_project_column($pdo, $column, $definition) {
  $probe = 'SELECT ' . $column . ' FROM projects WHERE 1=0';
  try { $pdo->query($probe); return; } catch (PDOException $error) { /* 旧スキーマ */ }
  try {
    $pdo->exec('ALTER TABLE projects ADD COLUMN ' . $column . ' ' . $definition);
  } catch (PDOException $error) {
    // 別リクエストが先に追加した場合も、利用可能な列を確認する。
    $pdo->query($probe);
  }
}

function db_migrate($pdo, $driver) {
  $mysql = ($driver !== 'sqlite');
  $pk   = $mysql ? 'BIGINT AUTO_INCREMENT PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  $txt  = $mysql ? 'LONGTEXT'  : 'TEXT';
  $vc   = $mysql ? 'VARCHAR(255)' : 'TEXT';
  $eng  = $mysql ? ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4' : '';

  $pdo->exec("CREATE TABLE IF NOT EXISTS users (
    id $pk,
    username $vc NOT NULL,
    password_hash $vc NOT NULL,
    created_at BIGINT NOT NULL
  )$eng");
  // usernameの一意制約（MySQLはインデックス長を考慮しVARCHAR(191)相当で運用）
  try { $pdo->exec("CREATE UNIQUE INDEX ux_users_username ON users (username" . ($mysql ? "(191)" : "") . ")"); } catch (Exception $e) {}

  /* 管理者フラグ（後から追加した列。既存DBにも安全に足す）。
     1=メンバー追加などの管理操作が可能。データ（物件）は全ユーザー共有で全員フル権限。 */
  try { $pdo->exec("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0"); } catch (Exception $e) { /* 既にある */ }
  /* 管理者が1人もいなければ、最初のユーザー（＝初回登録した本人）を管理者に昇格 */
  try {
    $adminCount = (int) $pdo->query('SELECT COUNT(*) c FROM users WHERE is_admin = 1')->fetch()['c'];
    if ($adminCount === 0) {
      $first = $pdo->query('SELECT id FROM users ORDER BY id ASC LIMIT 1')->fetch();
      if ($first) {
        $up = $pdo->prepare('UPDATE users SET is_admin = 1 WHERE id = ?');
        $up->execute(array($first['id']));
      }
    }
  } catch (Exception $e) { /* usersがまだ無い等は無視 */ }

  $pdo->exec("CREATE TABLE IF NOT EXISTS auth_tokens (
    id $pk,
    user_id BIGINT NOT NULL,
    token_hash $vc NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  )$eng");
  try { $pdo->exec("CREATE UNIQUE INDEX ux_tokens_hash ON auth_tokens (token_hash" . ($mysql ? "(191)" : "") . ")"); } catch (Exception $e) {}

  $pdo->exec("CREATE TABLE IF NOT EXISTS projects (
    id $pk,
    user_id BIGINT NOT NULL,
    project_uid $vc NOT NULL,
    name $vc,
    address $vc,
    survey_date $vc,
    updated_at BIGINT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    deleted_at BIGINT NULL,
    revision BIGINT NOT NULL DEFAULT 1,
    mutation_id VARCHAR(80) NULL
  )$eng");
  try { $pdo->exec("CREATE UNIQUE INDEX ux_projects_uid ON projects (user_id, project_uid" . ($mysql ? "(191)" : "") . ")"); } catch (Exception $e) {}

  db_add_project_column($pdo, 'deleted_at', 'BIGINT NULL');
  db_add_project_column($pdo, 'revision', 'BIGINT NOT NULL DEFAULT 1');
  db_add_project_column($pdo, 'mutation_id', 'VARCHAR(80) NULL');
  $pdo->exec("CREATE TABLE IF NOT EXISTS project_history (
    project_id BIGINT NOT NULL,
    revision BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    deleted INTEGER NOT NULL,
    mutation_id VARCHAR(80) NULL,
    doc $txt,
    PRIMARY KEY (project_id, revision)
  )$eng");
  $pdo->exec("CREATE TABLE IF NOT EXISTS project_creation_keys (
    uid_hash CHAR(64) PRIMARY KEY
  )$eng");

  /* 内部用メタ（最後に自動削除を実行した時刻など） */
  $pdo->exec("CREATE TABLE IF NOT EXISTS app_meta (
    k $vc NOT NULL,
    v $vc
  )$eng");
  try { $pdo->exec("CREATE UNIQUE INDEX ux_app_meta_k ON app_meta (k" . ($mysql ? "(191)" : "") . ")"); } catch (Exception $e) {}

  $pdo->exec("CREATE TABLE IF NOT EXISTS project_docs (
    project_id BIGINT PRIMARY KEY,
    doc $txt
  )$eng");

  $pdo->exec("CREATE TABLE IF NOT EXISTS photos (
    id $pk,
    user_id BIGINT NOT NULL,
    project_uid $vc NOT NULL,
    photo_uid $vc NOT NULL,
    filename $vc NOT NULL,
    url $vc NOT NULL,
    created_at BIGINT NOT NULL
  )$eng");

  $pdo->exec("CREATE TABLE IF NOT EXISTS measurement_exports (
    id CHAR(64) PRIMARY KEY,
    project_id BIGINT NOT NULL,
    photo_uid $vc NOT NULL,
    payload $txt NOT NULL,
    revision CHAR(64) NOT NULL,
    completed CHAR(64) NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1,
    due_at BIGINT NOT NULL DEFAULT 0,
    lease CHAR(64) NOT NULL DEFAULT '',
    lease_until BIGINT NOT NULL DEFAULT 0,
    drive_id $vc NOT NULL DEFAULT '',
    error_code $vc NOT NULL DEFAULT ''
  )$eng");

  $pdo->exec("CREATE TABLE IF NOT EXISTS measurement_case_bindings (
    project_id BIGINT PRIMARY KEY,
    notion_id CHAR(32) NOT NULL,
    case_folder_id $vc NOT NULL,
    folder_id $vc NOT NULL
  )$eng");

  $driveId = $mysql ? 'VARBINARY(128)' : 'TEXT';
  $pdo->exec("CREATE TABLE IF NOT EXISTS measurement_app_folders (
    parent_id $driveId PRIMARY KEY,
    folder_id $vc NOT NULL
  )$eng");

  $pdo->exec("CREATE TABLE IF NOT EXISTS measurement_folder_reservations (
    folder_key CHAR(64) PRIMARY KEY,
    folder_id $vc NOT NULL
  )$eng");
}

function now_ms() { return (int) round(microtime(true) * 1000); }

/* ---- app_meta の読み書き ---- */
function meta_get($pdo, $k) {
  try {
    $st = $pdo->prepare('SELECT v FROM app_meta WHERE k = ? LIMIT 1');
    $st->execute(array($k));
    $r = $st->fetch();
    return $r ? $r['v'] : null;
  } catch (Exception $e) { return null; }
}
function meta_set($pdo, $k, $v) {
  try {
    $st = $pdo->prepare('SELECT k FROM app_meta WHERE k = ? LIMIT 1');
    $st->execute(array($k));
    if ($st->fetch()) $pdo->prepare('UPDATE app_meta SET v = ? WHERE k = ?')->execute(array($v, $k));
    else $pdo->prepare('INSERT INTO app_meta (k, v) VALUES (?,?)')->execute(array($k, $v));
  } catch (Exception $e) { /* 失敗しても本処理は続行 */ }
}

/* ゴミ箱の保管期間（日）。config.php に trash_retention_days があればそれを使う */
function trash_retention_days($cfg) {
  $d = isset($cfg['trash_retention_days']) ? (int) $cfg['trash_retention_days'] : 30;
  return $d > 0 ? $d : 30;
}

/* 保管期限を過ぎた物件を完全削除（写真ファイルの実体・写真メタ・本体データ・物件行）。
   戻り値：完全削除した物件数 */
function original_photo_root($cfg) {
  return isset($cfg['original_photo_dir']) ? rtrim($cfg['original_photo_dir'], '/') : __DIR__ . '/data/original-photos';
}

function purge_expired($pdo, $cfg) {
  $days = trash_retention_days($cfg);
  $limit = now_ms() - ($days * 86400 * 1000);
  $st = $pdo->prepare('SELECT id, project_uid FROM projects WHERE deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?');
  $st->execute(array($limit));
  $rows = $st->fetchAll();
  $count = 0;
  foreach ($rows as $r) {
    $pid = (int) $r['id'];
    $uid = $r['project_uid'];

    // 復元が先に確定した場合は、本文・履歴・写真をすべて残す。
    $pdo->beginTransaction();
    try {
      $remove = $pdo->prepare('DELETE FROM projects WHERE id = ? AND deleted = 1 AND deleted_at < ?');
      $remove->execute([$pid, $limit]);
      if (!$remove->rowCount()) { $pdo->rollBack(); continue; }
      $ps = $pdo->prepare('SELECT user_id, filename FROM photos WHERE project_uid = ?');
      $ps->execute([$uid]);
      $photos = $ps->fetchAll();
      $pdo->prepare('DELETE FROM photos WHERE project_uid = ?')->execute([$uid]);
      foreach (['measurement_exports', 'measurement_case_bindings', 'project_history', 'project_docs'] as $table) {
        $pdo->prepare('DELETE FROM ' . $table . ' WHERE project_id = ?')->execute([$pid]);
      }
      $pdo->commit();
      $count++;
    } catch (Throwable $error) {
      if ($pdo->inTransaction()) $pdo->rollBack();
      continue;
    }

    /* 写真の実体ファイルを削除（保存時と同じ規則で組み立て、パス外への操作を防ぐ） */
    try {
      $base = rtrim($cfg['upload_dir'], '/');
      $safeUid = preg_replace('/[^A-Za-z0-9_\-]/', '', $uid);
      foreach ($photos as $ph) {
        $safeFile = basename($ph['filename']);
        $path = $base . '/' . ((int) $ph['user_id']) . '/' . $safeUid . '/' . $safeFile;
        if (is_file($path)) @unlink($path);
      }
      /* 空になった物件フォルダも掃除 */
      foreach (glob($base . '/*/' . $safeUid, GLOB_ONLYDIR) as $dir) { @rmdir($dir); }
      $originalDir = original_photo_root($cfg) . '/' . $safeUid;
      foreach (glob($originalDir . '/ph_*.bin') as $file) { @unlink($file); }
      foreach (glob($originalDir . '/measurements/ph_*', GLOB_ONLYDIR) as $folder) {
        foreach (glob($folder . '/mx_*.jpg') as $file) { @unlink($file); }
        @rmdir($folder);
      }
      if (is_dir($originalDir . '/measurements')) @rmdir($originalDir . '/measurements');
      if (is_dir($originalDir)) @rmdir($originalDir);
    } catch (Exception $e) { /* ファイル削除の失敗はDB削除を止めない */ }


  }
  return $count;
}

/* 1時間に1回だけ自動実行（共有サーバーでcronに依存しないための間引き） */
function purge_expired_throttled($pdo, $cfg) {
  $last = (int) meta_get($pdo, 'last_purge_ms');
  if ($last > 0 && (now_ms() - $last) < 3600 * 1000) return null;
  meta_set($pdo, 'last_purge_ms', (string) now_ms());
  return purge_expired($pdo, $cfg);
}

<?php
/* 現地調査アプリ 同期API（PHP/PDO）
   ルーティング：api.php?action=xxx （共有ホスティングでも動く query 方式）
   認証：ログインで発行したトークンを Authorization: Bearer で送信 */

error_reporting(E_ALL);
ini_set('display_errors', '0'); // エラー詳細は返さない（本番）

$cfgPath = __DIR__ . '/config.php';
if (!file_exists($cfgPath)) {
  header('Content-Type: application/json; charset=utf-8');
  http_response_code(500);
  echo json_encode(array('ok' => false, 'error' => 'config.php がありません。config.sample.php を config.php にコピーして設定してください。'));
  exit;
}
$cfg = require $cfgPath;

require __DIR__ . '/lib.php';
require __DIR__ . '/db.php';
require __DIR__ . '/measurement-export.php';
require __DIR__ . '/notion-cases.php';

send_cors($cfg);

try {
  $pdo = db_connect($cfg);
} catch (Exception $e) {
  fail('データベースに接続できません（config.php の設定を確認してください）', 500);
}

$action = isset($_GET['action']) ? $_GET['action'] : '';
$method = $_SERVER['REQUEST_METHOD'];

function user_count($pdo) {
  return (int) $pdo->query('SELECT COUNT(*) c FROM users')->fetch()['c'];
}

switch ($action) {

  case 'status': // 初回登録が必要か等
    json_out(array('ok' => true, 'hasUser' => user_count($pdo) > 0, 'server' => 'genchi-api'));
    break;

  case 'register': { // 最初の1ユーザーのみ作成可（初期設定キー必須・以降は無効）
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    // 1) サーバーのconfig.phpに setup_key が設定されていなければ登録は完全に無効
    $setupKey = isset($cfg['setup_key']) ? (string) $cfg['setup_key'] : '';
    if ($setupKey === '') fail('新規登録は無効です（サーバー側で初期設定キーが未設定）', 403);
    $b = read_json_body();
    // 2) 初期設定キーが一致しなければ拒否（定数時間比較。ユーザー有無より先に判定し情報を漏らさない）
    $provided = isset($b['setupKey']) ? (string) $b['setupKey'] : '';
    if (!hash_equals($setupKey, $provided)) fail('初期設定キーが違います', 403);
    // 3) 既に管理者がいれば登録不可
    if (user_count($pdo) > 0) fail('登録は既に完了しています（管理者は1人のみ）', 403);
    $u = trim(isset($b['username']) ? $b['username'] : '');
    $p = isset($b['password']) ? $b['password'] : '';
    if ($u === '' || strlen($p) < 6) fail('IDと6文字以上のパスワードを入力してください');
    $hash = password_hash($p, PASSWORD_DEFAULT);
    $st = $pdo->prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?,?,?)');
    $st->execute(array($u, $hash, now_ms()));
    $uid = (int) $pdo->lastInsertId();
    $token = issue_token($pdo, $uid, $cfg);
    json_out(array('ok' => true, 'token' => $token, 'username' => $u));
    break;
  }

  case 'login': {
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $u = trim(isset($b['username']) ? $b['username'] : '');
    $p = isset($b['password']) ? $b['password'] : '';
    $st = $pdo->prepare('SELECT * FROM users WHERE username = ? LIMIT 1');
    $st->execute(array($u));
    $user = $st->fetch();
    if (!$user || !password_verify($p, $user['password_hash'])) {
      // タイミング差を減らすためのダミー検証は省略（単一ユーザー運用）
      fail('IDまたはパスワードが違います', 401);
    }
    $token = issue_token($pdo, (int)$user['id'], $cfg);
    json_out(array('ok' => true, 'token' => $token, 'username' => $user['username']));
    break;
  }

  case 'logout': {
    $user = require_auth($pdo);
    $token = bearer_token();
    $st = $pdo->prepare('DELETE FROM auth_tokens WHERE token_hash = ?');
    $st->execute(array(token_hash($token)));
    json_out(array('ok' => true));
    break;
  }

  case 'me': {
    $user = require_auth($pdo);
    json_out(array('ok' => true, 'username' => $user['username'],
      'isAdmin' => ((int) (isset($user['is_admin']) ? $user['is_admin'] : 0) === 1)));
    break;
  }

  /* ===== メンバー管理（管理者のみ）=====
     setup_keyとは別経路の恒久的なユーザー追加口。追加されたユーザーは
     物件については全員フル権限（方式A）だが、メンバー管理は管理者のみ。 */

  case 'members': { // 一覧
    require_admin($pdo);
    $rows = $pdo->query('SELECT id, username, is_admin, created_at FROM users ORDER BY id ASC')->fetchAll();
    $list = array();
    foreach ($rows as $r) {
      $list[] = array(
        'id' => (int) $r['id'],
        'username' => $r['username'],
        'isAdmin' => ((int) $r['is_admin'] === 1),
        'createdAt' => (int) $r['created_at'],
      );
    }
    json_out(array('ok' => true, 'members' => $list));
    break;
  }

  case 'member_add': { // 追加
    $admin = require_admin($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $u = trim(isset($b['username']) ? $b['username'] : '');
    $p = isset($b['password']) ? $b['password'] : '';
    $mkAdmin = !empty($b['isAdmin']);
    if ($u === '') fail('IDを入力してください');
    if (strlen($p) < 6) fail('パスワードは6文字以上にしてください');
    $ex = $pdo->prepare('SELECT id FROM users WHERE username = ? LIMIT 1');
    $ex->execute(array($u));
    if ($ex->fetch()) fail('そのIDは既に使われています');
    $st = $pdo->prepare('INSERT INTO users (username, password_hash, created_at, is_admin) VALUES (?,?,?,?)');
    $st->execute(array($u, password_hash($p, PASSWORD_DEFAULT), now_ms(), $mkAdmin ? 1 : 0));
    json_out(array('ok' => true, 'id' => (int) $pdo->lastInsertId(), 'username' => $u, 'isAdmin' => $mkAdmin));
    break;
  }

  case 'member_password': { // パスワード再発行
    require_admin($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $id = (int) (isset($b['id']) ? $b['id'] : 0);
    $p = isset($b['password']) ? $b['password'] : '';
    if (strlen($p) < 6) fail('パスワードは6文字以上にしてください');
    $ex = $pdo->prepare('SELECT id FROM users WHERE id = ? LIMIT 1');
    $ex->execute(array($id));
    if (!$ex->fetch()) fail('対象のユーザーが見つかりません', 404);
    $pdo->prepare('UPDATE users SET password_hash = ? WHERE id = ?')
        ->execute(array(password_hash($p, PASSWORD_DEFAULT), $id));
    // パスワード変更したら、その人の既存ログインは無効化（安全側）
    $pdo->prepare('DELETE FROM auth_tokens WHERE user_id = ?')->execute(array($id));
    json_out(array('ok' => true));
    break;
  }

  case 'member_delete': { // 削除
    $admin = require_admin($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $id = (int) (isset($b['id']) ? $b['id'] : 0);
    if ($id === (int) $admin['id']) fail('自分自身は削除できません');
    $ex = $pdo->prepare('SELECT id, is_admin FROM users WHERE id = ? LIMIT 1');
    $ex->execute(array($id));
    $target = $ex->fetch();
    if (!$target) fail('対象のユーザーが見つかりません', 404);
    if ((int) $target['is_admin'] === 1) {
      $c = (int) $pdo->query('SELECT COUNT(*) c FROM users WHERE is_admin = 1')->fetch()['c'];
      if ($c <= 1) fail('管理者が0人になるため削除できません');
    }
    $pdo->prepare('DELETE FROM auth_tokens WHERE user_id = ?')->execute(array($id));
    $pdo->prepare('DELETE FROM users WHERE id = ?')->execute(array($id));
    // 物件は共有資産のため削除しない（作成者の記録が残るだけ）
    json_out(array('ok' => true));
    break;
  }

  case 'projects': { // 一覧（メタのみ。ポーリング用に updatedAt を返す）
    // 方式A：物件は全ユーザー共有。ログインしていれば全件を閲覧・編集できる
    require_auth($pdo);
    // 保管期限を過ぎたゴミ箱の中身をここで自動削除（cron不要。1時間に1回だけ実行）
    purge_expired_throttled($pdo, $cfg);
    $st = $pdo->prepare('SELECT project_uid, name, address, survey_date, updated_at, deleted, deleted_at FROM projects ORDER BY updated_at DESC');
    $st->execute();
    $rows = $st->fetchAll();
    $list = array();
    foreach ($rows as $r) {
      $list[] = array(
        'projectUid' => $r['project_uid'], 'name' => $r['name'], 'address' => $r['address'],
        'surveyDate' => $r['survey_date'], 'updatedAt' => (int)$r['updated_at'], 'deleted' => (int)$r['deleted'],
        'deletedAt' => $r['deleted_at'] !== null ? (int)$r['deleted_at'] : null,
      );
    }
    json_out(array('ok' => true, 'projects' => $list));
    break;
  }

  case 'project': { // 1物件の全ドキュメント取得（全ユーザー共有）
    require_auth($pdo);
    $uid = isset($_GET['uid']) ? $_GET['uid'] : '';
    $st = $pdo->prepare('SELECT p.*, d.doc FROM projects p LEFT JOIN project_docs d ON d.project_id = p.id WHERE p.project_uid = ? LIMIT 1');
    $st->execute(array($uid));
    $r = $st->fetch();
    if (!$r) fail('物件が見つかりません', 404);
    json_out(array('ok' => true, 'projectUid' => $r['project_uid'], 'updatedAt' => (int)$r['updated_at'],
      'deleted' => (int)$r['deleted'], 'doc' => $r['doc'] ? json_decode($r['doc'], true) : null));
    break;
  }

  case 'project_save': { // 物件のupsert（保存）。doc全体を受け取る
    $user = require_auth($pdo);
    if ($method !== 'POST' && $method !== 'PUT') fail('POST/PUTで送信してください', 405);
    $b = read_json_body();
    $uid = trim(isset($b['projectUid']) ? $b['projectUid'] : '');
    if ($uid === '') fail('projectUidが必要です');
    $doc = isset($b['doc']) ? $b['doc'] : null;
    $name = isset($b['name']) ? $b['name'] : '';
    $address = isset($b['address']) ? $b['address'] : '';
    $surveyDate = isset($b['surveyDate']) ? $b['surveyDate'] : '';
    $ts = now_ms();

    $pdo->beginTransaction();
    try {
      // ログインユーザーは共有物件を編集できる（user_idは作成者の記録として残す）
      $st = $pdo->prepare('SELECT id FROM projects WHERE project_uid = ? LIMIT 1');
      $st->execute([$uid]);
      $existing = $st->fetch();
      if ($existing) {
        $pid = (int)$existing['id'];
        $up = $pdo->prepare('UPDATE projects SET name=?, address=?, survey_date=?, updated_at=?, deleted=0 WHERE id=?');
        $up->execute([$name, $address, $surveyDate, $ts, $pid]);
      } else {
        $ins = $pdo->prepare('INSERT INTO projects (user_id, project_uid, name, address, survey_date, updated_at, deleted) VALUES (?,?,?,?,?,?,0)');
        $ins->execute([$user['id'], $uid, $name, $address, $surveyDate, $ts]);
        $pid = (int)$pdo->lastInsertId();
      }
      $docJson = $doc === null ? null : json_encode($doc, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
      $d = $pdo->prepare('SELECT project_id FROM project_docs WHERE project_id = ?');
      $d->execute([$pid]);
      if ($d->fetch()) {
        $pdo->prepare('UPDATE project_docs SET doc=? WHERE project_id=?')->execute([$docJson, $pid]);
      } else {
        $pdo->prepare('INSERT INTO project_docs (project_id, doc) VALUES (?,?)')->execute([$pid, $docJson]);
      }
      queue_measurement_exports($pdo, $cfg, $pid, $uid, $doc);
      $pdo->commit();
    } catch (Exception $e) {
      $pdo->rollBack();
      fail('物件をサーバーに保存できませんでした', 500);
    }
    json_out(array('ok' => true, 'projectUid' => $uid, 'updatedAt' => $ts));
    break;
  }

  case 'project_delete': { // 論理削除（他端末に削除を同期）
    $user = require_auth($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $uid = trim(isset($b['projectUid']) ? $b['projectUid'] : '');
    $ts = now_ms();
    // ゴミ箱へ：実体は消さず、削除日時を記録して一覧から隠す
    $up = $pdo->prepare('UPDATE projects SET deleted=1, updated_at=?, deleted_at=? WHERE project_uid=?');
    $up->execute(array($ts, $ts, $uid));
    json_out(array('ok' => true, 'updatedAt' => $ts, 'retentionDays' => trash_retention_days($cfg)));
    break;
  }

  case 'project_restore': { // ゴミ箱から復元
    require_auth($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    $b = read_json_body();
    $uid = trim(isset($b['projectUid']) ? $b['projectUid'] : '');
    $ex = $pdo->prepare('SELECT id FROM projects WHERE project_uid = ? LIMIT 1');
    $ex->execute(array($uid));
    if (!$ex->fetch()) fail('物件が見つかりません（保管期限が過ぎて完全削除された可能性があります）', 404);
    $ts = now_ms();
    $up = $pdo->prepare('UPDATE projects SET deleted=0, updated_at=?, deleted_at=NULL WHERE project_uid=?');
    $up->execute(array($ts, $uid));
    json_out(array('ok' => true, 'updatedAt' => $ts));
    break;
  }

  case 'trash': { // ゴミ箱の中身（残り日数つき）
    require_auth($pdo);
    $days = trash_retention_days($cfg);
    $st = $pdo->prepare('SELECT project_uid, name, address, deleted_at, updated_at FROM projects WHERE deleted = 1 ORDER BY deleted_at DESC');
    $st->execute();
    $list = array();
    foreach ($st->fetchAll() as $r) {
      $delAt = $r['deleted_at'] !== null ? (int) $r['deleted_at'] : null;
      $remain = null;
      if ($delAt !== null) {
        $remain = (int) ceil(($delAt + $days * 86400 * 1000 - now_ms()) / (86400 * 1000));
        if ($remain < 0) $remain = 0;
      }
      $list[] = array(
        'projectUid' => $r['project_uid'], 'name' => $r['name'], 'address' => $r['address'],
        'deletedAt' => $delAt, 'remainingDays' => $remain, 'updatedAt' => (int) $r['updated_at'],
      );
    }
    json_out(array('ok' => true, 'trash' => $list, 'retentionDays' => $days));
    break;
  }

  case 'trash_purge': { // 期限切れの完全削除を今すぐ実行（動作確認・手動実行用）
    require_auth($pdo);
    $n = purge_expired($pdo, $cfg);
    json_out(array('ok' => true, 'purged' => $n, 'retentionDays' => trash_retention_days($cfg)));
    break;
  }

  case 'photo': { // 写真アップロード（multipart）
    $user = require_auth($pdo);
    if ($method !== 'POST') fail('POSTで送信してください', 405);
    if (!isset($_FILES['file'])) fail('ファイルがありません');
    $projectUid = isset($_POST['projectUid']) ? preg_replace('/[^A-Za-z0-9_\-]/', '', $_POST['projectUid']) : '';
    $photoUid   = isset($_POST['photoUid']) ? preg_replace('/[^A-Za-z0-9_\-]/', '', $_POST['photoUid']) : '';
    if ($projectUid === '' || $photoUid === '') fail('projectUid/photoUidが必要です');
    $f = $_FILES['file'];
    if ($f['error'] !== UPLOAD_ERR_OK) fail('アップロードに失敗しました');
    if ($f['size'] > $cfg['max_upload_bytes']) fail('画像サイズが大きすぎます');
    $info = @getimagesize($f['tmp_name']);
    if ($info === false) fail('画像ファイルではありません');

    $dir = rtrim($cfg['upload_dir'], '/') . '/' . $user['id'] . '/' . $projectUid;
    if (!is_dir($dir)) @mkdir($dir, 0775, true);
    $filename = $photoUid . '.jpg';
    $dest = $dir . '/' . $filename;
    if (!move_uploaded_file($f['tmp_name'], $dest)) fail('保存に失敗しました', 500);
    $url = rtrim($cfg['upload_base_url'], '/') . '/' . $user['id'] . '/' . $projectUid . '/' . $filename;

    // photos メタ upsert
    $ex = $pdo->prepare('SELECT id FROM photos WHERE project_uid=? AND photo_uid=? LIMIT 1');
    $ex->execute(array($projectUid, $photoUid));
    if (!$ex->fetch()) {
      $pdo->prepare('INSERT INTO photos (user_id, project_uid, photo_uid, filename, url, created_at) VALUES (?,?,?,?,?,?)')
          ->execute(array($user['id'], $projectUid, $photoUid, $filename, $url, now_ms()));
    }
    json_out(array('ok' => true, 'url' => $url));
    break;
  }

  case 'photo_original': {
    require_auth($pdo);
    if ($method !== 'POST' && $method !== 'GET') fail('利用できないメソッドです', 405);
    $params = $method === 'POST' ? $_POST : $_GET;
    $projectUid = isset($params['projectUid']) ? $params['projectUid'] : '';
    $photoUid = isset($params['photoUid']) ? $params['photoUid'] : '';
    if (!is_string($projectUid) || !preg_match('/\Aprj_[A-Za-z0-9_-]{1,80}\z/', $projectUid)
        || !is_string($photoUid) || !preg_match('/\Aph_[A-Za-z0-9_-]{1,80}\z/', $photoUid)) {
      fail('物件または写真のIDが不正です');
    }
    $dir = original_photo_root($cfg) . '/' . $projectUid;
    $path = $dir . '/' . $photoUid . '.bin';
    if ($method === 'GET') {
      $query = $pdo->prepare('SELECT id FROM projects WHERE project_uid = ? AND deleted = 0 LIMIT 1');
      $query->execute(array($projectUid));
      if (!$query->fetch() || !is_file($path)) fail('元写真が見つかりません', 404);
      header('Content-Type: application/octet-stream');
      header('Content-Length: ' . filesize($path));
      header('Content-Disposition: attachment');
      header('Cache-Control: private, no-store');
      header('X-Content-Type-Options: nosniff');
      readfile($path);
      exit;
    }
    if (!isset($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
      fail('元写真を受信できませんでした');
    }
    $file = $_FILES['file'];
    $limit = isset($cfg['max_original_photo_bytes']) ? $cfg['max_original_photo_bytes'] : 32 * 1024 * 1024;
    if ($file['size'] > $limit) fail('元写真がサーバーの容量上限を超えています', 413);
    $mime = (new finfo(FILEINFO_MIME_TYPE))->file($file['tmp_name']);
    $allowed = array('image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif',
                     'image/heic-sequence', 'image/heif-sequence', 'image/gif', 'image/tiff', 'image/bmp', 'image/x-ms-bmp');
    if (!in_array($mime, $allowed, true)) fail('この形式の元写真は同期できません', 415);
    if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) fail('保存先を作成できません', 500);
    // 同じ写真IDへの再送は許可し、別のデータによる書き換えを防ぐ。
    $staged = $dir . '/.incoming-' . random_token();
    if (!move_uploaded_file($file['tmp_name'], $staged)) fail('元写真を保存できませんでした', 500);
    chmod($staged, 0600);
    $stored = @link($staged, $path);
    $unchanged = !$stored && is_file($path) && hash_file('sha256', $path) === hash_file('sha256', $staged);
    unlink($staged);
    if (!$stored && !$unchanged) {
      if (is_file($path)) fail('同じIDに異なる元写真が保存されています', 409);
      fail('元写真を保存できませんでした', 500);
    }
    json_out(array('ok' => true));
    break;
  }

  case 'photo_source': {
    require_auth($pdo);
    if ($method !== 'GET') fail('利用できないメソッドです', 405);
    $uid = $_GET['projectUid'] ?? '';
    $photo = $_GET['photoUid'] ?? '';
    if (!measurement_valid_id($uid, '/\Aprj_[A-Za-z0-9_-]{1,80}\z/') ||
        !measurement_valid_id($photo, '/\Aph_[A-Za-z0-9_-]{1,80}\z/')) fail('写真のIDが不正です');
    $st = $pdo->prepare('SELECT f.user_id, f.filename FROM photos f JOIN projects p ON p.project_uid=f.project_uid
      WHERE f.project_uid=? AND f.photo_uid=? AND p.deleted=0 LIMIT 1');
    $st->execute([$uid, $photo]);
    $file = $st->fetch();
    if (!$file) fail('写真が見つかりません', 404);
    $path = rtrim($cfg['upload_dir'], '/') . '/' . (int) $file['user_id'] . '/' . $uid . '/' . basename($file['filename']);
    if (!is_file($path)) fail('写真が見つかりません', 404);
    header('Content-Type: image/jpeg');
    header('Cache-Control: private, no-store');
    header('X-Content-Type-Options: nosniff');
    readfile($path);
    exit;
  }

  case 'notion_cases':
    require_auth($pdo);
    if ($method !== 'GET') fail('利用できないメソッドです', 405);
    search_notion_cases($cfg);
    break;

  case 'measurement_image':
    require_auth($pdo);
    if ($method !== 'POST') fail('利用できないメソッドです', 405);
    store_measurement_image($cfg);
    break;

  case 'measurement_status':
    require_auth($pdo);
    measurement_export_status($pdo, $cfg);
    break;

  case 'measurement_work':
  case 'measurement_download':
  case 'measurement_report':
    require_measurement_worker($cfg);
    if ($action === 'measurement_work' && $method === 'POST') claim_measurement_export($pdo);
    if ($action === 'measurement_download' && $method === 'GET') get_measurement_image($pdo, $cfg);
    if ($action === 'measurement_report' && $method === 'POST') report_measurement_export($pdo);
    fail('利用できないメソッドです', 405);
    break;

  case 'diag': { // 診断用：実際にどのDB・どのファイルで動いているかを特定する（setup_key必須）
    $setupKey = isset($cfg['setup_key']) ? (string) $cfg['setup_key'] : '';
    $provided = isset($_GET['key']) ? (string) $_GET['key'] : '';
    if ($setupKey === '' || !hash_equals($setupKey, $provided)) {
      fail('診断は無効です（config.php の setup_key を設定し、?key= に同じ値を付けてください）', 403);
    }
    $d = $cfg['db'];
    $out = array(
      'ok' => true,
      'running_file'  => __FILE__,                       // 実行中の api.php の実パス（どのコピーかを判別）
      'config_mtime'  => date('Y-m-d H:i:s', @filemtime(__DIR__ . '/config.php')), // 読み込んだconfigの更新時刻
      'config_driver' => $d['driver'],
      'config_db_name'     => isset($d['name']) ? $d['name'] : null,
      'config_db_name_hex' => isset($d['name']) ? bin2hex($d['name']) : null,   // 全角・不可視文字の検出用
      'config_db_host'     => isset($d['host']) ? $d['host'] : null,
    );
    if ($d['driver'] === 'sqlite') {
      $out['sqlite_path']   = $d['sqlite_path'];
      $out['sqlite_exists'] = file_exists($d['sqlite_path']);
      try {
        $tables = array();
        foreach ($pdo->query("SELECT name FROM sqlite_master WHERE type='table'") as $r) { $tables[] = $r['name']; }
        $out['tables'] = $tables;
      } catch (Exception $e) { $out['tables'] = 'エラー: ' . $e->getMessage(); }
    } else {
      try { $out['connected_database'] = $pdo->query('SELECT DATABASE()')->fetchColumn(); } catch (Exception $e) { $out['connected_database'] = 'エラー'; }
      try { $out['connected_database_hex'] = bin2hex($out['connected_database']); } catch (Exception $e) {}
      try { $out['mysql_version'] = $pdo->query('SELECT VERSION()')->fetchColumn(); } catch (Exception $e) {}
      try {
        $tables = array();
        foreach ($pdo->query('SHOW TABLES') as $r) { $vals = array_values($r); $tables[] = $vals[0]; }
        $out['tables'] = $tables;
      } catch (Exception $e) { $out['tables'] = 'エラー: ' . $e->getMessage(); }
    }
    // users の中身（パスワードハッシュは返さない）
    try {
      $rows = $pdo->query('SELECT id, username, created_at FROM users')->fetchAll();
      foreach ($rows as $i => $r) {
        $rows[$i]['created_at_readable'] = date('Y-m-d H:i:s', (int) ($r['created_at'] / 1000)) . '（サーバー時刻）';
      }
      $out['users'] = $rows;
    } catch (Exception $e) { $out['users'] = 'users表なし'; }
    json_out($out);
    break;
  }

  default:
    fail('不明なアクションです: ' . $action, 404);
}

function issue_token($pdo, $userId, $cfg) {
  $token = random_token();
  $exp = now_ms() + ($cfg['token_ttl_days'] * 86400 * 1000);
  $pdo->prepare('INSERT INTO auth_tokens (user_id, token_hash, expires_at, created_at) VALUES (?,?,?,?)')
      ->execute(array($userId, token_hash($token), $exp, now_ms()));
  return $token;
}

<?php
/* CLI専用。Xserverのcronから実行し、Driveへ保存する。 */
if (PHP_SAPI !== 'cli') {
  http_response_code(404);
  exit;
}

require __DIR__ . '/lib.php';
require __DIR__ . '/db.php';
require __DIR__ . '/measurement-export.php';
require __DIR__ . '/drive-api.php';
require __DIR__ . '/drive-export.php';

try {
  $cfg = require __DIR__ . '/config.php';
  if (!measurement_drive_configured($cfg)) {
    fwrite(STDERR, "Drive連携の設定がありません。\n");
    exit(1);
  }
  $lockDir = original_photo_root($cfg);
  if (!is_dir($lockDir) && !@mkdir($lockDir, 0700, true) && !is_dir($lockDir)) {
    throw new RuntimeException('採寸の保管先を作成できません');
  }
  $lock = fopen($lockDir . '/.drive-worker.lock', 'c');
  if (!$lock) throw new RuntimeException('連携の実行ロックを開けません');
  if (!flock($lock, LOCK_EX | LOCK_NB)) exit(0);
  $result = run_measurement_drive(db_connect($cfg), $cfg, new GenchiDriveApi($cfg['measurement_drive']));
  if ($result['saved'] || $result['pending']) {
    fwrite(STDOUT, 'Drive保存 ' . $result['saved'] . '件、再確認・再試行 ' . $result['pending'] . "件\n");
  }
} catch (Throwable $e) {
  fwrite(STDERR, "採寸画像のDrive処理でエラーが発生しました。設定と連携状態を確認してください。\n");
  exit(1);
}

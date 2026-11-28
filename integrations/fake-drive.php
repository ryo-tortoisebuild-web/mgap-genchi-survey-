<?php
/* CLI fixture for the Drive transport. All OAuth and Drive requests stay in memory. */
$directory = $argv[1];
$stateFile = $argv[2];
foreach (['lib', 'db', 'measurement-export', 'drive-api', 'drive-export'] as $file) require $directory . '/' . $file . '.php';
$cfg = require $directory . '/config.php';
$state = json_decode(file_get_contents($stateFile), true, 512, JSON_THROW_ON_ERROR);
$transport = function ($method, $url, $headers, $body) use (&$state) {
  $urlParts = parse_url($url);
  parse_str($urlParts['query'] ?? '', $query);
  $path = $urlParts['path'];
  if ($urlParts['host'] === 'oauth2.googleapis.com') {
    parse_str($body, $request);
    if ($method !== 'POST' || $path !== '/token' || ($request['grant_type'] ?? '') !== 'refresh_token') {
      throw new RuntimeException('Unexpected token request');
    }
    return [200, ['access_token' => 'test-drive-access-token', 'scope' => $state['scope'] ?? GenchiDriveApi::PROJECT_TREE_SCOPE]];
  }
  if ($urlParts['host'] !== 'www.googleapis.com' || !in_array('Authorization: Bearer test-drive-access-token', $headers, true)) {
    throw new RuntimeException('Unexpected host or missing Drive credential');
  }
  if ($method === 'GET' && $path === '/drive/v3/about') {
    return [200, ['user' => ['emailAddress' => $state['accountEmail'] ?? 'integration@example.test']]];
  }
  $state['fileRequests'] = ($state['fileRequests'] ?? 0) + 1;
  if ($method === 'GET' && $path === '/drive/v3/files/generateIds') {
    return [200, ['ids' => ['reserved_' . ++$state['sequence']]]];
  }
  if ($method === 'GET' && $path === '/drive/v3/files') {
    if (!preg_match("/^'([A-Za-z0-9_-]+)' in parents and trashed = false and mimeType = '[^']+' and name = '(.*)'$/s",
        $query['q'] ?? '', $matches)) throw new RuntimeException('Unexpected folder query');
    $name = str_replace(["\\'", "\\\\"], ["'", "\\"], $matches[2]);
    return [200, ['files' => array_values(array_filter($state['files'], function ($folder) use ($matches, $name) {
      return ($folder['name'] ?? '') === $name && $folder['mimeType'] === GenchiDriveApi::FOLDER &&
        in_array($matches[1], $folder['parents'], true) && empty($folder['trashed']);
    }))]];
  }
  if ($method === 'GET' && str_starts_with($path, '/drive/v3/files/')) {
    $file = $state['files'][basename($path)] ?? null;
    return [$file ? 200 : 404, $file];
  }
  if ($method === 'POST' && $path === '/drive/v3/files') {
    $folder = json_decode($body, true, 512, JSON_THROW_ON_ERROR);
    if (isset($state['files'][$folder['id']])) return [409, null];
    $state['files'][$folder['id']] = $folder;
    if (($state['raceName'] ?? '') === $folder['name']) {
      $other = array_replace($folder, ['id' => 'concurrent_' . ++$state['sequence']]);
      $state['files'][$other['id']] = $other;
      unset($state['raceName']);
    }
    if (($state['loseFolderResponse'] ?? '') === $folder['name']) {
      unset($state['loseFolderResponse']);
      return [503, null];
    }
    return [200, $folder];
  }
  if ($method === 'POST' && $path === '/upload/drive/v3/files' && $query['uploadType'] === 'multipart') {
    $boundary = null;
    foreach ($headers as $header) {
      if (str_starts_with($header, 'Content-Type: multipart/related; boundary=')) {
        $boundary = substr($header, strlen('Content-Type: multipart/related; boundary='));
      }
    }
    if (!$boundary) throw new RuntimeException('Missing multipart boundary');
    $parts = explode('--' . $boundary, $body);
    $file = json_decode(explode("\r\n\r\n", $parts[1], 2)[1], true, 512, JSON_THROW_ON_ERROR);
    if (isset($state['files'][$file['id']])) return [409, null];
    $file['bytes'] = base64_encode(substr(explode("\r\n\r\n", $parts[2], 2)[1], 0, -2));
    $state['files'][$file['id']] = $file;
    if (!empty($state['loseImageResponse'])) {
      unset($state['loseImageResponse']);
      return [503, null];
    }
    return [200, $file];
  }
  if ($method === 'PATCH' && str_starts_with($path, '/upload/drive/v3/files/') && $query['uploadType'] === 'media') {
    $id = basename($path);
    if (!isset($state['files'][$id])) return [404, null];
    $state['files'][$id]['bytes'] = base64_encode($body);
    return [200, $state['files'][$id]];
  }
  throw new RuntimeException('Unsupported fixture request');
};
try {
  $result = run_measurement_drive(db_connect($cfg), $cfg, new GenchiDriveApi($cfg['measurement_drive'], $transport));
  echo json_encode($result, JSON_THROW_ON_ERROR);
} finally {
  file_put_contents($stateFile, json_encode($state, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR));
}

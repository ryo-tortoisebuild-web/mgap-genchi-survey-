<?php
/* Google Drive API用。認証情報とHTTPの応答本文はログに出さない。 */

final class GenchiDriveHttpException extends RuntimeException {}
final class GenchiDriveConfigurationException extends RuntimeException {}

function genchi_drive_http($method, $url, $headers, $body) {
  $handle = curl_init($url);
  curl_setopt_array($handle, [
    CURLOPT_CUSTOMREQUEST => $method,
    CURLOPT_HTTPHEADER => $headers,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_CONNECTTIMEOUT => 5,
    CURLOPT_TIMEOUT => 24,
    CURLOPT_FOLLOWLOCATION => false,
  ]);
  if ($body !== null) curl_setopt($handle, CURLOPT_POSTFIELDS, $body);
  $response = curl_exec($handle);
  $status = curl_getinfo($handle, CURLINFO_HTTP_CODE);
  return [$status, is_string($response) ? json_decode($response, true) : null];
}

final class GenchiDriveApi {
  public const FOLDER = 'application/vnd.google-apps.folder';
  public const PROJECT_TREE_SCOPE = 'https://www.googleapis.com/auth/drive';
  private const API = 'https://www.googleapis.com/drive/v3/';
  private const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/';
  private const FIELDS = 'id,name,mimeType,parents,trashed,driveId,appProperties';
  private $config;
  private $request;
  private $accessToken = '';
  private $requireProjectTreeScope = false;

  public function __construct($config, $request = 'genchi_drive_http') {
    $this->config = $config;
    $this->request = $request;
  }

  public function verifyProjectTreeAccount($email) {
    if (!is_string($email) || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
      throw new GenchiDriveConfigurationException('Drive連携アカウントが未設定です');
    }
    if (!$this->requireProjectTreeScope) {
      $this->requireProjectTreeScope = true;
      $this->accessToken = '';
    }
    $about = $this->call('GET', self::API . 'about', ['fields' => 'user(emailAddress)']);
    $connectedEmail = $about['user']['emailAddress'] ?? '';
    if (!is_string($connectedEmail) || strcasecmp($email, $connectedEmail) !== 0) {
      throw new GenchiDriveConfigurationException('Drive連携アカウントが一致しません');
    }
  }

  private function token() {
    if ($this->accessToken !== '') return $this->accessToken;
    [$status, $data] = ($this->request)('POST', 'https://oauth2.googleapis.com/token',
      ['Content-Type: application/x-www-form-urlencoded'], http_build_query([
        'grant_type' => 'refresh_token',
        'client_id' => $this->config['client_id'],
        'client_secret' => $this->config['client_secret'],
        'refresh_token' => $this->config['refresh_token'],
      ]));
    if ($status !== 200 || !is_string($data['access_token'] ?? null) || $data['access_token'] === '') {
      throw new GenchiDriveHttpException('Drive認証に失敗しました', $status);
    }
    if ($this->requireProjectTreeScope) {
      $scopes = preg_split('/\s+/', trim((string) ($data['scope'] ?? '')));
      if (!in_array(self::PROJECT_TREE_SCOPE, $scopes, true)) {
        throw new GenchiDriveConfigurationException('案件フォルダを検索できるDrive権限がありません');
      }
    }
    return $this->accessToken = $data['access_token'];
  }

  private function call($method, $url, $options = [], $body = null, $contentType = 'application/json', $allowed = []) {
    if ($options) $url .= '?' . http_build_query($options, '', '&', PHP_QUERY_RFC3986);
    $send = function () use ($method, $url, $body, $contentType) {
      return ($this->request)($method, $url, ['Authorization: Bearer ' . $this->token(), 'Content-Type: ' . $contentType], $body);
    };
    [$status, $data] = $send();
    if ($status === 401) {
      $this->accessToken = '';
      [$status, $data] = $send();
    }
    if (in_array($status, $allowed, true)) return null;
    if ($status < 200 || $status >= 300 || !is_array($data)) {
      throw new GenchiDriveHttpException('Driveの操作を完了できませんでした', $status);
    }
    return $data;
  }

  public function get($id) {
    return $this->call('GET', self::API . 'files/' . rawurlencode($id),
      ['fields' => self::FIELDS, 'supportsAllDrives' => 'true'], null, 'application/json', [404]);
  }

  public function folders($parentId, $name, $sharedDriveId) {
    $escape = function ($value) { return str_replace(["\\", "'"], ["\\\\", "\\'"], $value); };
    $query = [
      'q' => "'" . $escape($parentId) . "' in parents and trashed = false and mimeType = '" . self::FOLDER .
        "' and name = '" . $escape($name) . "'",
      'fields' => 'nextPageToken,incompleteSearch,files(' . self::FIELDS . ')',
      'pageSize' => 100,
      'supportsAllDrives' => 'true',
      'includeItemsFromAllDrives' => 'true',
    ];
    if ($sharedDriveId) {
      $query['corpora'] = 'drive';
      $query['driveId'] = $sharedDriveId;
    }
    $folders = [];
    do {
      $page = $this->call('GET', self::API . 'files', $query);
      if (!empty($page['incompleteSearch']) || !is_array($page['files'] ?? null)) {
        throw new GenchiDriveHttpException('Driveフォルダの検索をやり直してください');
      }
      foreach ($page['files'] as $folder) {
        $folders[] = $folder;
        if (count($folders) > 1) return $folders;
      }
      $query['pageToken'] = $page['nextPageToken'] ?? '';
    } while ($query['pageToken'] !== '');
    return $folders;
  }

  public function generateId() {
    $result = $this->call('GET', self::API . 'files/generateIds', ['count' => 1, 'space' => 'drive']);
    $id = $result['ids'][0] ?? '';
    if (!measurement_valid_id($id, '/\A[A-Za-z0-9_-]{1,128}\z/')) throw new GenchiDriveHttpException('DriveのIDを取得できませんでした');
    return $id;
  }

  public function createFolder($id, $parentId, $name) {
    $body = json_encode(['id' => $id, 'name' => $name, 'mimeType' => self::FOLDER, 'parents' => [$parentId]],
      JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    return $this->call('POST', self::API . 'files', ['fields' => self::FIELDS, 'supportsAllDrives' => 'true'],
      $body, 'application/json', [409]) ?? $this->get($id);
  }

  public function createImage($id, $parentId, $name, $key, $bytes) {
    $boundary = 'genchi_' . bin2hex(random_bytes(12));
    $metadata = json_encode(['id' => $id, 'name' => $name, 'mimeType' => 'image/jpeg', 'parents' => [$parentId],
      'appProperties' => ['genchiMeasurement' => $key]], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
    $body = "--$boundary\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" . $metadata .
      "\r\n--$boundary\r\nContent-Type: image/jpeg\r\n\r\n" . $bytes . "\r\n--$boundary--\r\n";
    return $this->call('POST', self::UPLOAD . 'files',
      ['uploadType' => 'multipart', 'fields' => self::FIELDS, 'supportsAllDrives' => 'true'],
      $body, 'multipart/related; boundary=' . $boundary, [409]);
  }

  public function updateImage($id, $bytes) {
    return $this->call('PATCH', self::UPLOAD . 'files/' . rawurlencode($id),
      ['uploadType' => 'media', 'fields' => self::FIELDS, 'supportsAllDrives' => 'true'], $bytes, 'image/jpeg');
  }
}

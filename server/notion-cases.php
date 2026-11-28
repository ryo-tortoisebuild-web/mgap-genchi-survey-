<?php
/* Notion の案件マスターを読み取り専用で検索する。認証情報はサーバーに置く。 */

function notion_case_payload($case) {
  if (!is_array($case)) return null;
  $id = $case['notionPageId'] ?? '';
  if (!is_string($id) || !preg_match('/\A[a-f0-9]{32}\z/', $id)) return null;
  $payload = ['notionPageId' => $id];
  foreach (['title', 'client', 'workType', 'address'] as $field) {
    $value = $case[$field] ?? '';
    if (!is_string($value) || strlen($value) > 1800) return null;
    $payload[$field] = $value;
  }
  return $payload['title'] !== '' ? $payload : null;
}

function notion_case_signature($cfg, $payload) {
  return hash_hmac('sha256', json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR),
    measurement_case_key($cfg));
}

function verify_notion_case($cfg, $case) {
  $payload = notion_case_payload($case);
  $signature = $case['signature'] ?? '';
  if (!$payload || !measurement_case_key($cfg) || !is_string($signature)) return null;
  return hash_equals(notion_case_signature($cfg, $payload), $signature) ? $payload : null;
}

function notion_case_text($properties, $key, $type) {
  return trim(implode('', array_column($properties[$key][$type] ?? [], 'plain_text')));
}

function notion_case_from_page($page) {
  if (($page['object'] ?? '') !== 'page' || !empty($page['archived']) || !empty($page['in_trash'])) return null;
  $props = $page['properties'] ?? [];
  return notion_case_payload([
    'notionPageId' => str_replace('-', '', strtolower($page['id'] ?? '')),
    'title' => notion_case_text($props, 'タイトル', 'title'),
    'client' => notion_case_text($props, '取引先名', 'rich_text'),
    'workType' => notion_case_text($props, '施工内容', 'rich_text'),
    'address' => notion_case_text($props, '住所', 'rich_text'),
  ]);
}

function notion_cases_request($token, $path, $request = []) {
  $properties = ['タイトル', '取引先名', '施工内容', '住所'];
  $params = implode('&', array_map(function ($name) { return 'filter_properties=' . rawurlencode($name); }, $properties));
  $ch = curl_init('https://api.notion.com/v1' . $path . '?' . $params);
  curl_setopt_array($ch, $request + [
    CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . $token, 'Notion-Version: 2026-03-11', 'Content-Type: application/json'],
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_CONNECTTIMEOUT => 4,
    CURLOPT_TIMEOUT => 8,
  ]);
  $response = curl_exec($ch);
  $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
  $data = is_string($response) ? json_decode($response, true) : null;
  if ($status !== 200 || !is_array($data)) fail('Notion案件を取得できません。接続設定を確認してください', 502);
  return $data;
}

function search_notion_cases($cfg) {
  header('Cache-Control: private, no-store');
  $config = $cfg['notion_cases'] ?? [];
  $dataSource = $config['data_source_id'] ?? '';
  $token = $config['token'] ?? '';
  $pilot = measurement_pilot_cases($cfg);
  if (!$token || !measurement_case_key($cfg) || $pilot === false ||
      (!$pilot && !measurement_valid_id($dataSource, '/\A[a-f0-9-]{32,36}\z/i'))) {
    fail('Notion案件検索が未設定です', 503);
  }
  $query = $_GET['q'] ?? '';
  if (!is_string($query) || strlen($query) > 180 || trim($query) === '') fail('物件名・部屋番号を入力してください');
  $query = trim($query);
  $pages = [];
  $more = false;
  if ($pilot) {
    foreach (array_keys($pilot) as $id) {
      $page = preg_replace('/^(.{8})(.{4})(.{4})(.{4})(.{12})$/', '$1-$2-$3-$4-$5', $id);
      $pages[] = notion_cases_request($token, '/pages/' . $page);
    }
  } else {
    $data = notion_cases_request($token, '/data_sources/' . $dataSource . '/query', [CURLOPT_POST => true,
      CURLOPT_POSTFIELDS => json_encode(['page_size' => 25, 'result_type' => 'page',
        'filter' => ['property' => 'タイトル', 'title' => ['contains' => $query]]], JSON_UNESCAPED_UNICODE)]);
    if (!is_array($data['results'] ?? null)) fail('Notion案件を取得できません。接続設定を確認してください', 502);
    $pages = $data['results'];
    $more = !empty($data['has_more']);
  }
  $cases = [];
  foreach ($pages as $page) {
    $case = notion_case_from_page($page);
    if (!$case) continue;
    if ($pilot && (!isset($pilot[$case['notionPageId']]) ||
        mb_stripos($case['title'], $query, 0, 'UTF-8') === false)) continue;
    $cases[] = $case + ['signature' => notion_case_signature($cfg, $case)];
  }
  json_out(['ok' => true, 'cases' => $cases, 'more' => $more]);
}

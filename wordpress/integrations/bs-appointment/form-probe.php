<?php
declare(strict_types=1);
defined('ABSPATH') || exit;

function bs_appointment_form_probe(array $clinic): void
{
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'OPTIONS' || !isset($_SERVER['HTTP_X_CC_FORM_PROBE'])) {
        return;
    }

    $encoded = (string) $_SERVER['HTTP_X_CC_FORM_PROBE'];
    $signature = (string) ($_SERVER['HTTP_X_CC_FORM_PROBE_SIGNATURE'] ?? '');
    if (!preg_match('/^[A-Za-z0-9_-]{1,2048}$/D', $encoded) || !preg_match('/^[a-f0-9]{64}$/D', $signature)) {
        wp_send_json(['error' => 'ccw_form_probe_invalid'], 400);
    }

    $destination = bs_appointment_destination($clinic);
    if (!$destination || !hash_equals(hash_hmac('sha256', 'clinicaclick-form-probe:' . $encoded, $destination['key']), $signature)) {
        wp_send_json(['error' => 'ccw_form_probe_unauthorized'], 403);
    }

    $decoded = base64_decode(strtr($encoded, '-_', '+/'), true);
    $claim = $decoded === false ? null : json_decode($decoded, true, 8);
    $interest = $claim['interest'] ?? '';
    $nonce = $claim['nonce'] ?? null;
    $issued = $claim['issued_at'] ?? null;
    if (!is_array($claim) || ($claim['version'] ?? null) !== 1 || !is_int($issued) || abs(time() - $issued) > 120
        || !is_string($nonce) || !preg_match('/^[a-f0-9]{32}$/D', $nonce)
        || ($claim['server_form_id'] ?? null) !== 'bs-pedir-cita' || ($claim['url'] ?? null) !== home_url('/pedir-cita/')
        || !is_string($interest) || array_diff(array_keys($claim), ['version', 'issued_at', 'nonce', 'url', 'server_form_id', 'interest'])) {
        wp_send_json(['error' => 'ccw_form_probe_invalid'], 400);
    }

    // This path shares form validation and serialization with POST. It never uses the transport.
    [$fields, $phone, $errors] = bs_appointment_validate_fields([
        'full_name' => 'Prueba técnica',
        'phone' => '+12025550123',
        'email' => 'form-probe@example.invalid',
        'interest' => $interest,
        'privacy' => '1',
    ], $clinic);
    $fields['phone'] = $phone;
    $body = $errors ? false : bs_appointment_body($clinic, $fields, wp_generate_uuid4());
    if (!is_string($body)) {
        wp_send_json(['error' => 'ccw_form_probe_invalid'], 422);
    }
    $proof = rtrim(strtr(base64_encode($body), '+/', '-_'), '=');
    wp_send_json([
        'version' => 1,
        'nonce' => $nonce,
        'body' => $proof,
        'signature' => hash_hmac('sha256', 'clinicaclick-form-proof:' . $nonce . ':' . $proof, $destination['key']),
        'intake_signature' => bs_appointment_sign_body($body, $destination['key']),
    ], 200);
}

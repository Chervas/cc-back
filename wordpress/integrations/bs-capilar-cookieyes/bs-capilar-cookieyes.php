<?php
/**
 * Plugin Name: BS Capilar · CookieYes y Consent Mode
 */
declare(strict_types=1);
defined('ABSPATH') || exit;

add_action('wp_head', static function (): void {
    if (strtolower((string) parse_url(home_url('/'), PHP_URL_HOST)) !== 'bscapilar.es'
        || !function_exists('cky_is_legacy') || !cky_is_legacy() || !class_exists('CCW_Config')
        || (function_exists('bs_appointment_is_page') && bs_appointment_is_page())) {
        return;
    }

    $measurement = CCW_Config::runtime_configuration()['measurement'] ?? [];
    if (empty($measurement['enabled']) || empty($measurement['consent_mode_enabled'])
        || ($measurement['consent_provider'] ?? '') !== 'external_cmp'
        || ($measurement['scope_type'] ?? '') !== 'clinic' || (int) ($measurement['scope_id'] ?? 0) !== 66
        || CCW_Config::api_base() !== 'https://crm.clinicaclick.com') {
        return;
    }

    $script = __DIR__ . '/bs-diciembre-campanas/privacy.js';
    if (!is_readable($script)) {
        return;
    }

    require_once __DIR__ . '/bs-diciembre-campanas/cookieyes-default.php';
    $source = set_url_scheme(content_url('/mu-plugins/bs-diciembre-campanas/privacy.js?v=' . filemtime($script)), 'https');
    echo bs_capilar_cookieyes_default_markup() . "\n";
    echo '<script src="' . esc_url($source) . '" data-bs-cmp="cookieyes" data-bs-consent-only="site"></script>' . "\n";
}, -1000);

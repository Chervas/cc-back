<?php
require __DIR__ . '/bootstrap.php';

$installation = '37b7858a-4819-4e19-837f-bee4598f5945';
update_option(CCW_Config::OPTION_INSTALLATION_ID, $installation, false);
update_option(CCW_Config::OPTION_API_BASE, 'https://api.example.test', false);
$measurement = array('enabled' => true, 'consent_mode_enabled' => true, 'consent_provider' => 'clinicaclick',
    'scope_type' => 'clinic', 'scope_id' => 72);
$configure = static function (array $config) use ($installation) {
    CCW_Config::set_runtime_configuration(array('installation_id' => $installation, 'measurement' => $config));
};
$configure($measurement);
$grant = array('ad_user_data' => 'granted', 'ad_personalization' => 'denied',
    'disclosure_version' => 'google_ads_user_data_marketing_v6',
    'disclosure_sha256' => '970dd3ef92cd5018d8274d08a0ada8cca5f0fce5d5dfa95b37d408f2798d1b1b');
$context = array('version' => 1, 'marketing' => true, 'google_ads_consent' => $grant);
$prepare = static function (array $value, int $clinic = 72): array {
    return CCW_Intake_Bridge::signed_form_google_consent($value, 'clinic', $clinic);
};
$expected = array('ad_user_data' => 'granted', 'ad_personalization' => 'denied', 'google_ads_user_data' => 'granted',
    'google_ads_user_data_disclosure' => array('version' => $grant['disclosure_version'],
        'sha256' => $grant['disclosure_sha256'], 'status' => 'granted'));
ccw_test_assert($prepare($context) === $expected, 'explicit grant preserves measurement and personalization decisions');
ccw_test_assert($prepare($context, 66) === array(), 'another clinic cannot inherit the grant');
ccw_test_assert($prepare(array_replace($context, array('marketing' => false))) === array(), 'withdrawal wins');
ccw_test_assert($prepare($context + array('external_cmp' => 'cookieyes')) === array(), 'external consent does not adopt the first-party disclosure');
ccw_test_assert($prepare(array_replace($context, array('google_ads_consent' => array_replace($grant,
    array('disclosure_version' => 'google_ads_user_data_marketing_v5'))))) === array(), 'outdated disclosure stays denied');
ccw_test_assert($prepare(array_replace($context, array('google_ads_consent' => array_replace($grant,
    array('ad_personalization' => true))))) === array(), 'malformed consent stays denied');
$configure(array_replace($measurement, array('consent_provider' => 'external_cmp')));
ccw_test_assert($prepare($context) === array(), 'the signed installation must use the first-party notice');
echo "signed form Google consent: ok\n";

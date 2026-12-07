<?php
declare(strict_types=1);
defined('ABSPATH') || exit;

function bs_capilar_cookieyes_default_markup(): string
{
    return <<<'HTML'
<script id="bs-capilar-cookieyes-default">
(function (w) {
    if (w.BSCapilarConsentDefaultApplied) return;
    w.dataLayer = w.dataLayer || [];
    w.gtag = w.gtag || function () { w.dataLayer.push(arguments); };
    if (!w.ClinicaClickConsentBootstrap || !w.ClinicaClickConsentBootstrap.defaultDeniedApplied) {
        w.gtag('consent', 'default', {
            ad_storage: 'denied', analytics_storage: 'denied',
            ad_user_data: 'denied', ad_personalization: 'denied'
        });
    }
    w.BSCapilarConsentDefaultApplied = true;
})(window);
</script>
HTML;
}

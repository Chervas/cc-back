'use strict';

const axios = require('axios');
const { resolveSafeHttpTarget } = require('./safeHttpTarget');
const { detectExternalCookieProviders } = require('./intake-cookie-notice');
const { detectLegacyJoinChat } = require('./intake-legacy-chat');
const { inspectSnippetRuntime } = require('./intake-snippet-runtime');
const { attribute: readDiagnosticAttribute, snippetTagsInHtml } = require('./intake-web-diagnostics');
const { canonicalizeIntakeDomain, cookieNoticeProviderMatches } = require('./intake-verification-attestation');

const normalizeDomain = (domain) => {
  if (!domain || typeof domain !== 'string') return null;
  const raw = domain.trim().toLowerCase();
  if (!raw) return null;
  if (raw === '*') return raw;
  if (raw.startsWith('*.')) {
    const root = canonicalizeIntakeDomain(raw.slice(2));
    return root ? `*.${root}` : null;
  }
  return canonicalizeIntakeDomain(raw) || null;
};
const stripWww = (host) => (host && host.startsWith('www.') ? host.slice(4) : host);
const isDomainAllowed = (allowlist, domain) => {
  // Sin allowlist configurada => permitido
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  const host = normalizeDomain(domain);
  if (!host) return false;

  for (const rawEntry of allowlist) {
    const entry = normalizeDomain(String(rawEntry || ''));
    if (!entry) continue;
    if (entry === '*') return true;

    // Soporte básico de wildcard "*.example.com" (equivale a cualquier subdominio, incluyendo "www")
    if (entry.startsWith('*.')) {
      const root = entry.slice(2);
      if (!root) continue;
      if (host === root || host.endsWith('.' + root)) return true;
      continue;
    }

    // Por defecto: "example.com" permite:
    // - example.com
    // - www.example.com
    // - cualquier subdominio (*.example.com)
    const root = stripWww(entry);
    if (host === entry || host === root || host === 'www.' + root) return true;
    if (host.endsWith('.' + root)) return true;
  }

  return false;
};
const truncateString = (value, limit) => String(value ?? '').trim().slice(0, limit) || null;

function createIntakeSiteInspection({ domain, record, recordConfig, allowlist, expectedAttr, expectedId, signal, beforeHtmlFetch }) {
  const recordFeatures = recordConfig.features && typeof recordConfig.features === 'object'
    && !Array.isArray(recordConfig.features)
    ? recordConfig.features
    : {};
  const configuredConsentEnabled = recordFeatures.consent_mode_enabled === true;
  const configuredConsentProvider = String(recordFeatures.consent_provider || '').trim().toLowerCase();
  const configuredExternalCmpProvider = String(recordFeatures.external_cmp_provider || '').trim().toLowerCase();

  const fetchSafeHtml = async (initialUrl, bypassCache, restrictHost, { sameOrigin, followRedirects = true } = {}) => {
    let currentUrl = initialUrl;
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      if (sameOrigin && new URL(currentUrl).origin !== sameOrigin) throw new Error('La redirección salió del origen de la página');
      const safeTarget = await resolveSafeHttpTarget(currentUrl);
      const host = normalizeDomain(safeTarget.hostname);
      if (!isDomainAllowed(allowlist, host) || (restrictHost && stripWww(host) !== stripWww(domain))) {
        safeTarget.httpAgent.destroy();
        safeTarget.httpsAgent.destroy();
        throw new Error('La redirección salió del dominio allowlisteado');
      }
      try {
        if (beforeHtmlFetch) await beforeHtmlFetch(safeTarget.url);
        const resp = await axios.get(safeTarget.url, {
          timeout: 8000,
          signal,
          maxRedirects: 0,
          maxContentLength: 2 * 1024 * 1024,
          maxBodyLength: 2 * 1024 * 1024,
          httpAgent: safeTarget.httpAgent,
          httpsAgent: safeTarget.httpsAgent,
          proxy: false,
          headers: {
            'User-Agent': 'ClinicaClick Snippet Verifier/1.0',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            ...(bypassCache ? {
              'Cache-Control': 'no-cache, no-store, max-age=0',
              'Pragma': 'no-cache'
            } : {})
          },
          validateStatus: (status) => status >= 200 && status < 400
        });
        if (resp.status >= 300 && resp.status < 400) {
          if (!followRedirects) throw new Error('La comprobación requiere la URL exacta');
          const location = String(resp.headers?.location || '').trim();
          if (!location || redirectCount === 5) {
            throw new Error('La web devolvió demasiadas redirecciones o una redirección inválida');
          }
          currentUrl = new URL(location, safeTarget.url).toString();
          continue;
        }
        if (typeof resp.data === 'string' && resp.data.length > 0) {
          return { html: resp.data, finalUrl: safeTarget.url, lastError: null };
        }
        throw new Error('La web no devolvió contenido HTML');
      } finally {
        safeTarget.httpAgent.destroy();
        safeTarget.httpsAgent.destroy();
      }
    }
    throw new Error('La web superó el límite de redirecciones');
  };

  const fetchFirstHtml = async (urls, bypassCache = false, restrictHost = false, { sameOrigin = null, followRedirects = true } = {}) => {
    let lastError = null;

    for (const url of urls) {
      try {
        return await fetchSafeHtml(url, bypassCache, restrictHost, { sameOrigin, followRedirects });
      } catch (e) {
        lastError = e;
      }
    }

    return { html: null, finalUrl: null, lastError };
  };

  const verifyConfiguredLegalPages = async (checkedUrl) => {
    const config = record?.config && typeof record.config === 'object' && !Array.isArray(record.config)
      ? record.config
      : {};
    const texts = config?.texts && typeof config.texts === 'object' && !Array.isArray(config.texts)
      ? config.texts
      : {};
    const definitions = {
      legal: texts.legal_url || texts.terms_url || null,
      cookies: texts.cookies_url || null,
      privacy: texts.privacy_url || null,
    };
    const baseUrl = checkedUrl || `https://${stripWww(domain)}/`;
    const pages = {};

    for (const [key, configuredValue] of Object.entries(definitions)) {
      const raw = String(configuredValue || '').trim();
      if (!raw) {
        pages[key] = { configured: false, reachable: false, url: null, reason: 'missing_url' };
        continue;
      }
      let absoluteUrl;
      try {
        absoluteUrl = new URL(raw, baseUrl).toString();
        const host = normalizeDomain(new URL(absoluteUrl).hostname);
        if (!host || !isDomainAllowed(allowlist, host)) {
          pages[key] = { configured: true, reachable: false, url: absoluteUrl, reason: 'domain_not_allowed' };
          continue;
        }
      } catch (_error) {
        pages[key] = { configured: true, reachable: false, url: raw, reason: 'invalid_url' };
        continue;
      }

      try {
        const fetched = await fetchSafeHtml(absoluteUrl, false);
        pages[key] = {
          configured: true,
          reachable: true,
          url: absoluteUrl,
          checked_url: fetched.finalUrl || absoluteUrl,
          reason: null,
        };
      } catch (error) {
        pages[key] = {
          configured: true,
          reachable: false,
          url: absoluteUrl,
          reason: error?.response?.status === 429 ? 'rate_limited' : 'unreachable',
          details: truncateString(error?.message || 'No se pudo abrir la URL', 255),
        };
      }
    }

    const values = Object.values(pages);
    return {
      legal_pages: pages,
      legal_urls_detected: values.every((page) => page.configured && page.reachable),
      missing_legal_urls: Object.entries(pages)
        .filter(([, page]) => !page.configured)
        .map(([key]) => key),
      unreachable_legal_urls: Object.entries(pages)
        .filter(([, page]) => page.configured && !page.reachable)
        .map(([key]) => key),
    };
  };

  const withCacheBust = (url) => {
    try {
      const u = new URL(url);
      u.searchParams.set('cc_cache_bust', Date.now().toString());
      return u.toString();
    } catch {
      return url;
    }
  };

  const isClinicaClickAssetHost = (src, checkedUrl) => {
    try {
      const url = new URL(src, checkedUrl || `https://${domain}/`);
      const host = normalizeDomain(url.hostname);
      return Boolean(
        host === 'clinicaclick.com' ||
        host.endsWith('.clinicaclick.com')
      );
    } catch {
      return false;
    }
  };

  const fetchSnippetScriptInfo = async (src, checkedUrl) => {
    if (!src || !isClinicaClickAssetHost(src, checkedUrl)) return null;
    try {
      let currentUrl = new URL(src, checkedUrl || `https://${domain}/`).toString();
      let body = '';
      let finalUrl = null;
      for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
        const safeTarget = await resolveSafeHttpTarget(currentUrl);
        if (!isClinicaClickAssetHost(safeTarget.url, safeTarget.url)) {
          throw new Error('El runtime redirigió fuera de los dominios de ClinicaClick');
        }
        try {
          const resp = await axios.get(safeTarget.url, {
            timeout: 5000,
            signal,
            maxRedirects: 0,
            maxContentLength: 512 * 1024,
            maxBodyLength: 512 * 1024,
            httpAgent: safeTarget.httpAgent,
            httpsAgent: safeTarget.httpsAgent,
            proxy: false,
            headers: {
              'User-Agent': 'ClinicaClick Snippet Verifier/1.0',
              'Accept': 'application/javascript,text/javascript,*/*;q=0.8',
              'Cache-Control': 'no-cache',
              'Pragma': 'no-cache',
            },
            validateStatus: (status) => status >= 200 && status < 400,
          });
          if (resp.status >= 300 && resp.status < 400) {
            const location = String(resp.headers?.location || '').trim();
            if (!location || redirectCount === 3) {
              throw new Error('El runtime devolvió demasiadas redirecciones o una redirección inválida');
            }
            currentUrl = new URL(location, safeTarget.url).toString();
            continue;
          }
          body = typeof resp.data === 'string' ? resp.data : '';
          finalUrl = safeTarget.url;
          break;
        } finally {
          safeTarget.httpAgent.destroy();
          safeTarget.httpsAgent.destroy();
        }
      }
      if (!body) return null;
      return { body, finalUrl: finalUrl || currentUrl };
    } catch (err) {
      console.warn('[intake] No se pudo inspeccionar runtime del snippet', src, err?.message || err);
      return null;
    }
  };

  const detectExternalCookieNotice = (htmlToCheck) => {
    const html = String(htmlToCheck || '');
    const providers = detectExternalCookieProviders(html);

    // Detect an actual default command in served HTML. WP Consent API merely
    // exposes a category API and is not proof that Google Consent Mode is
    // configured or that a default-denied command runs before advertising.
    const googleConsentModeDetected =
      /(?:\b|\.)gtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]/i.test(html);

    // JoinChat es el chat heredado que estamos sustituyendo por el runtime de
    // ClinicaClick. Informarlo en la misma verificacion permite migrar en dos
    // tiempos: instalar y verificar primero; desactivar JoinChat despues.
    const joinChatDetected = detectLegacyJoinChat(html);

    return {
      cookie_notice_detected: providers.length > 0,
      cookie_notice_provider: providers.join(', ') || null,
      cookie_notice_providers: providers,
      google_consent_mode_detected: googleConsentModeDetected,
      legacy_chat_detected: joinChatDetected,
      legacy_chat_provider: joinChatDetected ? 'JoinChat' : null,
    };
  };

  const getSnippetRuntimeInfo = async (tags, checkedUrl) => {
    return inspectSnippetRuntime({
      tags,
      checkedUrl,
      fetchScript: fetchSnippetScriptInfo,
      isAllowedAssetUrl: isClinicaClickAssetHost,
    });
  };

  const evaluateSnippetHtml = async (htmlToCheck, checkedUrl) => {
    const externalCookieNoticeInfo = detectExternalCookieNotice(htmlToCheck);
    const snippetTags = snippetTagsInHtml(htmlToCheck, checkedUrl, isClinicaClickAssetHost);
    if (snippetTags.length === 0) {
      return {
        installed: false,
        reason: 'missing_snippet',
        checked_url: checkedUrl,
        details: `No se encontró el fragmento de código de medición de ClinicaClick en ${checkedUrl || domain}.`,
        ...externalCookieNoticeInfo,
      };
    }

    const tagsForScope = snippetTags.filter((tag) => readDiagnosticAttribute(tag, expectedAttr) === String(expectedId));
    if (tagsForScope.length === 0) {
      // Pista útil: ¿hay intake.js pero con otro scope/id?
      const clinicIdMatch = snippetTags.map((t) => t.match(/data-clinic-id\s*=\s*['"]?(\d+)['"]?/i)).find(Boolean);
      const groupIdMatch = snippetTags.map((t) => t.match(/data-group-id\s*=\s*['"]?(\d+)['"]?/i)).find(Boolean);
      const hint = clinicIdMatch?.[1]
        ? `Se detectó data-clinic-id="${clinicIdMatch[1]}".`
        : (groupIdMatch?.[1] ? `Se detectó data-group-id="${groupIdMatch[1]}".` : null);
      return {
        installed: false,
        reason: 'scope_mismatch',
        checked_url: checkedUrl,
        details: `Se encontró el fragmento de código de medición, pero no coincide con esta configuración (${expectedAttr}="${expectedId}").${hint ? ` ${hint}` : ''}`,
        ...externalCookieNoticeInfo,
      };
    }

    const runtimeInfo = await getSnippetRuntimeInfo(tagsForScope, checkedUrl);
    const consentAttributesDetected = tagsForScope.some((tag) => {
      const enabled = tag.match(/data-consent-mode-enabled\s*=\s*['"]([^'"]+)['"]/i)?.[1];
      const provider = tag.match(/data-consent-provider\s*=\s*['"]([^'"]+)['"]/i)?.[1];
      return String(enabled || '').trim().toLowerCase() === 'true'
        && String(provider || '').trim().toLowerCase() === configuredConsentProvider;
    });
    const clinicaclickBootstrapDetected =
      /data-clinicaclick-consent-bootstrap\s*=\s*['"][^'"]+['"]/i.test(htmlToCheck)
      && /ClinicaClickConsentBootstrap/i.test(htmlToCheck)
      && /(?:\b|\.)gtag\s*\(\s*['"]consent['"]\s*,\s*['"]default['"]/i.test(htmlToCheck);
    const providerBootstrapDetected = configuredConsentProvider === 'clinicaclick'
      ? clinicaclickBootstrapDetected
      : (
          configuredConsentProvider === 'external_cmp'
          && externalCookieNoticeInfo.cookie_notice_detected === true
          && cookieNoticeProviderMatches(
            externalCookieNoticeInfo.cookie_notice_providers,
            configuredExternalCmpProvider,
          )
          && externalCookieNoticeInfo.google_consent_mode_detected === true
        );
    const consentModeDetected = configuredConsentEnabled
      && ['clinicaclick', 'external_cmp'].includes(configuredConsentProvider)
      && runtimeInfo.runtime_compatible === true
      && consentAttributesDetected
      && providerBootstrapDetected;
    const detectedRuntime = {
      ...runtimeInfo,
      consent_attributes_detected: consentAttributesDetected,
      consent_bootstrap_detected: providerBootstrapDetected,
      consent_mode_detected: consentModeDetected,
    };

    // Si existe HMAC en backend, aceptar cualquier tag del scope que tenga la clave vigente.
    // El plugin/editor actuales no publican esa clave: exponen un relay
    // same-origin fijo y firman server-side. El HMAC en el tag se conserva solo
    // como compatibilidad durante la migración de snippets manuales antiguos.
    if (record.hmac_key) {
      const expectedHmac = String(record.hmac_key).trim();
      const hmacKeys = tagsForScope.map((tag) => {
        const m = tag.match(/data-hmac-key\s*=\s*['"]([^'"]+)['"]/i);
        return m?.[1] ? String(m[1]).trim() : null;
      });

      if (hmacKeys.includes(expectedHmac)) {
        return { installed: true, checked_url: checkedUrl, security_transport: 'legacy_browser_hmac', ...detectedRuntime, ...externalCookieNoticeInfo, consent_mode_detected: consentModeDetected };
      }

      const sameOriginBridgeDetected = tagsForScope.some((tag) => {
        const value = tag.match(/data-event-bridge-url\s*=\s*['"]([^'"]+)['"]/i)?.[1];
        return String(value || '').trim() === '/_clinicaclick/events';
      });
      if (sameOriginBridgeDetected) {
        return {
          installed: true,
          checked_url: checkedUrl,
          security_transport: 'same_origin_server_bridge',
          ...detectedRuntime,
          ...externalCookieNoticeInfo,
          consent_mode_detected: consentModeDetected,
        };
      }

      if (hmacKeys.every((key) => !key)) {
        return {
          installed: false,
          reason: 'missing_secure_transport',
          checked_url: checkedUrl,
          details: 'Se encontró el fragmento de medición, pero no su canal seguro de envío. Actualiza el plugin o vuelve a copiar el fragmento.',
          ...detectedRuntime,
          ...externalCookieNoticeInfo,
        };
      }

      return {
        installed: false,
        reason: 'hmac_mismatch',
        checked_url: checkedUrl,
        details: 'Se encontró el fragmento de código de medición, pero la clave de seguridad no coincide con la que tiene guardada ClinicaClick.',
        ...detectedRuntime,
        ...externalCookieNoticeInfo,
      };
    }

    return { installed: true, checked_url: checkedUrl, ...detectedRuntime, ...externalCookieNoticeInfo, consent_mode_detected: consentModeDetected };
  };

  const findCachedConsentRevision = async (checkedUrl, evidence) => {
    if (!configuredConsentEnabled || evidence.installed !== true || evidence.runtime_compatible !== true
      || evidence.security_transport !== 'same_origin_server_bridge'
      || (evidence.consent_mode_detected && evidence.google_consent_mode_detected)) return null;

    const page = new URL(checkedUrl);
    if (page.protocol !== 'https:' || page.searchParams.has('cc_cache_bust')) return null;
    page.hash = '';
    const bypassUrl = withCacheBust(page.href);
    const bypass = await fetchFirstHtml([bypassUrl], true, true, { sameOrigin: page.origin, followRedirects: false });
    if (!bypass.html || bypass.finalUrl !== bypassUrl) return null;
    const fresh = await evaluateSnippetHtml(bypass.html, bypass.finalUrl);
    return fresh.installed && fresh.runtime_compatible && fresh.security_transport === evidence.security_transport
      && fresh.consent_mode_detected && fresh.google_consent_mode_detected ? bypass.finalUrl : null;
  };

  return { fetchFirstHtml, evaluateSnippetHtml, verifyConfiguredLegalPages, withCacheBust,
    findCachedConsentRevision, isClinicaClickAssetHost };
}

module.exports = { createIntakeSiteInspection, normalizeDomain, stripWww, isDomainAllowed };

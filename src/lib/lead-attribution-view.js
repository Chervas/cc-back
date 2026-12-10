'use strict';

const { col, fn, literal, where } = require('sequelize');
const { isOrganicWebSearch, organicWebSearchSql } = require('./web-search-origin');

const clean = (value) => String(value || '').trim().toLowerCase();
const present = (value) => value !== undefined && value !== null && String(value).trim() !== '';
const text = (value) => present(value) ? String(value).trim() : null;

const GOOGLE_UTM_SOURCES = new Set(['google', 'googleads', 'google_ads', 'adwords']);
const PAID_UTM_MEDIA = new Set(['cpc', 'ppc', 'paid', 'paid_search', 'paidsearch', 'display']);
const EMAIL_CONTACT_SOURCES = ['web', 'whatsapp', 'call_click'];
const BULK_EMAIL_UTM_SOURCE = 'envios_masivos';
const PAID_ID_FIELDS = ['gclid', 'gbraid', 'wbraid', 'google_ads_customer_id', 'google_ads_campaign_id', 'fbclid', 'ttclid'];
const MARKETING_ORIGIN_LABELS = Object.freeze({
  web: 'Web',
  email: 'Email',
  bulk_email: 'Envío masivo',
  bulk_whatsapp: 'Envío masivo · WhatsApp',
  google_ads: 'Google Ads',
  meta_ads: 'Meta Ads',
  tiktok_ads: 'TikTok Ads',
  whatsapp: 'WhatsApp',
  call_click: 'Llamada',
  seo: 'Búsqueda orgánica',
  direct: 'Directo',
  social_organic: 'Redes sociales',
  social_inbox: 'Bandeja de redes',
  meta_form: 'Formulario de Meta',
  local_services: 'Local Services',
  unknown: 'Desconocido',
});
const CONTACT_METHOD_LABELS = Object.freeze({
  instagram_comment: 'Comentario de Instagram',
  instagram_dm: 'Mensaje de Instagram',
  messenger_dm: 'Mensaje de Messenger',
  web_phone: 'Teléfono de la web',
  web_chat: 'Chat web',
  web_form: 'Formulario web',
  platform_form: 'Formulario del anuncio',
  whatsapp: 'WhatsApp',
  phone: 'Teléfono',
  web: 'Web',
  unknown: 'Desconocido',
});

const resolveLeadMarketingOrigin = (lead = {}) => {
  if (
    present(lead.gclid)
    || present(lead.gbraid)
    || present(lead.wbraid)
    || present(lead.google_ads_customer_id)
    || present(lead.google_ads_campaign_id)
  ) {
    return 'google_ads';
  }
  if (present(lead.fbclid)) return 'meta_ads';
  if (present(lead.ttclid)) return 'tiktok_ads';

  const source = clean(lead.source);
  const utmMedium = clean(lead.utm_medium);
  const utmSource = clean(lead.utm_source);
  if (lead.external_source === 'quickchat_social') {
    return source === 'meta_ads' && clean(lead.channel) === 'paid' ? 'meta_ads' : 'social_inbox';
  }
  if (source === 'whatsapp' && lead.external_source === 'bulk_whatsapp_reply') return 'bulk_whatsapp';
  if (EMAIL_CONTACT_SOURCES.includes(source) && utmMedium === 'email') {
    return utmSource === BULK_EMAIL_UTM_SOURCE ? 'bulk_email' : 'email';
  }
  if (lead.external_source === 'meta_leadgen' && clean(lead.channel) === 'organic' && !source) return 'meta_form';
  if (source && source !== 'web') return source;

  if (GOOGLE_UTM_SOURCES.has(utmSource)) {
    return PAID_UTM_MEDIA.has(utmMedium) ? 'google_ads' : 'seo';
  }
  if (['facebook', 'instagram', 'meta', 'fb'].includes(utmSource)) {
    return PAID_UTM_MEDIA.has(utmMedium) ? 'meta_ads' : 'social_organic';
  }
  if (['tiktok', 'tik_tok'].includes(utmSource)) {
    return PAID_UTM_MEDIA.has(utmMedium) ? 'tiktok_ads' : 'social_organic';
  }

  return source || (clean(lead.channel) === 'organic' ? 'direct' : 'unknown');
};

const resolveLeadContactMethod = (lead = {}) => {
  const detail = clean(lead.source_detail);
  const source = clean(lead.source);
  if (lead.external_source === 'quickchat_social' && ['instagram_comment','instagram_dm','messenger_dm'].includes(detail)) return detail;

  if (['tel_modal', 'tel_modal_call', 'web_phone', 'phone_modal'].includes(detail)) return 'web_phone';
  if (detail.includes('chat')) return 'web_chat';
  if (detail.includes('form')) {
    return detail.includes('leadgen') || detail.includes('instant') ? 'platform_form' : 'web_form';
  }
  if (detail.includes('whatsapp') || source === 'whatsapp') return 'whatsapp';
  if (source === 'call_click') return 'phone';
  if (source === 'web') return 'web';
  if (['google_ads', 'meta_ads', 'tiktok_ads'].includes(source)) return 'platform_form';
  return source || 'unknown';
};

const normalizedColumn = (name) => fn('LOWER', fn('TRIM', fn('COALESCE', col(`LeadIntake.${name}`), '')));
const organicLeadSearch = organicWebSearchSql(name => '`LeadIntake`.`' + name + '`');

const buildMarketingOriginWhere = (source, Op) => {
  const normalized = clean(source);
  if (!normalized || !Op) return null;
  if (normalized === 'social_inbox') return { external_source: 'quickchat_social' };

  if (normalized === 'google_ads') {
    return {
      [Op.or]: [
        { source: 'google_ads' },
        { gclid: { [Op.ne]: null } },
        { gbraid: { [Op.ne]: null } },
        { wbraid: { [Op.ne]: null } },
        { google_ads_customer_id: { [Op.ne]: null } },
        { google_ads_campaign_id: { [Op.ne]: null } },
      ],
    };
  }
  if (normalized === 'meta_ads') {
    return { [Op.or]: [{ source: 'meta_ads' }, { fbclid: { [Op.ne]: null } }] };
  }
  if (normalized === 'meta_form') {
    return { external_source: 'meta_leadgen', channel: 'organic', source: null };
  }
  if (normalized === 'tiktok_ads') {
    return { [Op.or]: [{ source: 'tiktok_ads' }, { ttclid: { [Op.ne]: null } }] };
  }
  if (normalized === 'bulk_whatsapp') {
    return {
      source: 'whatsapp', external_source: 'bulk_whatsapp_reply',
      [Op.and]: PAID_ID_FIELDS.map((name) => where(normalizedColumn(name), '')),
    };
  }
  if (normalized === 'email' || normalized === 'bulk_email') {
    return {
      source: { [Op.in]: EMAIL_CONTACT_SOURCES },
      [Op.and]: [
        where(normalizedColumn('utm_medium'), 'email'),
        where(normalizedColumn('utm_source'), normalized === 'bulk_email'
          ? BULK_EMAIL_UTM_SOURCE
          : { [Op.ne]: BULK_EMAIL_UTM_SOURCE }),
        ...PAID_ID_FIELDS.map((name) => where(normalizedColumn(name), '')),
      ],
    };
  }
  if (normalized === 'seo') {
    return {
      [Op.and]: [
        ...PAID_ID_FIELDS.map(name => where(normalizedColumn(name), '')),
        where(normalizedColumn('external_source'), { [Op.ne]: 'quickchat_social' }),
        { [Op.or]: [
          { source: 'seo' },
          { source: 'web', [Op.and]: [literal(organicLeadSearch)] },
        ] },
      ],
    };
  }
  if (normalized === 'web') {
    return {
      source: 'web',
      [Op.and]: [
        ...PAID_ID_FIELDS.map(name => where(normalizedColumn(name), '')),
        where(normalizedColumn('utm_medium'), { [Op.ne]: 'email' }),
        literal(`NOT (${organicLeadSearch})`),
      ],
    };
  }
  if (EMAIL_CONTACT_SOURCES.includes(normalized)) {
    return { source: normalized, [Op.and]: [
      where(normalizedColumn('utm_medium'), { [Op.ne]: 'email' }),
      ...(normalized === 'whatsapp'
        ? [where(normalizedColumn('external_source'), { [Op.ne]: 'bulk_whatsapp_reply' })] : []),
    ] };
  }
  return { source: normalized };
};

const resolveDisplayedOrigin = (lead) => {
  const origin = resolveLeadMarketingOrigin(lead);
  if (clean(lead.source) === 'web' && ['web', 'seo'].includes(origin)) {
    return isOrganicWebSearch(lead) ? 'seo' : 'web';
  }
  return origin;
};

const buildLeadCreatedDescription = (lead = {}) => {
  const contactMethod = resolveLeadContactMethod(lead);
  const marketingOrigin = resolveDisplayedOrigin(lead);
  const contactLabel = CONTACT_METHOD_LABELS[contactMethod] || contactMethod;
  const originLabel = MARKETING_ORIGIN_LABELS[marketingOrigin] || marketingOrigin;
  const lines = [];
  if (contactLabel) lines.push(`Contacto: ${contactLabel}`);
  if (originLabel) lines.push(`Origen: ${originLabel}`);

  if (contactMethod === 'web_phone') {
    const clickedPhone = text(lead.telefono);
    const pageUrl = text(lead.page_url) || text(lead.landing_url);
    if (clickedPhone) lines.push(`Teléfono pulsado: ${clickedPhone}`);
    if (pageUrl) lines.push(`Página de entrada: ${pageUrl}`);
  }
  return lines.length ? lines.join('\n') : 'Nuevo lead';
};

const buildLeadAttributionView = (lead = {}, inventory = null) => {
  const marketingOrigin = resolveDisplayedOrigin(lead);
  const contactMethod = resolveLeadContactMethod(lead);
  const nativeMeta = lead.external_source === 'meta_leadgen';
  const campaignId = text(inventory?.campaign_id) || (!nativeMeta ? text(lead.google_ads_campaign_id) : null);
  const customerId = text(inventory?.customer_id) || (!nativeMeta ? text(lead.google_ads_customer_id) : null);
  const internalCampaignName = text(lead?.campana?.nombre);
  const campaignName = text(inventory?.campaign_name)
    || (!nativeMeta ? text(lead.utm_campaign) || internalCampaignName : null);
  const campaignProvider = text(inventory?.provider)
    || (campaignId ? 'google_ads' : (marketingOrigin.endsWith('_ads') ? marketingOrigin : null));

  return {
    ...lead,
    contact_method: contactMethod,
    marketing_origin: marketingOrigin,
    marketing_campaign: (campaignName || campaignId || !nativeMeta && lead.campana_id)
      ? {
          provider: campaignProvider,
          customer_id: customerId,
          external_id: campaignId,
          name: campaignName,
          resolution: inventory?.campaign_name
            ? 'external_inventory'
            : (!nativeMeta && lead.utm_campaign ? 'utm_campaign' : (!nativeMeta && internalCampaignName ? 'clinicaclick_campaign' : 'external_id')),
          ...(inventory?.provider === 'meta_ads' ? {
            adset_id: text(inventory.adset_id),
            adset_name: text(inventory.adset_name),
            ad_id: text(inventory.ad_id),
            ad_name: text(inventory.ad_name),
            page_id: text(inventory.page_id),
            form_id: text(inventory.form_id),
          } : {}),
        }
      : null,
    ...(inventory?.meta_form ? { meta_form: inventory.meta_form } : {}),
  };
};

module.exports = {
  marketingOrigins: Object.freeze(Object.keys(MARKETING_ORIGIN_LABELS)),
  resolveLeadMarketingOrigin,
  resolveLeadContactMethod,
  buildMarketingOriginWhere,
  buildLeadCreatedDescription,
  buildLeadAttributionView,
};

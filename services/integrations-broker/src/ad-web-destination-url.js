'use strict';

const { isIP } = require('node:net');

const socialDestination = /(^|\.)(facebook\.com|messenger\.com|instagram\.com|fb\.com|fb\.me|m\.me|wa\.me|whatsapp\.com)\.?$/;

const isTrackingParameter = key => /^(utm_.+|gclid|dclid|gbraid|wbraid|gad_source|gad_campaignid|fbclid|msclkid|cc_gads_ad_id|cc_gads_adgroup_id|cc_meta_(account|campaign|ad|adset)_id)$/i.test(key);

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || socialDestination.test(url.hostname)
      || !url.hostname.includes('.') || isIP(url.hostname)) return null;
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

module.exports = { isTrackingParameter, webUrl };

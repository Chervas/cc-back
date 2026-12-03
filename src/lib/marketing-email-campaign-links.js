'use strict';

const { parseDocument, DomUtils } = require('htmlparser2');
const { reportUrl } = require('./marketing-email-engagement');

const hostname = url => url.hostname.toLowerCase().replace(/^www\./, '');
const NON_CAMPAIGN_PATH = /(?:^|\/)(?:politica-de-privacidad|privacidad|aviso-legal|cookies|unsubscribe|preferences)(?:\/|$)/i;
const PRIVATE_QUERY = /(?:^|[_-])(?:token|secret|signature|signed|email|phone|key|session)(?:$|[_-])/i;

function campaignWebsiteLinks(body, { sites, campaignName, campaignId }) {
  const originals = new Map();
  const name = String(campaignName || '').trim().slice(0, 128);
  if (!name || !Number.isSafeInteger(campaignId) || campaignId < 1 || !sites?.length) return { ...body, originals };

  const hosts = new Set(sites.flatMap(site => {
    try { return [hostname(new URL(site))]; } catch { return []; }
  }));
  const document = parseDocument(body.html || '');
  const updated = new Map();
  function tag(href) {
    if (updated.has(href)) return updated.get(href);
    if (!reportUrl(href)) return href;
    const url = new URL(href);
    if (!hosts.has(hostname(url)) || NON_CAMPAIGN_PATH.test(url.pathname)
      || [...url.searchParams.keys()].some(key => PRIVATE_QUERY.test(key))) return href;
    url.searchParams.set('utm_source', 'envios_masivos');
    url.searchParams.set('utm_medium', 'email');
    url.searchParams.set('utm_campaign', name);
    url.searchParams.set('utm_content', `boton_${updated.size + 1}`);
    url.searchParams.set('utm_id', String(campaignId));
    updated.set(href, url.href);
    originals.set(url.href, href);
    return url.href;
  }
  for (const anchor of DomUtils.findAll(node => node.name === 'a' && !!node.attribs?.href, document.children)) {
    anchor.attribs.href = tag(anchor.attribs.href);
  }
  const text = (body.text || '').replace(/https:\/\/[^\s<>()"']+/g, tag);
  return { html: updated.size ? DomUtils.getOuterHTML(document) : body.html, text, originals };
}

module.exports = { campaignWebsiteLinks };

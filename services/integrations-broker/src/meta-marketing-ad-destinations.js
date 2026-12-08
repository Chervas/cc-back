'use strict';

const { isIP } = require('node:net');
const { fail } = require('./errors');
const { graphId } = require('./meta-marketing-contract');

const FIELDS = 'id,account_id,campaign_id,effective_status,creative{id,actor_id,call_to_action,call_to_action_type,link_url,object_url,object_story_spec,asset_feed_spec}';
const NON_WEB_ACTION = /^(WHATSAPP_MESSAGE|MESSAGE_PAGE|CALL|CALL_NOW|CALL_ME|AUDIO_CALL|VIDEO_CALL|INSTALL_APP|USE_APP|INSTALL_MOBILE_APP|USE_MOBILE_APP|MOBILE_DOWNLOAD|GET_DIRECTIONS|OPEN_INSTANT_APP|BUY_VIA_MESSAGE|CHAT_WITH_US|START_A_CHAT|CHAT_NOW)$/;
const META_DESTINATION = /(^|\.)(facebook\.com|messenger\.com|instagram\.com|fb\.com|fb\.me|m\.me|wa\.me|whatsapp\.com)\.?$/;
const isTrackingParameter = key => /^(utm_.+|gclid|dclid|gbraid|wbraid|gad_source|gad_campaignid|fbclid|msclkid|cc_gads_ad_id|cc_gads_adgroup_id|cc_meta_(account|campaign|ad|adset)_id)$/i.test(key);
const formIdValue = value => Number.isSafeInteger(value) && value > 0 ? String(value) : value;

function webUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || META_DESTINATION.test(url.hostname)
      || !url.hostname.includes('.') || isIP(url.hostname)) return null;
    return url.origin + url.pathname;
  } catch { return null; }
}

function inspectCreative(creative) {
  const unknown = { page_id: null, form_ids: [], urls: [], known: false };
  if (!creative || typeof creative !== 'object' || Array.isArray(creative)) return unknown;
  const story = creative.object_story_spec || {};
  const feed = creative.asset_feed_spec || {};
  if (typeof story !== 'object' || Array.isArray(story) || typeof feed !== 'object' || Array.isArray(feed)) return unknown;

  const feedCalls = feed.call_to_actions ?? [];
  if (!Array.isArray(feedCalls) || feedCalls.length > 25
    || feedCalls.some(call => !call || typeof call !== 'object' || Array.isArray(call))) return unknown;
  const calls = [creative.call_to_action, ...feedCalls];
  const links = [creative.link_url, creative.object_url];
  let count = 0;
  function collect(block, depth = 0) {
    if (block == null) return true;
    if (typeof block !== 'object' || Array.isArray(block) || depth > 3 || ++count > 50) return false;
    calls.push(block.call_to_action);
    links.push(block.link);
    const children = block.child_attachments;
    return children == null || Array.isArray(children) && children.length <= 50 && children.every(child => collect(child, depth + 1));
  }
  if (!['link_data', 'template_data', 'video_data', 'photo_data', 'text_data'].every(key => collect(story[key]))) return unknown;
  if (feed.link_urls != null && (!Array.isArray(feed.link_urls) || feed.link_urls.length > 25)
    || feed.call_to_action_types != null && (!Array.isArray(feed.call_to_action_types) || feed.call_to_action_types.length > 25)) return unknown;
  const formIds = [...new Set(calls.map(call => call?.value?.lead_gen_form_id).filter(value => value != null).map(formIdValue))];
  const pageId = [story.page_id, creative.actor_id].find(graphId) || null;
  // Links attached to an instant form may point to a privacy or confirmation page.
  if (formIds.length) {
    // A dynamic creative can select among CTAs. A form in one variant does not cover the others.
    if (formIds.length > 20 || !formIds.every(graphId)
      || feedCalls.some(call => call.value?.lead_gen_form_id == null || NON_WEB_ACTION.test(call.type || ''))
      || feedCalls.length && (feed.call_to_action_types || []).some(type => NON_WEB_ACTION.test(type || ''))) return unknown;
    return { page_id: pageId, form_ids: formIds, urls: [], known: true };
  }

  if ([creative.call_to_action_type, ...calls.map(call => call?.type), ...(feed.call_to_action_types || [])]
    .some(type => NON_WEB_ACTION.test(type || ''))) return unknown;
  const candidates = [...links, ...calls.map(call => call?.value?.link), ...(feed.link_urls || []).map(link => link?.website_url)]
    .filter(value => value != null && value !== '');
  const urls = [...new Set(candidates.map(webUrl))];
  if (!urls.length || urls.length > 25) return unknown;
  // An unrecognized query parameter can pick a different page or form on
  // the same path. Do not treat the redacted path as an exact destination.
  const known = !urls.includes(null) && candidates.every(value => [...new URL(value).searchParams.keys()].every(isTrackingParameter));
  return { page_id: pageId, form_ids: [], urls: urls.filter(Boolean), known };
}

function validateDestination(value) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.keys(value).sort().join(',') !== 'form_ids,known,page_id,urls'
    || value.page_id !== null && !graphId(value.page_id) || typeof value.known !== 'boolean'
    || !Array.isArray(value.form_ids) || value.form_ids.length > 20 || new Set(value.form_ids).size !== value.form_ids.length
    || value.form_ids.some(id => !graphId(id)) || !Array.isArray(value.urls) || value.urls.length > 25
    || new Set(value.urls).size !== value.urls.length || value.urls.some(url => !webUrl(url) || webUrl(url) !== url)
    || value.form_ids.length && (!value.known || value.urls.length) || value.known && !value.form_ids.length && !value.urls.length) fail('provider_failed');
  return { page_id: value.page_id, form_ids: [...value.form_ids], urls: [...value.urls], known: value.known };
}

module.exports = { FIELDS, webUrl, isTrackingParameter, inspectCreative, validateDestination };

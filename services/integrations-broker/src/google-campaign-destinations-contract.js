'use strict';
const { fail } = require('./errors');
const { isTrackingParameter, webUrl } = require('./meta-marketing-ad-destinations');

const MAX_ROWS = 2000;
const EXPANDED_PAGES = 'expanded_landing_pages';
const MAX_EXPANDED_PAGES = 100;
const SITELINK_SECTIONS = Object.freeze({ account_sitelinks: ['customer_asset', 'customerAsset'],
  campaign_sitelinks: ['campaign_asset', 'campaignAsset'], ad_group_sitelinks: ['ad_group_asset', 'adGroupAsset'],
  asset_group_sitelinks: ['asset_group_asset', 'assetGroupAsset'] });
const SECTIONS = Object.freeze(['campaign', 'ad_groups', 'campaign_forms', 'account_forms',
  'ad_group_forms', 'asset_groups', 'asset_group_forms', 'ads', EXPANDED_PAGES, ...Object.keys(SITELINK_SECTIONS)]);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value);
const SUFFIX_STATES = ['inherited', 'clinicaclick', 'other', 'conflicting'];
const biddingStrategyType = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : null;

function attributionSuffix(value, customerId, campaignId) {
  if (value === undefined || value === null || value === '') return 'inherited';
  const suffix = text(value, 4096);
  const parameters = new URLSearchParams(suffix);
  const customers = parameters.getAll('cc_gads_customer_id');
  const campaigns = parameters.getAll('cc_gads_campaign_id');
  if (!customers.length && !campaigns.length) return 'other';
  return customers.length === 1 && customers[0] === customerId && campaigns.length === 1
    && (campaigns[0] === '{campaignid}' || campaigns[0] === campaignId) ? 'clinicaclick' : 'conflicting';
}

function suffixProjection(row, customerId, campaignId, projected) {
  if (!projected) return { attributionSuffix: attributionSuffix(row.finalUrlSuffix, customerId, campaignId) };
  if (row.attributionSuffix === undefined) return {}; // Broker versions before the suffix check.
  if (!SUFFIX_STATES.includes(row.attributionSuffix)) fail('provider_failed');
  return { attributionSuffix: row.attributionSuffix };
}

// The caller chooses a bounded metadata section, never GAQL, a URL or a credential.
function query({ section, campaignId }, { customerId } = {}) {
  if (!SECTIONS.includes(section) || !id(campaignId) || typeof customerId !== 'string'
    || !/^[0-9]{1,20}$/.test(customerId) || /^0+$/.test(customerId)) fail('invalid_request');
  const formFields = 'asset.id, asset.name, asset.lead_form_asset.headline';
  const campaign = `campaign.id = ${campaignId}`;
  const assetGroup = `asset_group.campaign = 'customers/${customerId}/campaigns/${campaignId}'`;
  if (section === EXPANDED_PAGES) {
    return 'SELECT customer.id, campaign.id, expanded_landing_page_view.expanded_final_url, metrics.clicks'
      + ` FROM expanded_landing_page_view WHERE ${campaign} AND segments.date DURING LAST_7_DAYS AND metrics.clicks > 0`
      + ` ORDER BY metrics.clicks DESC LIMIT ${MAX_EXPANDED_PAGES}`;
  }
  if (Object.hasOwn(SITELINK_SECTIONS, section)) {
    const [resource] = SITELINK_SECTIONS[section];
    const scopes = { account_sitelinks: ['', ''], campaign_sitelinks: ['campaign.id, ', `${campaign} AND `],
      ad_group_sitelinks: ['campaign.id, ad_group.id, ad_group.status, ', `${campaign} AND ad_group.status = 'ENABLED' AND `],
      asset_group_sitelinks: ['asset_group.id, asset_group.campaign, asset_group.status, ', `${assetGroup} AND asset_group.status = 'ENABLED' AND `] };
    const [fields, filter] = scopes[section];
    return `SELECT customer.id, ${fields}${resource}.status, asset.id, asset.final_urls, asset.final_mobile_urls, asset.final_url_suffix FROM ${resource} WHERE ${filter}${resource}.field_type = 'SITELINK' AND ${resource}.status = 'ENABLED' LIMIT ${MAX_ROWS + 1}`;
  }
  const queries = {
    campaign: `SELECT customer.id, customer.final_url_suffix, campaign.id, campaign.final_url_suffix, campaign.advertising_channel_type, campaign.bidding_strategy_type, campaign.asset_automation_settings FROM campaign WHERE ${campaign} AND campaign.status != 'REMOVED'`,
    ad_groups: `SELECT customer.id, campaign.id, ad_group.id, ad_group.final_url_suffix FROM ad_group WHERE ${campaign} AND ad_group.status != 'REMOVED'`,
    campaign_forms: `SELECT customer.id, campaign.id, campaign_asset.status, ${formFields} FROM campaign_asset WHERE ${campaign} AND campaign_asset.field_type = 'LEAD_FORM' AND campaign_asset.status = 'ENABLED'`,
    account_forms: `SELECT customer.id, customer_asset.status, ${formFields} FROM customer_asset WHERE customer_asset.field_type = 'LEAD_FORM' AND customer_asset.status = 'ENABLED'`,
    ad_group_forms: `SELECT customer.id, campaign.id, ad_group.id, ad_group_asset.status, ${formFields} FROM ad_group_asset WHERE ${campaign} AND ad_group_asset.field_type = 'LEAD_FORM' AND ad_group_asset.status = 'ENABLED'`,
    asset_groups: `SELECT customer.id, asset_group.id, asset_group.campaign, asset_group.final_urls, asset_group.final_mobile_urls FROM asset_group WHERE ${assetGroup} AND asset_group.status != 'REMOVED'`,
    asset_group_forms: `SELECT customer.id, asset_group.id, asset_group.campaign, asset_group_asset.status, ${formFields} FROM asset_group_asset WHERE ${assetGroup} AND asset_group_asset.field_type = 'LEAD_FORM' AND asset_group_asset.status = 'ENABLED'`,
    ads: `SELECT customer.id, campaign.id, ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, ad_group_ad.ad.final_mobile_urls, ad_group_ad.ad.final_url_suffix FROM ad_group_ad WHERE ${campaign} AND ad_group_ad.status != 'REMOVED' AND ad_group.status != 'REMOVED'`,
  };
  return `${queries[section]} LIMIT ${MAX_ROWS + 1}`;
}

function text(value, max = 1024) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max || /[\x00-\x1f]/.test(value)) fail('provider_failed');
  return value;
}
function enumText(value) {
  const result = text(value, 100);
  if (!/^[A-Z][A-Z0-9_]*$/.test(result)) fail('provider_failed');
  return result;
}
function list(value, max, project) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) fail('provider_failed');
  return value.map(project);
}
function urls(value) {
  return list(value, 20, raw => {
    const value = text(raw, 4096); let url;
    try { url = new URL(value); } catch { fail('provider_failed'); }
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname || url.username || url.password) fail('provider_failed');
    return value;
  });
}
function observedPage(raw) {
  const [value] = urls([raw]);
  const url = new URL(value);
  if (url.protocol !== 'https:' || [...url.searchParams.keys()].some(key => !isTrackingParameter(key)
    && !/^cc_gads_(customer|campaign)_id$/i.test(key))) return null;
  return webUrl(value);
}

function project(row, { section, campaignId }, { customerId }, { projected = false } = {}) {
  if (!SECTIONS.includes(section) || !plain(row) || row.customer?.id !== customerId) fail('provider_failed');
  const result = { customer: { id: customerId } };
  const assetGroupSection = ['asset_groups', 'asset_group_forms', 'asset_group_sitelinks'].includes(section);
  if (!['account_forms', 'account_sitelinks'].includes(section) && !assetGroupSection) {
    if (row.campaign?.id !== campaignId) fail('provider_failed');
    result.campaign = { id: campaignId };
  }
  if (section === EXPANDED_PAGES) {
    const raw = row.expandedLandingPageView?.expandedFinalUrl;
    if (projected && raw === null) return { ...result, expandedLandingPageView: { expandedFinalUrl: null } };
    const url = observedPage(raw);
    if (projected && raw !== url) fail('provider_failed');
    return { ...result, expandedLandingPageView: { expandedFinalUrl: url } };
  }
  if (section === 'campaign') {
    Object.assign(result.customer, suffixProjection(row.customer, customerId, campaignId, projected));
    Object.assign(result.campaign, suffixProjection(row.campaign, customerId, campaignId, projected));
    result.campaign.advertisingChannelType = enumText(row.campaign.advertisingChannelType);
    const strategy = biddingStrategyType(row.campaign.biddingStrategyType);
    if (strategy) result.campaign.biddingStrategyType = strategy;
    result.campaign.assetAutomationSettings = list(row.campaign.assetAutomationSettings, 30, item => {
      if (!plain(item)) fail('provider_failed');
      return { assetAutomationType: enumText(item.assetAutomationType), assetAutomationStatus: enumText(item.assetAutomationStatus) };
    });
  }
  if (['ad_groups', 'ad_group_forms', 'ad_group_sitelinks', 'ads'].includes(section)) {
    if (!id(row.adGroup?.id)) fail('provider_failed');
    result.adGroup = { id: row.adGroup.id };
    if (section === 'ad_groups') Object.assign(result.adGroup, suffixProjection(row.adGroup, customerId, campaignId, projected));
  }
  if (assetGroupSection) {
    const group = row.assetGroup;
    if (!id(group?.id) || group.campaign !== `customers/${customerId}/campaigns/${campaignId}`) fail('provider_failed');
    result.assetGroup = { id: group.id, campaign: group.campaign };
    if (section === 'asset_groups') Object.assign(result.assetGroup, { finalUrls: urls(group.finalUrls), finalMobileUrls: urls(group.finalMobileUrls) });
  }
  if (section.endsWith('_forms')) {
    const link = { campaign_forms: 'campaignAsset', account_forms: 'customerAsset', ad_group_forms: 'adGroupAsset', asset_group_forms: 'assetGroupAsset' }[section];
    if (row[link]?.status !== 'ENABLED' || !id(row.asset?.id) || !row.asset.leadFormAsset?.headline) fail('provider_failed');
    result[link] = { status: 'ENABLED' };
    result.asset = { id: row.asset.id, name: text(row.asset.name ?? ''), leadFormAsset: { headline: text(row.asset.leadFormAsset.headline) } };
  }
  if (Object.hasOwn(SITELINK_SECTIONS, section)) {
    const [, link] = SITELINK_SECTIONS[section];
    if (row[link]?.status !== 'ENABLED' || !id(row.asset?.id)) fail('provider_failed');
    result[link] = { status: 'ENABLED' };
    result.asset = { id: row.asset.id, finalUrls: urls(row.asset.finalUrls), finalMobileUrls: urls(row.asset.finalMobileUrls),
      ...suffixProjection(row.asset, customerId, campaignId, projected) };
  }
  if (section === 'ads') {
    const ad = row.adGroupAd?.ad;
    if (!id(ad?.id)) fail('provider_failed');
    result.adGroupAd = { ad: { id: ad.id, type: enumText(ad.type), finalUrls: urls(ad.finalUrls), finalMobileUrls: urls(ad.finalMobileUrls),
      ...suffixProjection(ad, customerId, campaignId, projected) } };
  }
  return result;
}

module.exports = { MAX_ROWS, EXPANDED_PAGES, MAX_EXPANDED_PAGES, SECTIONS, query, project, attributionSuffix, biddingStrategyType };

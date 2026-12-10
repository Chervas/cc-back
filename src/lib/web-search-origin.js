'use strict';

function hasAttributionValue(value) {
  return String(value ?? '').trim().length > 0;
}

// Keep the report and its SQL aggregation on the same origin rules. Accept
// known search hosts with an exact boundary, and keep Google Maps out of SEO.
const SEARCH_ORIGIN = '(google[.](com|es|fr|cat|de|it|pt|co[.]uk|com[.]br)|bing[.]com|duckduckgo[.]com|search[.]yahoo[.]com|search[.]brave[.]com|ecosia[.]org|qwant[.]com)';
const SEARCH_REFERRER_PATTERN = `^https?://(www[.])?${SEARCH_ORIGIN}(:[0-9]{1,5})?([/?#]|$)`;
const GOOGLE_MAPS_REFERRER_PATTERN = `^https?://(www[.])?${SEARCH_ORIGIN}(:[0-9]{1,5})?/maps([/?#]|$)`;
const SEARCH_SOURCE_PATTERN = `^((www[.])?${SEARCH_ORIGIN}|google|bing|duckduckgo|yahoo|brave|ecosia|qwant)$`;
const ORGANIC_MEDIUMS = ['organic', 'organic search', 'organic_search', 'seo'];
const searchReferrer = new RegExp(SEARCH_REFERRER_PATTERN);
const mapsReferrer = new RegExp(GOOGLE_MAPS_REFERRER_PATTERN);
const searchSource = new RegExp(SEARCH_SOURCE_PATTERN);

function isOrganicWebSearch(row) {
  const utmSource = String(row.utm_source || '').trim().toLowerCase();
  const medium = String(row.utm_medium || '').trim().toLowerCase();
  const referrer = String(row.referrer || '').trim().toLowerCase();
  return String(row.channel || '').trim().toLowerCase() !== 'paid' && !hasAttributionValue(row.ttclid)
    && (!medium || ORGANIC_MEDIUMS.includes(medium))
    && (!utmSource || searchSource.test(utmSource))
    && !mapsReferrer.test(referrer)
    && (searchReferrer.test(referrer) || (searchSource.test(utmSource) && ORGANIC_MEDIUMS.includes(medium)));
}

function organicWebSearchSql(column = name => name) {
  const normalized = name => `LOWER(TRIM(COALESCE(${column(name)}, '')))`;
  const referrer = normalized('referrer');
  const source = normalized('utm_source');
  const medium = normalized('utm_medium');
  const organicMediums = ORGANIC_MEDIUMS.map(value => `'${value}'`).join(', ');
  return `${normalized('channel')} <> 'paid'
    AND ${normalized('ttclid')} = ''
    AND ${medium} IN ('', ${organicMediums})
    AND (${source} = '' OR ${source} REGEXP '${SEARCH_SOURCE_PATTERN}')
    AND ${referrer} NOT REGEXP '${GOOGLE_MAPS_REFERRER_PATTERN}'
    AND (${referrer} REGEXP '${SEARCH_REFERRER_PATTERN}'
      OR (${source} REGEXP '${SEARCH_SOURCE_PATTERN}' AND ${medium} <> ''))`;
}

module.exports = { hasAttributionValue, isOrganicWebSearch, organicWebSearchSql };

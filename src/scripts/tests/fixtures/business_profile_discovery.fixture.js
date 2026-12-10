'use strict';
const fs = require('node:fs'); const vm = require('node:vm'); const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
// Pure policy helpers are executed as production code; transports and models
// still require explicit injection and retain the closed dependency fallback.
const pureDependencies = {
  '../lib/marketing-import-care-date': require('../../../lib/marketing-import-care-date'),
  '../lib/review-care-snapshot': require('../../../lib/review-care-snapshot'),
  '../lib/delegatedOperationPolicy': require('../../../lib/delegatedOperationPolicy'),
  '../lib/lead-patient-context': require('../../../lib/lead-patient-context'),
  '../lib/web-search-origin': require('../../../lib/web-search-origin'),
  '../services/businessProfileHistoryScope.service': require('../../../services/businessProfileHistoryScope.service'),
};
function loadDiscoverySource(relative, dependencies, { env = {}, logs = [] } = {}) {
  const filename = path.join(root, relative); const module = { exports: {} };
  const forbidden = () => { throw Error('UNEXPECTED_DEPENDENCY_IN_DISCOVERY_QA'); };
  const blocked = new Proxy({}, { get: () => forbidden });
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, exports: module.exports, Buffer, URL, URLSearchParams, Date, Set, setTimeout, clearTimeout,
    process: { env: { RUNTIME_ROLE: 'gateway', JOBS_AUTO_START: 'false', ...env } },
    console: Object.fromEntries(['log', 'warn', 'error'].map(k => [k, (...args) => logs.push(args)])),
    require: name => Object.hasOwn(dependencies, name) ? dependencies[name]
      : Object.hasOwn(pureDependencies, name) ? pureDependencies[name] : blocked,
  }, { filename, timeout: 2000 });
  return module.exports;
}
// Explicit opt-in for tests of other OAuth surfaces: register unrelated Meta handlers,
// but fail immediately if any such handler or repository is actually used.
function unusedMetaSurfaceDependencies() {
  const deny=()=>{throw Error('UNEXPECTED_META_SURFACE_IN_OAUTH_QA');};
  return {
    '../services/metaConnectionMetadata.service':{createMetaConnectionMetadata:()=>({handler:()=>deny}),createMetaMetadataRepository:()=>deny,createMetaDataAccessRepository:()=>deny},
    '../services/metaMarketingAccessCheck.service':{createMetaMarketingAccessCheck:()=>({handler:()=>deny})},
    '../services/metaMarketingBrokerReader.service':{forModels:()=>({prepare:deny,read:deny})},
    './metaMarketingRevocation.routes':{createRouter:()=>deny},
    // Gateway initializes its legacy Google guard while mounting OAuth. Only
    // construction is allowed; using that unrelated surface still fails closed.
    '../services/googleLegacyOAuthGuard.service':{createGoogleLegacyOAuthGuard:()=>({assertAllowed:deny})},
  };
}
module.exports = { loadDiscoverySource, unusedMetaSurfaceDependencies };

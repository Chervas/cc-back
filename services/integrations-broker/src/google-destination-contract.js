'use strict';
const { schema, ref } = require('./contracts');
const A = require('./google-action-management-contract');
const { enhancedPolicySchema, validateEnhancedPolicyWindow } = require('./google-data-manager-contract');
const enhancedDefault = require('./google-enhanced-default');
const { fail } = require('./errors');
const { ADDITIONAL_EVENTS, allowedBy } = require('./google-conversion-events');
const OPERATIONS = Object.freeze(Object.fromEntries(['authorize', 'status', 'revoke']
  .map(name => [name, 'google.ads.conversion_destinations.' + name + '.v1'])));
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const events = { type: 'array', minItems: 1, maxItems: A.EVENTS.length, uniqueItems: true, items: { enum: A.EVENTS } };
const sources = { type: 'array', minItems: 1, maxItems: 2, uniqueItems: true, items: { enum: ['WEB', 'OTHER'] } };
const enhancedPolicies = { type: 'array', minItems: 1, maxItems: 10, items: object({
  tenantRef: ref, conversionActionId: { type: 'string', pattern: '^[1-9][0-9]{0,19}$' },
  event: { enum: ['lead', 'contact', 'qualified_lead', 'schedule'] }, sources, policy: enhancedPolicySchema,
}) };
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' };
const bindingSchema = object({ accounts: { type: 'array', minItems: 1, maxItems: 1000,
  items: object({ assetRef: ref, events, sources, allowClickDelivery: { const: true }, enhancedPolicies,
    additionalEvents: { type: 'array', minItems: 1, maxItems: ADDITIONAL_EVENTS.length, uniqueItems: true, items: { enum: ADDITIONAL_EVENTS } },
  }, ['assetRef', 'events', 'sources']) },
  enhancedDefaults: { type: 'array', minItems: 1, maxItems: 30, items: enhancedDefault.authoritySchema },
}, ['accounts']);
const authorizationInput = { planId: uuid,
  targets: { type: 'array', minItems: 1, maxItems: A.EVENTS.length, items: object({ event: { enum: A.EVENTS }, sources }) } };
const revokeWithInput = schema({ authorizationId: uuid, input: object(authorizationInput) });
const validators = { [OPERATIONS.authorize]: schema(authorizationInput),
  [OPERATIONS.status]: schema({ authorizationId: uuid }), [OPERATIONS.revoke]: schema({ authorizationId: uuid }) };
function validate(operation, payload) {
  if (!Object.hasOwn(validators, operation)) fail('operation_denied');
  if (operation === OPERATIONS.revoke && Object.hasOwn(payload || {}, 'input')) {
    revokeWithInput(payload); validate(OPERATIONS.authorize, payload.input);
  } else validators[operation](payload);
  if (operation === OPERATIONS.authorize && new Set(payload.targets.map(row => row.event)).size !== payload.targets.length) fail('invalid_request');
  return payload;
}
const validateShape = schema({ value: bindingSchema });
function validateBinding(binding) {
  validateShape({ value: binding.googleDataManagerEnrollment });
  if (!binding.googleDataManager || binding.provider !== 'google_ads') fail('invalid_request');
  const defaults = binding.googleDataManagerEnrollment.enhancedDefaults || [];
  if (new Set(defaults.map(row => row.loginCustomerId)).size !== defaults.length
    || defaults.some(row => !enhancedDefault.datesValid(row))) fail('invalid_request');
  const seen = new Set();
  for (const row of binding.googleDataManagerEnrollment.accounts) {
    const policy = binding.googleAdsActionManagement?.accounts.find(item => item.assetRef === row.assetRef);
    if (!policy || seen.has(row.assetRef) || [...row.events, ...(row.additionalEvents || [])].some(event => !allowedBy(policy, event))
      || row.additionalEvents?.some(event => row.events.includes(event))
      || row.allowClickDelivery && !A.enrollmentScope(binding, row.assetRef)) fail('invalid_request');
    const enhancedTargets = new Set();
    for (const grant of row.enhancedPolicies || []) {
      if (!row.events.includes(grant.event) || grant.sources.some(source => !row.sources.includes(source))) fail('invalid_request');
      validateEnhancedPolicyWindow(grant.policy);
      for (const source of grant.sources) {
        const key = JSON.stringify([grant.tenantRef, grant.conversionActionId, grant.event, source]);
        if (enhancedTargets.has(key)) fail('invalid_request');
        enhancedTargets.add(key);
      }
    }
    seen.add(row.assetRef);
  }
}
function resource(binding, assetRef, targets) {
  const account = require('./google-ads-contract').resource(binding, assetRef);
  const policy = binding.googleDataManagerEnrollment?.accounts.find(row => row.assetRef === assetRef);
  if (!policy || targets.some(row => !allowedBy(policy, row.event) || row.sources.some(source => !policy.sources.includes(source)))) fail('scope_denied');
  return { ...account, policy, quotaProjectId: binding.googleDataManager.quotaProjectId };
}
function scopeDigest(binding, assetRef, targets, principal, actionScope) {
  const target = resource(binding, assetRef, targets);
  const { assetRef: accountRef, events, sources } = target.policy;
  // Delivery permission is checked independently of the durable destination decision.
  return A.hash({ target: { ...target, policy: { assetRef: accountRef, events, sources } }, actionScope,
    principal: { id: principal.id, keyId: principal.keyId, publicKey: principal.publicKey } });
}
module.exports = { OPERATIONS, bindingSchema, validate, validateBinding, resource, scopeDigest };

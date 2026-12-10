'use strict';

function actionsEnabled(customerId, env = process.env, enrolled = false) {
  if (env.GOOGLE_ADS_BROKER_ENABLED !== 'true' || env.GOOGLE_ADS_CONVERSIONS_BROKER_ENABLED !== 'true'
    || env.GOOGLE_ADS_ACTION_MANAGEMENT_BROKER_ENABLED !== 'true'
    || String(env.RUNTIME_ROLE || '').trim().toLowerCase() === 'gateway') return false;
  const configured = env.GOOGLE_ADS_ACTION_MANAGEMENT_CUSTOMER_IDS;
  if (configured === undefined) return true;
  const ids = configured.split(',').map(id => id.trim());
  return ids.every(id => /^[0-9]{10}$/.test(id) && id !== '0000000000')
    && (ids.includes(customerId) || enrolled && env.CAMPAIGN_WORKSPACE_GOOGLE_SELF_SERVICE_ENABLED === 'true');
}

function destinationsEnabled(customerId, env = process.env, enrolled = false) {
  return env.GOOGLE_ADS_DESTINATIONS_BROKER_ENABLED === 'true' && actionsEnabled(customerId, env, enrolled);
}

async function activeMeasurementEnrollment(models, captured, transaction = null) {
  const { id, customerId, scopeKey, googleConnectionId, googleSubject, connectionRef, tenantRef, loginCustomerId, clinicIds } = captured;
  return Boolean(await models.GoogleAdsEnrollmentRequest.findOne({ attributes: ['enrollment_id'], raw: true,
    where: { mapping_id: id, customer_id: customerId, scope_key: scopeKey, scope_ref: `ads-enroll:${scopeKey}`,
      google_connection_id: googleConnectionId, google_user_id: googleSubject, connection_ref: connectionRef,
      tenant_clinic_id: Number(tenantRef.split(':')[1]), login_customer_id: loginCustomerId ?? null,
      clinic_ids: JSON.stringify(clinicIds), state: 'active' },
    logging: false, ...(transaction && { transaction, lock: transaction.LOCK.UPDATE }) }));
}

module.exports = { actionsEnabled, destinationsEnabled, activeMeasurementEnrollment };

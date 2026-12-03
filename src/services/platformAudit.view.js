'use strict';
const { randomUUID, createHash } = require('node:crypto');
const { isGlobalAdmin } = require('../lib/role-helpers');
const { UUID, unpack, receiptFor } = require('../../services/platform-audit/src/event');
const { criteriaFor, cursorCodec, APPOINTMENT_FILTER_KEYS, CLINICAL_FILTER_KEYS } = require('../../services/platform-audit/src/view-contract');
function fail(code, status) { throw Object.assign(Error(code), { code, status }); }
function createView({ model, audit, reader, codec, now = () => new Date(),
  appointmentFiltersEnabled = require('./platformAudit.appointmentDeletions').enabled,
  clinicalActionsEnabled = require('./platformAudit.clinicalActions').enabled,
  clinicalAccessEnabled = require('./platformAudit.clinicalActions').accessEnabled,
  scheduleEnabled = require('./platformAudit.clinicalActions').scheduleEnabled }) {
  async function page(criteria, state) {
    // Untyped Date replacements in Sequelize/MySQL discard milliseconds. Keep the
    // validated UTC DATETIME(3) precision for snapshots and keyset boundaries.
    const sqlStamp = value => new Date(value).toISOString().replace('T', ' ').replace('Z', '');
    const replacements = { from: sqlStamp(criteria.from + 'T00:00:00Z'), to: sqlStamp(Date.parse(criteria.to) + 86400000),
      snapshot: sqlStamp(state.snapshot), action: criteria.action, userId: criteria.userId,
      clinicId: criteria.clinicId ?? null, appointmentId: criteria.appointmentId ?? null, patientId: criteria.patientId ?? null,
      consentId: criteria.consentId ?? null, lastAt: state.lastAt && sqlStamp(state.lastAt), lastId: state.lastId };
    const rows = await model.sequelize.query('SELECT /*+ MAX_EXECUTION_TIME(1500) */ event_id, occurred_at, body, digest, receipt '
      + 'FROM PlatformAuditEvents WHERE state=\'delivered\' AND delivered_at <= :snapshot AND occurred_at >= :from AND occurred_at < :to '
      + (criteria.action ? "AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.action'))=:action " : '')
      + (criteria.userId ? "AND (JSON_UNQUOTE(JSON_EXTRACT(body,'$.actor.id'))=:userId OR JSON_UNQUOTE(JSON_EXTRACT(body,'$.subjectUserId'))=:userId OR JSON_UNQUOTE(JSON_EXTRACT(body,'$.effectiveActor.id'))=:userId OR JSON_UNQUOTE(JSON_EXTRACT(body,'$.adminUserId'))=:userId) " : '')
      + (criteria.clinicId ? "AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.scope.type'))='clinic' AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.scope.id'))=:clinicId " : '')
      + (criteria.appointmentId ? "AND ((JSON_UNQUOTE(JSON_EXTRACT(body,'$.resource.type'))='appointment' AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.resource.id'))=:appointmentId) OR JSON_UNQUOTE(JSON_EXTRACT(body,'$.appointmentId'))=:appointmentId) " : '')
      + (criteria.patientId ? "AND (JSON_UNQUOTE(JSON_EXTRACT(body,'$.patientId'))=:patientId OR JSON_CONTAINS(body,JSON_QUOTE(:patientId),'$.patientIds')=1) " : '')
      + (criteria.consentId ? "AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.resource.type'))='consent' AND JSON_UNQUOTE(JSON_EXTRACT(body,'$.resource.id'))=:consentId " : '')
      + (state.lastAt ? 'AND (occurred_at < :lastAt OR (occurred_at = :lastAt AND event_id < :lastId)) ' : '')
      + 'ORDER BY occurred_at DESC,event_id DESC LIMIT 26', { replacements, type: model.sequelize.constructor.QueryTypes.SELECT, logging: false });
    return rows;
  }
  return {
    async read({ actorId, sessionRef, query }) {
      const denied = async (reason, code, status) => {
        try { await audit.append({ version: 3, eventId: randomUUID(), correlationId: randomUUID(), occurredAt: now().toISOString(),
          action: 'audit.records.read', stage: 'completed', outcome: 'denied', reason, actor: { type: 'user', id: String(actorId) },
          sessionRef: typeof sessionRef === 'string' && UUID.test(sessionRef) ? sessionRef : null,
          scope: { type: 'platform', id: null }, criteria: null, resultCount: 0, resultDigest: null, capturePolicy: 'audit-view-v1' }); }
        catch { fail('audit_view_unavailable', 503); }
        fail(code, status);
      };
      if (!isGlobalAdmin(actorId)) return denied('access_denied', 'technical_admin_required', 403);
      if (typeof sessionRef !== 'string' || !UUID.test(sessionRef)) return denied('access_denied', 'managed_session_required', 403);
      let criteria; let state;
      const appointmentFilters = appointmentFiltersEnabled();
      const clinicalActions = clinicalActionsEnabled();
      const clinicalAccess = clinicalAccessEnabled();
      const scheduleAudit = scheduleEnabled();
      try {
        const filterKeys = [...(appointmentFilters || clinicalActions ? APPOINTMENT_FILTER_KEYS : []),
          ...(clinicalActions ? CLINICAL_FILTER_KEYS : [])];
        if (!query || Object.keys(query).some(key => !['from', 'to', 'action', 'userId', 'cursor', ...filterKeys].includes(key))) throw Error();
        criteria = criteriaFor({ from: query.from, to: query.to, action: query.action || null, userId: query.userId || null,
          ...Object.fromEntries(filterKeys.filter(key => Object.hasOwn(query, key)).map(key => [key, query[key]])) });
        state = query.cursor ? codec.open(query.cursor, String(actorId), sessionRef, criteria, now().getTime())
          : { actorId: String(actorId), sessionRef, criteria, snapshot: now().toISOString(), expiresAt: now().getTime() + 600000, lastAt: null, lastId: null };
      } catch { return denied('query_invalid', 'audit_query_invalid', 400); }
      const base = { version: 3, eventId: randomUUID(), correlationId: randomUUID(), occurredAt: now().toISOString(),
        action: 'audit.records.read', stage: 'attempted', outcome: 'unknown', reason: 'query_requested',
        actor: { type: 'user', id: String(actorId) }, sessionRef, scope: { type: 'platform', id: null }, criteria,
        resultCount: null, resultDigest: null, capturePolicy: 'audit-view-v1' };
      try {
        const health = await audit.health(now(), { includeUnresolved: false });
        if (health.pending >= 10000 || health.oldestAgeSeconds >= 3600) throw Error();
        await audit.append(base);
      } catch { fail('audit_view_unavailable', 503); }
      let rows; let verified; let nextCursor;
      try {
        const indexed = await page(criteria, state); rows = indexed.slice(0, 25);
        const refs = rows.map(row => { unpack(row); return receiptFor(row, typeof row.receipt === 'string' ? JSON.parse(row.receipt) : row.receipt); });
        const result = refs.length ? await reader.read({ requestId: base.correlationId, mode: 'confirmed', actorId: String(actorId), sessionRef, refs }) : { results: [] };
        if (result.results.length !== refs.length) throw Error('audit_integrity_invalid');
        verified = result.results.map((v, i) => {
          if (v.status !== 'verified') throw Object.assign(Error(v.error), { code: v.error });
          if (v.body !== rows[i].body || JSON.stringify(v.receipt) !== JSON.stringify(refs[i])) throw Object.assign(Error('audit_integrity_invalid'), { code: 'audit_integrity_invalid' });
          return unpack({ body: v.body, digest: refs[i].digest }).event;
        });
        const last = rows.at(-1); nextCursor = indexed.length > 25 ? codec.seal({ ...state, lastAt: new Date(last.occurred_at).toISOString(), lastId: last.event_id }) : null;
        await audit.append({ ...base, eventId: randomUUID(), occurredAt: now().toISOString(), stage: 'completed', outcome: 'success',
          reason: 'records_verified', resultCount: verified.length, resultDigest: createHash('sha256').update(JSON.stringify(refs)).digest('hex') });
      } catch (error) {
        try { await audit.append({ ...base, eventId: randomUUID(), occurredAt: now().toISOString(), stage: 'completed', outcome: 'error',
          reason: error?.code === 'audit_integrity_invalid' ? 'integrity_invalid' : 'reader_unavailable', resultCount: 0, resultDigest: null }); } catch {}
        fail('audit_view_unavailable', 503);
      }
      return { version: 1, status: 'available', criteria, snapshot: state.snapshot, nextCursor,
        coverage: 'confirmed_platform_index_only', ...(appointmentFilters || clinicalActions ? { appointmentFilters: true } : {}),
        ...(clinicalActions ? { clinicalActions: true } : {}), ...(clinicalAccess ? { clinicalAccess: true } : {}),
        ...(scheduleAudit ? { scheduleAudit: true } : {}),
        events: verified.map(v => ({ eventId: v.eventId, occurredAt: v.occurredAt,
          action: v.action, stage: v.stage, outcome: v.outcome, reason: v.reason, actorType: v.actor.type, actorId: v.actor.id,
          correlationId: v.correlationId,
          ...(v.version === 33 ? { appointmentDeletion: { appointmentId: v.resource.id, clinicId: v.scope.id, previousStatus: v.previousStatus } } : {}),
          ...([34, 35, 36].includes(v.version) ? { clinicalAction: { resource: v.resource, patientId: v.patientId, appointmentId: v.appointmentId,
            previousStatus: v.previousStatus, nextStatus: v.nextStatus } } : {}),
          delegation: v.version === 27 ? { adminUserId: v.adminUserId, effectiveUserId: v.effectiveActor.id,
            delegationId: v.delegationId, parentSessionRef: v.parentSessionRef, requestCorrelationId: v.requestCorrelationId,
            runtimeNamespace: v.runtimeNamespace, expiresAt: v.expiresAt, http: v.http, socket: v.socket, job: v.job, sourceEvent: v.sourceEvent } : null,
          businessProfileAssociation: v.version === 31 ? { attemptId: v.correlationId, mappingId: v.mappingId, previousMappingId: v.previousMappingId, assetRef: v.assetRef, previousAssetRef: v.previousAssetRef, state: v.state } : null,
          businessProfileMutation: v.version === 25 ? { operationRef: v.operationRef, mappingId: v.mappingId,
            assetRef: v.assetRef, family: v.family, executionRef: v.executionRef, nodeRef: v.nodeRef,
            initiatorUserId: v.initiatorUserId, clinicCount: v.clinicCount } : null,
          whatsappAuthorization: v.version === 15 ? { requestRef: v.requestRef } : null,
          metaOAuth: v.version === 22 ? { requestRef: v.correlationId, clinicCount: v.clinicCount } : null,
          metaDiscovery: v.version === 23 ? { flowRef: v.flowRef, clinicCount: v.clinicCount, assetCount: v.assetCount } : null,
          metaActiveInventory: v.version === 32 ? { enrollmentRef: v.enrollmentRef, credentialVersionRef: v.credentialVersionRef, epoch: v.epoch, clinicCount: v.clinicCount, assetCount: v.assetCount } : null,
          metaEnrollment: v.version === 24 ? { requestRef: v.requestRef, flowRef: v.flowRef, clinicCount: v.clinicCount, assetCount: v.assetCount, state: v.state } : null,
          metaCredentialRenewal: v.version === 28 ? { requestRef: v.requestRef, enrollmentRef: v.enrollmentRef, epoch: v.epoch, clinicCount: v.clinicCount, assetCount: v.assetCount } : null,
          metaBusinessContinuity: [29,30].includes(v.version) ? { requestRef:v.requestRef,enrollmentRef:v.enrollmentRef,previousEnrollmentRef:v.previousEnrollmentRef,epoch:v.epoch,clinicCount:v.clinicCount,assetCount:v.assetCount } : null,
          metaRevocation: v.version === 21 ? { assetRef: v.assetRef, clinicCount: v.affectedClinicCount } : null,
          metaAccessCheck: v.version === 20 ? { assetRef: v.assetRef, mappingId: v.mappingId, clinicCount: v.clinicCount, operation: v.operation } : null,
          googleReceiptReview: v.version === 19 ? { assetRef: v.assetRef, mappingId: v.mappingId, clinicCount: v.clinicCount,
            family: v.family, submissionRef: v.submissionRef, resultCount: v.resultCount, resultState: v.resultState } : null,
          googleDestinationList: v.version === 18 && v.action === 'integration.google_ads.destination_list'
            ? { assetRef: v.assetRef, mappingId: v.mappingId, clinicCount: v.clinicCount, resultCount: v.resultCount } : null,
          googleDestinations: v.version === 18 && v.action === 'integration.google_ads.destinations' ? { planRef: v.planRef, authorizationRef: v.authorizationRef,
            requestRef: v.requestRef, relatedCommandRef: v.relatedCommandRef, initiatorSessionRef: v.initiatorSessionRef,
            assetRef: v.assetRef, mappingId: v.mappingId, family: v.family, receiptState: v.receiptState,
            eventCount: v.eventCount, clinicCount: v.clinicCount } : null,
          adsActionPlan: v.version === 17 ? { planRef: v.planRef, requestRef: v.requestRef, relatedCommandRef: v.relatedCommandRef,
            initiatorSessionRef: v.initiatorSessionRef, assetRef: v.assetRef, mappingId: v.mappingId, family: v.family, mode: v.mode,
            receiptState: v.receiptState, closed: v.closed, eventCount: v.eventCount, clinicCount: v.clinicCount } : null,
          adsEnrollment: v.version === 16 ? { requestRef: v.requestRef, assetRef: v.assetRef, mappingId: v.mappingId,
            state: v.state, clinicCount: v.clinicCount, clinicSetDigest: v.clinicSetDigest, cause: v.cause } : null,
          subjectUserId: v.subjectUserId || null, sessionRef: v.sessionRef, scopeType: v.scope.type, scopeId: v.scope.id,
          permission: v.version === 4 ? { featureKey: v.featureKey, roleCode: v.roleCode, previousEffect: v.previousEffect,
            requestedEffect: v.requestedEffect, authorizationBasis: v.authorizationBasis, scopeClinicCount: v.scopeClinicCount,
            authorizationPolicyVersion: v.authorizationPolicyVersion } : null,
          realtime: v.version === 5 ? { socketEvent: v.socketEvent, resourceType: v.resource.type, resourceId: v.resource.id, clinicIds: v.clinicIds } : null,
          patientRead: v.version === 6 ? { correlationId: v.correlationId, clinicIds: v.clinicIds, patientIds: v.patientIds,
            patientCount: v.patientCount, resultCount: v.resultCount, includesSensitive: v.includesSensitive,
            batchIndex: v.batchIndex, batchCount: v.batchCount, resultSetDigest: v.resultSetDigest } : null,
          integrationDisconnect: [7, 9, 11].includes(v.version) ? { correlationId: v.correlationId, provider: v.provider,
            connectionRef: v.connectionRef, assetRef: v.assetRef } : null,
          integrationMapping: v.version === 12 ? { correlationId: v.correlationId, provider: v.provider,
            connectionRef: v.connectionRef, assetRef: v.assetRef, mappingId: v.mappingId, previousState: v.previousState, state: v.state,
            previousScope: v.previousScope, previousClinicId: v.previousClinicId, clinicId: v.clinicId,
            affectedClinicCount: v.affectedClinicCount, affectedClinicHash: v.affectedClinicHash } : null,
          integrationOAuth: [8, 10].includes(v.version) ? { correlationId: v.correlationId, provider: v.provider,
            connectionRef: v.connectionRef, assetRef: v.assetRef,
            ...(v.version === 10 ? { clinicCount: v.clinicCount, clinicSetDigest: v.clinicSetDigest } : {}) } : null,
          verification: 's3_version_verified' })) };
    },
  };
}
let singleton;
module.exports = { createView, async read(input) {
  if (!process.env.PLATFORM_AUDIT_VIEW_ENABLED || process.env.PLATFORM_AUDIT_VIEW_ENABLED === 'false') {
    if (!isGlobalAdmin(input.actorId)) fail('technical_admin_required', 403);
    return { version: 1, status: 'disabled', events: [], nextCursor: null };
  }
  if (process.env.PLATFORM_AUDIT_VIEW_ENABLED !== 'true') fail('audit_view_unavailable', 503);
  if (!singleton) {
    const models = require('../../models'); const reader = require('./platformAudit.readerClient');
    singleton = createView({ model: models.PlatformAuditEvent,
      audit: require('./platformAudit.repository').createRepository(models.PlatformAuditEvent), reader,
      codec: cursorCodec(reader.privateFile(process.env.PLATFORM_AUDIT_VIEW_CURSOR_KEY_FILE)) });
  }
  return singleton.read(input);
} };

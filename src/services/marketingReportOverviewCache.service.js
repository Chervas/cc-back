'use strict';

const crypto = require('crypto');
const { Op, fn, col, where, json } = require('sequelize');
const db = require('../../models');
const jobRequestsService = require('./jobRequests.service');

const DAY_MS = 24 * 60 * 60 * 1000;
const OVERVIEW_CACHE_FRESH_TTL_MS = Math.max(
  60 * 60 * 1000,
  Math.min(7 * DAY_MS, Number(process.env.MARKETING_REPORT_OVERVIEW_CACHE_FRESH_TTL_MS || DAY_MS))
);
const OVERVIEW_CACHE_EXPIRES_TTL_MS = Math.max(
  OVERVIEW_CACHE_FRESH_TTL_MS,
  Math.min(14 * DAY_MS, Number(process.env.MARKETING_REPORT_OVERVIEW_CACHE_EXPIRES_TTL_MS || 3 * DAY_MS))
);
const OVERVIEW_CACHE_REFRESH_LEASE_MS = Math.max(
  5 * 60 * 1000,
  Math.min(2 * 60 * 60 * 1000, Number(process.env.MARKETING_REPORT_OVERVIEW_CACHE_REFRESH_LEASE_MS || 30 * 60 * 1000))
);
// Expire snapshots built before search attribution and profile recovery were added.
const OVERVIEW_CACHE_VERSION = `${process.env.MARKETING_REPORT_OVERVIEW_CACHE_VERSION || 'marketing-overview-v1'}-organic-profile-v3`;
const OVERVIEW_REFRESH_JOB_TYPE = 'marketing_reports_cache_refresh';

const {
  Clinica,
  MarketingReportOverviewCache,
} = db;

function stableStringify(value) {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function cleanString(value) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  return normalized || null;
}

function limitedString(value, maxLength) {
  const normalized = cleanString(value);
  return normalized ? normalized.slice(0, maxLength) : null;
}

function positiveInt(value) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function uniqueSortedIds(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map(positiveInt)
    .filter(Boolean))]
    .sort((left, right) => left - right);
}

function normalizeScope(scope = {}) {
  const clinicIds = uniqueSortedIds(scope.clinicIds);
  const groupId = positiveInt(scope.groupId);
  const type = cleanString(scope.scope) || (scope.isAll ? 'all' : (groupId ? 'group' : 'clinic'));
  const normalizedGroupId = type === 'group' ? groupId : null;
  return {
    type,
    all: !!scope.isAll || type === 'all',
    group_id: normalizedGroupId,
    clinic_ids: clinicIds,
  };
}

function validDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function dateLabel(value) {
  const date = validDate(value);
  return date ? date.toISOString().slice(0, 10) : null;
}

function isoDate(value) {
  const date = validDate(value);
  return date ? date.toISOString() : null;
}

function rowValue(row, key) {
  if (!row) return null;
  if (typeof row.get === 'function') return row.get(key);
  return row[key];
}

function payloadFromRow(row) {
  const value = rowValue(row, 'payload');
  if (!value) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch (_) {
      return null;
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function currentReportVersion() {
  return OVERVIEW_CACHE_VERSION + (process.env.SC_ANALYTICS_READ_ENABLED === 'true' ? '-sc-property-v2' : '');
}

function buildOverviewCacheIdentity({
  scope,
  range,
  section = 'overview',
  reportVersion = currentReportVersion(),
  contextKey = null,
}) {
  const normalizedScope = normalizeScope(scope);
  const normalized = {
    report_version: cleanString(reportVersion),
    section: cleanString(section) || 'overview',
    scope: normalizedScope,
    period_start: dateLabel(range?.start || range?.startLabel),
    period_end: dateLabel(range?.end || range?.endLabel),
    comparison_start: dateLabel(range?.previous?.start || range?.previous?.startLabel),
    comparison_end: dateLabel(range?.previous?.end || range?.previous?.endLabel),
    ...(contextKey ? { context_key: contextKey } : {}),
  };
  if (!normalized.report_version || !normalized.period_start || !normalized.period_end) {
    throw new Error('La identidad persistente del informe está incompleta');
  }
  if (!normalized.comparison_start || !normalized.comparison_end) {
    throw new Error('La identidad persistente del informe necesita periodo comparativo');
  }

  return {
    cache_key: sha256(stableStringify(normalized)),
    report_version: limitedString(normalized.report_version, 96),
    section: limitedString(normalized.section, 32) || 'overview',
    scope_key: sha256(stableStringify(normalizedScope)),
    scope_type: limitedString(normalizedScope.type, 32),
    scope_payload: { ...normalizedScope, ...(contextKey ? { cache_context: contextKey } : {}) },
    primary_clinic_id: normalizedScope.clinic_ids.length === 1 ? normalizedScope.clinic_ids[0] : null,
    group_id: normalizedScope.group_id,
    period_start: normalized.period_start,
    period_end: normalized.period_end,
    comparison_start: normalized.comparison_start,
    comparison_end: normalized.comparison_end,
  };
}

function cacheDefaults(identity) {
  return {
    ...identity,
    payload: null,
    generated_at: null,
    data_cutoff_at: null,
    fresh_until: null,
    expires_at: null,
    refresh_state: 'idle',
    refresh_lock_token: null,
    refresh_locked_until: null,
    last_refresh_started_at: null,
    last_refresh_finished_at: null,
    last_refresh_error: null,
  };
}

function identityFromRow(row) {
  if (!row) return null;
  return {
    cache_key: rowValue(row, 'cache_key'),
    report_version: rowValue(row, 'report_version'),
    section: rowValue(row, 'section') || 'overview',
    scope_key: rowValue(row, 'scope_key'),
    scope_type: rowValue(row, 'scope_type'),
    scope_payload: rowValue(row, 'scope_payload') || {},
    primary_clinic_id: positiveInt(rowValue(row, 'primary_clinic_id')),
    group_id: positiveInt(rowValue(row, 'group_id')),
    period_start: rowValue(row, 'period_start'),
    period_end: rowValue(row, 'period_end'),
    comparison_start: rowValue(row, 'comparison_start'),
    comparison_end: rowValue(row, 'comparison_end'),
  };
}

function overviewCacheStatus(row, now = new Date()) {
  if (!payloadFromRow(row) || !validDate(rowValue(row, 'generated_at'))) return 'miss';
  const nowMs = validDate(now)?.getTime() ?? Date.now();
  const freshUntil = validDate(rowValue(row, 'fresh_until'));
  const expiresAt = validDate(rowValue(row, 'expires_at'));
  if (freshUntil && nowMs < freshUntil.getTime()) return 'fresh';
  if (expiresAt && nowMs < expiresAt.getTime()) return 'stale';
  return 'expired';
}

function refreshInProgress(row, now = new Date()) {
  const lockedUntil = validDate(rowValue(row, 'refresh_locked_until'));
  return rowValue(row, 'refresh_state') === 'refreshing'
    && !!lockedUntil
    && lockedUntil.getTime() > (validDate(now)?.getTime() ?? Date.now());
}

function withOverviewCacheMetadata(payload, row, {
  now = new Date(),
  status = overviewCacheStatus(row, now),
  refreshPending = null,
  refreshAvailable = null,
  reportVersion = null,
} = {}) {
  const source = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const inProgress = refreshPending === null ? refreshInProgress(row, now) : !!refreshPending;
  return {
    ...source,
    cache: {
      type: 'marketing_report_overview',
      status,
      generated_at: isoDate(rowValue(row, 'generated_at')),
      data_cutoff_at: isoDate(rowValue(row, 'data_cutoff_at')),
      fresh_until: isoDate(rowValue(row, 'fresh_until')),
      expires_at: isoDate(rowValue(row, 'expires_at')),
      refresh_available: refreshAvailable === null
        ? status !== 'fresh' && !inProgress
        : !!refreshAvailable,
      refresh_in_progress: inProgress,
      report_version: cleanString(rowValue(row, 'report_version')) || cleanString(reportVersion) || OVERVIEW_CACHE_VERSION,
    },
  };
}

function isMissingCacheTableError(error) {
  const message = String(error?.message || '');
  return ['ER_NO_SUCH_TABLE', 'ER_BAD_FIELD_ERROR'].includes(error?.original?.code || error?.parent?.code || error?.code)
    || /MarketingReportOverviewCaches|Unknown column|doesn't exist/i.test(message);
}

// Call after the decision transaction commits. One atomic UPDATE both expires
// every affected period/version and revokes any reader/worker's outstanding lease.
async function invalidateOverviewCacheForScope({ clinicId, groupId = null } = {}, {
  model = MarketingReportOverviewCache,
} = {}) {
  const id = value => (typeof value === 'number' || typeof value === 'string' && /^[1-9]\d*$/.test(value))
    && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
  const clinic = id(clinicId);
  const group = groupId == null ? null : id(groupId);
  if (!clinic || groupId != null && !group) throw Object.assign(new Error('overview_cache_scope_invalid'), { code: 'overview_cache_scope_invalid' });
  if (!model) throw Object.assign(new Error('overview_cache_model_unavailable'), { code: 'overview_cache_model_unavailable' });
  const contains = (path, value) => where(fn('JSON_CONTAINS', col('scope_payload'), JSON.stringify(value), path), 1);
  const scopes = [
    { primary_clinic_id: clinic }, { scope_type: 'all' },
    where(json('scope_payload.type'), 'all'), where(json('scope_payload.scope'), 'all'),
    where(json('scope_payload.all'), 'true'), where(json('scope_payload.isAll'), 'true'),
    where(json('scope_payload.clinic_id'), String(clinic)), where(json('scope_payload.clinicId'), String(clinic)),
    // Normalized scopes, legacy camelCase scopes and direct ID arrays. Match
    // numbers and strings exactly: clinic 1 must never invalidate clinic 11.
    ...['$.clinic_ids', '$.clinicIds', '$'].flatMap(path => [contains(path, clinic), contains(path, String(clinic))]),
    ...(group ? [{ group_id: group }, where(json('scope_payload.group_id'), String(group)),
      where(json('scope_payload.groupId'), String(group))] : []),
  ];
  const [invalidated] = await model.update({
    payload: null, generated_at: null, data_cutoff_at: null, fresh_until: null, expires_at: null,
    refresh_state: 'invalidated', refresh_lock_token: crypto.randomUUID(), refresh_locked_until: null,
    last_refresh_error: null,
  }, { where: { [Op.or]: scopes } });
  return { invalidated };
}

function createOverviewCacheCoordinator({
  model = MarketingReportOverviewCache,
  now = () => new Date(),
  randomToken = () => crypto.randomUUID(),
  scheduleRefresh = null,
  validateIdentity = null,
  logger = console,
} = {}) {
  if (!model) throw new Error('MarketingReportOverviewCache model is required');

  async function find(identity, options = {}) {
    return model.findOne({
      where: { cache_key: identity.cache_key },
      ...(options.transaction ? { transaction: options.transaction } : {}),
      ...(options.lock ? { lock: options.lock } : {}),
    });
  }

  async function ensure(identity, options = {}) {
    try {
      const [row] = await model.findOrCreate({
        where: { cache_key: identity.cache_key },
        defaults: cacheDefaults(identity),
        ...(options.transaction ? { transaction: options.transaction } : {}),
      });
      return row;
    } catch (error) {
      if (error?.name !== 'SequelizeUniqueConstraintError') throw error;
      return find(identity, options);
    }
  }

  async function acquire(identity, observedRow = null) {
    const current = observedRow || await ensure(identity);
    const acquiredAt = now();
    const token = randomToken();
    const lockedUntil = new Date(acquiredAt.getTime() + OVERVIEW_CACHE_REFRESH_LEASE_MS);
    const expectedGeneratedAt = validDate(rowValue(current, 'generated_at'));
    const where = {
      cache_key: identity.cache_key,
      generated_at: expectedGeneratedAt || null,
      refresh_lock_token: rowValue(current, 'refresh_lock_token') || null,
      [Op.or]: [
        { refresh_locked_until: null },
        { refresh_locked_until: { [Op.lte]: acquiredAt } },
      ],
    };
    const [updated] = await model.update({
      ...identity,
      refresh_state: 'refreshing',
      refresh_lock_token: token,
      refresh_locked_until: lockedUntil,
      last_refresh_started_at: acquiredAt,
      last_refresh_error: null,
    }, { where });
    const row = await find(identity);
    return { acquired: updated === 1, token: updated === 1 ? token : null, row };
  }

  async function release(identity, token, error = null) {
    if (!token) return;
    const finishedAt = now();
    await model.update({
      refresh_state: error ? 'failed' : 'idle',
      refresh_locked_until: null,
      last_refresh_finished_at: finishedAt,
      last_refresh_error: error ? String(error?.message || error).slice(0, 4000) : null,
    }, {
      where: { cache_key: identity.cache_key, refresh_lock_token: token, refresh_state: 'refreshing' },
    });
  }

  async function persist(identity, payload, token = null) {
    if (!token) throw Object.assign(new Error('Se necesita un lease para persistir el informe'), { code: 'OVERVIEW_CACHE_REFRESH_LEASE_REQUIRED', status: 409 });
    const generatedAt = now();
    const update = {
      ...identity,
      payload: payload || {},
      generated_at: generatedAt,
      data_cutoff_at: validDate(payload?.lastUpdated) || generatedAt,
      fresh_until: new Date(generatedAt.getTime() + OVERVIEW_CACHE_FRESH_TTL_MS),
      expires_at: new Date(generatedAt.getTime() + OVERVIEW_CACHE_EXPIRES_TTL_MS),
      refresh_state: 'idle',
      // Retain the generation token after completion, so an invalidation or a
      // newer generation is detectable even when generated_at has equal precision.
      refresh_lock_token: token,
      refresh_locked_until: null,
      last_refresh_finished_at: generatedAt,
      last_refresh_error: null,
    };
    const [updated] = await model.update(update, {
      where: { cache_key: identity.cache_key, refresh_lock_token: token, refresh_state: 'refreshing' },
    });
    const stored = await find(identity);
    if (updated !== 1 || !stored || rowValue(stored, 'refresh_lock_token') !== token
      || rowValue(stored, 'refresh_state') !== 'idle') {
      const error = new Error('Se perdió el lease antes de persistir el informe');
      error.code = 'OVERVIEW_CACHE_REFRESH_LEASE_LOST';
      error.status = 409;
      throw error;
    }
    return stored;
  }

  async function generateAndPersist(identity, token, generate) {
    try {
      await validateIdentity?.(identity);
      if (!token) throw Object.assign(new Error('Se necesita un lease para generar el informe'), { code: 'OVERVIEW_CACHE_REFRESH_LEASE_REQUIRED', status: 409 });
      const payload = await generate();
      await validateIdentity?.(identity);
      const stored = await persist(identity, payload, token);
      return withOverviewCacheMetadata(payloadFromRow(stored), stored, { now: now() });
    } catch (error) {
      await release(identity, token, error).catch(() => {});
      throw error;
    }
  }

  const refreshPendingError = () => Object.assign(new Error('Otro proceso está refrescando el informe'), {
    code: 'OVERVIEW_CACHE_REFRESH_BUSY', status: 503,
  });

  async function readOrGenerate({ identity, generate, forceRefresh = false, staleWhileRefresh = true, backgroundRefresh = false, waitForRefresh = false, requesterId = null, requesterScope = null }) {
    try {
      let row = await find(identity);
      let status = overviewCacheStatus(row, now());
      if (waitForRefresh && refreshInProgress(row, now())) throw refreshPendingError();

      if (!forceRefresh && status === 'fresh') {
        return withOverviewCacheMetadata(payloadFromRow(row), row, { now: now(), status });
      }

      if (!forceRefresh && status === 'stale' && staleWhileRefresh) {
        const lease = await acquire(identity, row);
        row = lease.row || row;
        status = overviewCacheStatus(row, now());
        if (status === 'fresh') {
          return withOverviewCacheMetadata(payloadFromRow(row), row, { now: now(), status });
        }
        if (status === 'stale' && lease.acquired && typeof scheduleRefresh === 'function') {
          try {
            await scheduleRefresh({ identity, token: lease.token, requesterId, requesterScope });
          } catch (error) {
            await release(identity, lease.token, error).catch(() => {});
            logger?.warn?.('No se pudo encolar refresco de informe persistente:', error?.message || error);
          }
        }
        // Invalidation can race either lease acquisition or queue submission.
        // Re-read before serving stale data; an invalidated row is a miss.
        row = await find(identity);
        status = overviewCacheStatus(row, now());
        if (status === 'fresh' || status === 'stale') return withOverviewCacheMetadata(payloadFromRow(row), row, { now: now(), status });
      }

      let lease = await acquire(identity, row);
      if (!lease.acquired) {
        const current = lease.row || await find(identity);
        const currentStatus = overviewCacheStatus(current, now());
        if ((waitForRefresh || forceRefresh && backgroundRefresh) && refreshInProgress(current, now())) throw refreshPendingError();
        if (currentStatus === 'fresh' || currentStatus === 'stale') {
          return withOverviewCacheMetadata(payloadFromRow(current), current, {
            now: now(),
            status: currentStatus,
            refreshPending: refreshInProgress(current, now()),
          });
        }
        // A revoked lease may have changed the row between observation and CAS.
        // Retry only against that new observation, before any generation starts.
        if (!refreshInProgress(current, now())) lease = await acquire(identity, current);
      }
      if (!lease.acquired || !lease.token) throw refreshPendingError();
      if (backgroundRefresh) {
        try {
          await scheduleRefresh({ identity, token: lease.token, requesterId, requesterScope, interactive: true });
        } catch (error) {
          await release(identity, lease.token, error);
          throw error;
        }
        throw refreshPendingError();
      }
      return await generateAndPersist(identity, lease.token, generate);
    } catch (error) {
      if (!backgroundRefresh && isMissingCacheTableError(error)) {
        logger?.warn?.('MarketingReportOverviewCaches no disponible; calculando informe sin caché persistente.');
        return {
          ...(await generate()),
          cache: {
            type: 'marketing_report_overview',
            status: 'bypass',
            generated_at: null,
            data_cutoff_at: null,
            fresh_until: null,
            expires_at: null,
            refresh_available: false,
            refresh_in_progress: false,
            report_version: OVERVIEW_CACHE_VERSION,
            unavailable: true,
          },
        };
      }
      throw error;
    }
  }

  async function claimForRefresh(identity, expectedToken = null) {
    const row = await find(identity);
    const currentToken = cleanString(rowValue(row, 'refresh_lock_token'));
    if (expectedToken && currentToken === expectedToken && refreshInProgress(row, now())) {
      return { acquired: true, reused: true, token: expectedToken, row };
    }
    // An enqueued job must not mint a new lease after its original one was
    // invalidated, replaced, or completed. A failed attempt may still retry.
    if (expectedToken && (currentToken !== expectedToken || !['refreshing', 'failed'].includes(rowValue(row, 'refresh_state')))) {
      return { acquired: false, reused: false, obsolete: true, token: null, row };
    }
    const lease = await acquire(identity, row);
    return { ...lease, reused: false };
  }

  return {
    find,
    ensure,
    acquire,
    release,
    persist,
    generateAndPersist,
    readOrGenerate,
    claimForRefresh,
  };
}

const overviewCache = MarketingReportOverviewCache
  ? createOverviewCacheCoordinator({
    model: MarketingReportOverviewCache,
    validateIdentity: identity => {
      if (identity.report_version !== limitedString(currentReportVersion(), 96)) {
        throw Object.assign(Error('sc_analytics_configuration_changed'), { code: 'sc_analytics_configuration_changed' });
      }
    },
    scheduleRefresh: async ({ identity, token, requesterId, requesterScope, interactive }) => jobRequestsService.enqueueUniqueJobRequest({
      type: OVERVIEW_REFRESH_JOB_TYPE,
      priority: interactive ? 'normal' : 'low',
      origin: 'marketing_reports_cache',
      dedupeScope: `marketing-report:${identity.cache_key}:${token}`,
      payload: {
        cacheKey: identity.cache_key,
        refreshToken: token,
        identity,
        prune: false,
        ...(requesterId ? { requesterId, requesterScope } : {}),
      },
      maxAttempts: 3,
    }),
  })
  : null;

function defaultReportEndDate(now = new Date()) {
  const date = validDate(now) || new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}

function defaultClinicScope(clinicId, groupId = null) {
  return {
    scope: 'clinic',
    isAll: false,
    groupId: positiveInt(groupId),
    clinicIds: [positiveInt(clinicId)].filter(Boolean),
    original: { clinicId: String(clinicId) },
  };
}

async function activeClinicRows({ clinicIds = null, limit = null } = {}) {
  const where = {};
  const normalizedIds = uniqueSortedIds(clinicIds);
  if (normalizedIds.length) where.id_clinica = { [Op.in]: normalizedIds };
  if (Object.prototype.hasOwnProperty.call(Clinica.rawAttributes || {}, 'estado_clinica')) {
    where[Op.or] = [
      { estado_clinica: true },
      { estado_clinica: null },
    ];
  }
  return Clinica.findAll({
    where,
    attributes: ['id_clinica', 'grupoClinicaId'],
    order: [['id_clinica', 'ASC']],
    ...(positiveInt(limit) ? { limit: positiveInt(limit) } : {}),
    raw: true,
  });
}

async function refreshOverviewSnapshots({
  buildOverviewPayload,
  buildRange,
  prepareOverviewSnapshot,
  cacheKey = null,
  identity = null,
  refreshToken = null,
  requesterId = null,
  requesterScope = null,
  clinicIds = null,
  limit = null,
  section = 'overview',
  now = new Date(),
  prune = true,
} = {}) {
  try {
    if (typeof buildOverviewPayload !== 'function' || typeof buildRange !== 'function') {
      throw new Error('refreshOverviewSnapshots requires buildOverviewPayload and buildRange');
    }
    if (!overviewCache) {
      return { status: 'completed', processed: 0, skipped: true, reason: 'cache_model_unavailable' };
    }

    const deleted = prune ? await cleanupOverviewCache() : 0;

    if (cacheKey) {
      const requestedIdentity = identity && typeof identity === 'object'
        ? identity
        : identityFromRow(await overviewCache.find({ cache_key: cacheKey }));
      if (!requestedIdentity) {
        return { status: 'completed', processed: 0, deleted, skipped: true, reason: 'cache_identity_not_found' };
      }
      if (requestedIdentity.cache_key !== cacheKey) {
        return { status: 'failed', retryable: false, error_message: 'La identidad del snapshot de informe ha cambiado' };
      }
      // An enqueued refresh may outlive a source switch or its rollback. Never
      // write data from the new source into a cache identity for the old one.
      if (requestedIdentity.report_version !== limitedString(currentReportVersion(), 96)) {
        if (refreshToken) await overviewCache.release(requestedIdentity, refreshToken);
        return { status: 'completed', processed: 0, skipped: true, reason: 'cache_source_version_changed' };
      }
      const range = buildRange(requestedIdentity.period_start, requestedIdentity.period_end, 30);
      const cachedScope = scopeFromCacheIdentity(requestedIdentity);
      const resolveRequesterScope = async () => {
        if (requesterId === null) return cachedScope;
        if (!Number.isSafeInteger(requesterId) || requesterId < 1 || typeof requesterScope !== 'string' || cachedScope.isAll) return null;
        const liveScope = await require('../lib/clinicScope').resolveClinicScope(requesterScope);
        if (!liveScope.isValid || JSON.stringify(normalizeScope(liveScope)) !== JSON.stringify(normalizeScope(cachedScope))) return null;
        const allowed = await require('../lib/marketingScopeAccess').hasMarketingClinicScopeAccess({ userId: requesterId, clinicIds: liveScope.clinicIds });
        return allowed ? liveScope : null;
      };
      // In a multi-clinic selection the first mapping wins during deduplication.
      // Rebuild using the same ordered scope as the authorised HTTP request.
      const scope = await resolveRequesterScope();
      if (!scope) {
        if (refreshToken) await overviewCache.release(requestedIdentity, refreshToken);
        return { status: 'completed', processed: 0, deleted, skipped: true, reason: 'cache_scope_changed' };
      }
      const prepared = await prepareCurrentSnapshot(prepareOverviewSnapshot, { scope, range, section: requestedIdentity.section, userId: requesterId });
      if (prepared.identity.cache_key !== cacheKey) {
        if (refreshToken) await overviewCache.release(requestedIdentity, refreshToken);
        return { status: 'completed', processed: 0, deleted, skipped: true, reason: 'cache_context_changed' };
      }
      const claim = await overviewCache.claimForRefresh(requestedIdentity, refreshToken);
      if (claim.obsolete) return { status: 'completed', processed: 0, deleted, skipped: true, reason: 'cache_refresh_superseded' };
      if (!claim.acquired || !claim.token) {
        return {
          status: 'waiting',
          backoffMs: 60 * 1000,
          error: new Error('Otro worker está refrescando este informe'),
        };
      }
      await overviewCache.generateAndPersist(requestedIdentity, claim.token, async () => {
        const report = await prepared.generate();
        if (!await resolveRequesterScope()) throw Object.assign(Error('scope_forbidden'), { code: 'scope_forbidden', status: 403 });
        return report;
      });
      await prepared.validate();
      return {
        status: 'completed',
        processed: 1,
        deleted,
        refreshed: [{ cacheKey }],
      };
    }

    const end = defaultReportEndDate(now);
    const start = new Date(end.getTime() - (29 * DAY_MS));
    const range = buildRange(start, end, 30);
    const clinics = await activeClinicRows({ clinicIds, limit });
    const refreshed = [];
    const errors = [];

    for (const clinic of clinics) {
      const scope = defaultClinicScope(clinic.id_clinica, clinic.grupoClinicaId);
      try {
        const prepared = await prepareCurrentSnapshot(prepareOverviewSnapshot, { scope, range, section });
        const snapshotIdentity = prepared.identity;
        await prepared.read({ forceRefresh: true, staleWhileRefresh: false });
        refreshed.push({
          clinicId: Number(clinic.id_clinica),
          cacheKey: snapshotIdentity.cache_key,
        });
      } catch (error) {
        errors.push({
          clinicId: Number(clinic.id_clinica),
          error: error.message || String(error),
        });
      }
    }

    return {
      status: errors.length && !refreshed.length ? 'failed' : 'completed',
      processed: refreshed.length,
      deleted,
      errors,
      refreshed,
    };
  } catch (error) {
    if (isMissingCacheTableError(error)) {
      return { status: 'completed', processed: 0, skipped: true, reason: 'cache_table_unavailable' };
    }
    throw error;
  }
}

function scopeFromCacheIdentity(identity) {
  const value = identity.scope_payload || {};
  const type = value.type || value.scope || identity.scope_type;
  const groupId = value.group_id || value.groupId || null;
  const clinicIds = uniqueSortedIds(value.clinic_ids || value.clinicIds);
  return {
    scope: type,
    isAll: value.all === true || value.isAll === true,
    groupId,
    clinicIds,
    original: { clinicId: type === 'group' ? `group:${groupId}` : type === 'all' ? 'all' : clinicIds.join(',') },
  };
}

async function prepareCurrentSnapshot(prepare, input) {
  if (typeof prepare !== 'function') throw Object.assign(Error('overview_cache_context_required'), { status: 503 });
  return prepare(input);
}

async function cleanupOverviewCache({ retentionDays = 7, now = new Date() } = {}) {
  if (!MarketingReportOverviewCache) return 0;
  const safeRetentionDays = Math.max(2, Math.min(30, Number(retentionDays) || 7));
  const cutoff = new Date((validDate(now)?.getTime() ?? Date.now()) - (safeRetentionDays * DAY_MS));
  try {
    return await MarketingReportOverviewCache.destroy({
      where: {
        [Op.or]: [
          { expires_at: { [Op.lt]: cutoff } },
        {
          report_version: { [Op.ne]: OVERVIEW_CACHE_VERSION },
          expires_at: { [Op.lt]: now },
        },
        { scope_type: 'clinic', group_id: { [Op.ne]: null } },
        { payload: null, created_at: { [Op.lt]: cutoff } },
      ],
    },
    });
  } catch (error) {
    if (isMissingCacheTableError(error)) return 0;
    throw error;
  }
}

module.exports = {
  DAY_MS,
  OVERVIEW_CACHE_FRESH_TTL_MS,
  OVERVIEW_CACHE_EXPIRES_TTL_MS,
  OVERVIEW_CACHE_REFRESH_LEASE_MS,
  OVERVIEW_CACHE_VERSION,
  OVERVIEW_REFRESH_JOB_TYPE,
  buildOverviewCacheIdentity,
  overviewCacheStatus,
  refreshInProgress,
  withOverviewCacheMetadata,
  createOverviewCacheCoordinator,
  overviewCache,
  refreshOverviewSnapshots,
  cleanupOverviewCache,
  invalidateOverviewCacheForScope,
  __testing: {
    stableStringify,
    normalizeScope,
    payloadFromRow,
    cacheDefaults,
    activeClinicRows,
    defaultClinicScope,
    scopeFromCacheIdentity,
  },
};

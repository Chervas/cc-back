'use strict';

const { SESv2Client, SendEmailCommand } = require('@aws-sdk/client-sesv2');
const crypto = require('crypto');

function commercialExclusionReason(error) {
  if (error?.code === 'PATIENT_INCIDENT_COMMERCIAL_BLOCK') return error.code;
  if (error?.code === 'AUTOMATION_COMMUNICATIONS_RESTRICTED' && error.details?.reason_code === 'lopd_commercial_refused') {
    return error.details.reason_code;
  }
  return null;
}

function cleanString(value) {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function parseBool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function getConfig(env = process.env) {
  const provider = (cleanString(env.EMAIL_PROVIDER) || 'mock').toLowerCase();
  const brokerEnabled = env.EMAIL_BROKER_ENABLED === 'true';
  const brokerCohort = cleanString(env.EMAIL_BROKER_COHORT) || 'email-ses-v2';
  const region = cleanString(env.EMAIL_AWS_REGION) || cleanString(env.AWS_REGION) || 'eu-west-3';
  const accessKeyId = brokerEnabled ? null : cleanString(env.EMAIL_AWS_ACCESS_KEY_ID);
  const secretAccessKey = brokerEnabled ? null : cleanString(env.EMAIL_AWS_SECRET_ACCESS_KEY);
  const sessionToken = brokerEnabled ? null : cleanString(env.EMAIL_AWS_SESSION_TOKEN);
  const defaultFrom = cleanString(env.EMAIL_DEFAULT_FROM) || 'Clinicaclick <no-contestar@clinicaclick.com>';
  const defaultReplyTo = cleanString(env.EMAIL_DEFAULT_REPLY_TO);
  const transactionalConfigurationSet = cleanString(env.EMAIL_TRANSACTIONAL_CONFIGURATION_SET)
    || 'clinicaclick-transactional';
  const marketingConfigurationSet = cleanString(env.EMAIL_MARKETING_CONFIGURATION_SET)
    || 'clinicaclick-marketing-disabled';
  const configuredTimeoutMs = Number(env.EMAIL_PROVIDER_TIMEOUT_MS || 15000);
  const timeoutMs = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
    ? Math.max(1000, configuredTimeoutMs)
    : 15000;
  const recipientAllowlist = splitList(env.EMAIL_RECIPIENT_ALLOWLIST || env.EMAIL_SANDBOX_RECIPIENT_ALLOWLIST);

  return {
    provider,
    brokerEnabled,
    brokerCohort,
    region,
    enabled: parseBool(env.EMAIL_ENABLED, provider === 'mock'),
    marketingEnabled: parseBool(env.EMAIL_MARKETING_ENABLED, false),
    sesSandboxMode: parseBool(env.EMAIL_SES_SANDBOX_MODE, true),
    requireRecipientAllowlist: parseBool(env.EMAIL_REQUIRE_RECIPIENT_ALLOWLIST, recipientAllowlist.length > 0),
    recipientAllowlist,
    accessKeyIdConfigured: Boolean(accessKeyId),
    secretAccessKeyConfigured: Boolean(secretAccessKey),
    credentials: accessKeyId && secretAccessKey
      ? {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      }
      : undefined,
    defaultFrom,
    defaultReplyTo,
    transactionalConfigurationSet,
    marketingConfigurationSet,
    timeoutMs,
  };
}

function assertRecipientAllowed(to, config) {
  const normalized = String(to || '').trim().toLowerCase();
  if (!config.requireRecipientAllowlist) return;
  if (config.recipientAllowlist.includes(normalized)) return;
  const error = new Error('email_recipient_not_allowlisted');
  error.code = 'email_recipient_not_allowlisted';
  error.retryable = false;
  throw error;
}

function assertSesCredentials(config) {
  if (config.accessKeyIdConfigured && config.secretAccessKeyConfigured && config.credentials) return;
  const error = new Error('email_ses_credentials_missing');
  error.code = 'email_ses_credentials_missing';
  error.retryable = false;
  throw error;
}

function messageTagValue(value) {
  const normalized = String(value || '').trim().replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 256);
  return normalized || null;
}

function identityNameFromAddress(value) {
  const match = String(value || '').match(/<([^<>]+)>\s*$/) || [null, value];
  const address = String(match[1] || '').trim().toLowerCase();
  return address.split('@')[1] || null;
}

function mapStreamToConfigurationSet(stream, config) {
  if (String(stream || '').toLowerCase() === 'marketing') {
    return config.marketingConfigurationSet;
  }
  return config.transactionalConfigurationSet;
}

function buildClient(config) {
  return new SESv2Client({
    region: config.region,
    credentials: config.credentials,
    // SES SendEmail has no idempotency token. The outbox owns every safe retry.
    maxAttempts: 1,
  });
}

async function sendEmail(message, { env = process.env, beforeDispatch } = {}) {
  const config = getConfig(env);
  const isMarketing = String(message.stream || '').trim().toLowerCase() === 'marketing';
  if (!config.enabled) {
    const error = new Error('email_provider_disabled');
    error.code = 'email_provider_disabled';
    error.retryable = false;
    throw error;
  }

  if (isMarketing && !config.marketingEnabled) {
    const error = new Error('email_marketing_disabled');
    error.code = 'email_marketing_disabled';
    error.retryable = false;
    throw error;
  }

  const provider = String(config.provider || '').toLowerCase();
  if (config.brokerEnabled && provider !== 'ses') {
    throw Object.assign(new Error('email_broker_configuration_invalid'), { code: 'email_broker_configuration_invalid', retryable: false });
  }
  if (config.brokerEnabled && (!['email-ses-transactional-v1', 'email-ses-v2'].includes(config.brokerCohort)
    || config.brokerCohort === 'email-ses-transactional-v1'
      && (isMarketing || !['auth.email_verification', 'auth.password_reset'].includes(message.templateKey)))) {
    throw Object.assign(new Error('email_broker_configuration_invalid'), { code: 'email_broker_configuration_invalid', retryable: false });
  }
  if (provider === 'mock') {
    if (beforeDispatch) await beforeDispatch();
    return {
      provider: 'mock',
      providerMessageId: `mock_${crypto.randomUUID()}`,
      accepted: true,
      configurationSet: message.configurationSet || mapStreamToConfigurationSet(message.stream, config),
    };
  }

  if (provider !== 'ses') {
    const error = new Error('email_provider_not_supported');
    error.code = 'email_provider_not_supported';
    error.retryable = false;
    throw error;
  }

  if (isMarketing && !config.brokerEnabled) {
    throw Object.assign(new Error('email_marketing_broker_required'), {
      code: 'email_marketing_broker_required',
      retryable: false,
    });
  }
  if (!config.brokerEnabled) assertSesCredentials(config);
  let recipientPolicy = isMarketing ? 'marketing-consent' : 'allowlist';
  // The broker path must not turn a disabled local allowlist into unrestricted
  // recipients. Only the existing persisted-account policy can authorize MFA.
  const recipientConfig = config.brokerEnabled ? { ...config, requireRecipientAllowlist: true } : config;
  const contractMail=['dpd.signature_code','dpd.signed_copy'].includes(message.templateKey);
  if(contractMail){
    if(!config.brokerEnabled || !await require('./dpdMailGuard').allowed(message)) throw Object.assign(Error('dpd_recipient_unverified'),{code:'dpd_recipient_unverified',retryable:false});
    recipientPolicy='contract-signer';
  }
  try {
    if (!isMarketing && !contractMail) assertRecipientAllowed(message.to, recipientConfig);
  } catch (error) {
    if (error.code !== 'email_recipient_not_allowlisted') throw error;
    let authorized;
    try {
      authorized = await require('./authEmailRecipientPolicy.service').maySend(message, { env });
    } catch {
      throw Object.assign(Error('email_authentication_policy_unavailable'), {
        code: 'email_authentication_policy_unavailable', retryable: true,
      });
    }
    if (!authorized) throw error;
    recipientPolicy = 'registered-account';
  }
  const configurationSet = cleanString(message.configurationSet) || mapStreamToConfigurationSet(message.stream, config);
  if (config.brokerEnabled) {
    const snapshot = { ...message };
    return require('./emailBroker.service').createEmailBroker({ env }).send({
      outboxId: message.outboxId, attempt: message.deliveryAttempt, timeoutMs: config.timeoutMs,
      templateKey: message.templateKey, stream: message.stream, recipientPolicy,
      to: message.to, from: cleanString(message.from) || config.defaultFrom, replyTo: cleanString(message.replyTo),
      configurationSet, subject: message.subject, text: message.text || '', html: message.html || '',
      // V1 rejects this property entirely; deployed V2 requires explicit null
      // for transactional mail. Never discover the version by retrying a send.
      ...(isMarketing || config.brokerCohort === 'email-ses-v2' ? {
        identityName: isMarketing ? identityNameFromAddress(cleanString(message.from) || config.defaultFrom) : null,
      } : {}),
    }, { beforeDispatch: async () => {
      if (!getConfig(env).enabled) throw Object.assign(Error('email_provider_disabled'), { code: 'email_provider_disabled', retryable: false });
      if (beforeDispatch) {
        try { await beforeDispatch(); }
        catch (error) {
          if (commercialExclusionReason(error) || ['whatsapp_appointment_nonoperational_clinic_held', 'review_communication_scope_unverified'].includes(error?.code)) {
            error.retryable = false;
            throw error;
          }
          if (['email_outbox_no_longer_sending', 'email_recipient_suppressed', 'email_verification_no_longer_valid',
            'email_marketing_dispatch_paused', 'email_marketing_dispatch_cancelled'].includes(error?.code)) throw error;
          throw Object.assign(Error('email_delivery_guard_unavailable'), { code: 'email_delivery_guard_unavailable', retryable: true });
        }
      }
      if(contractMail && !await require('./dpdMailGuard').allowed(snapshot)) throw Object.assign(Error('dpd_recipient_unverified'),{code:'dpd_recipient_unverified',retryable:false});
      if (recipientPolicy === 'registered-account') {
        let authorized;
        try { authorized = await require('./authEmailRecipientPolicy.service').maySend(snapshot, { env }); }
        catch { throw Object.assign(Error('email_authentication_policy_unavailable'), { code: 'email_authentication_policy_unavailable', retryable: true }); }
        if (!authorized) throw Object.assign(Error('email_verification_no_longer_valid'), { code: 'email_verification_no_longer_valid', retryable: false });
      }
      if (env.EMAIL_BROKER_ENABLED !== 'true' || !getConfig(env).enabled) {
        throw Object.assign(Error('email_provider_disabled'), { code: 'email_provider_disabled', retryable: false });
      }
    } });
  }
  const client = buildClient(config);
  const body = {
    Text: { Data: message.text || '', Charset: 'UTF-8' },
  };
  if (message.html) {
    body.Html = { Data: message.html, Charset: 'UTF-8' };
  }
  const emailTags = [
    { Name: 'stream', Value: messageTagValue(message.stream || 'transactional') },
    { Name: 'template', Value: messageTagValue(message.templateKey || 'unknown') },
  ];
  const outboxTag = messageTagValue(message.outboxId);
  if (outboxTag) emailTags.push({ Name: 'cc_outbox', Value: outboxTag });
  const commandInput = {
    FromEmailAddress: cleanString(message.from) || config.defaultFrom,
    Destination: { ToAddresses: [message.to] },
    ConfigurationSetName: configurationSet || undefined,
    Content: {
      Simple: {
        Subject: { Data: message.subject, Charset: 'UTF-8' },
        Body: body,
      },
    },
    EmailTags: emailTags,
  };
  const replyTo = cleanString(message.replyTo);
  if (replyTo) {
    commandInput.ReplyToAddresses = [replyTo];
  }
  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), config.timeoutMs);
  try {
    const command = new SendEmailCommand(commandInput);
    if (beforeDispatch) await beforeDispatch();
    const response = await client.send(command, { abortSignal: abortController.signal });
    if (!cleanString(response.MessageId)) {
      const error = new Error('email_provider_response_missing_message_id');
      error.code = 'email_provider_response_missing_message_id';
      error.retryable = false;
      throw error;
    }
    return {
      provider: 'ses',
      providerMessageId: response.MessageId,
      accepted: true,
      configurationSet,
    };
  } finally {
    clearTimeout(timeout);
  }
}

function classifyProviderError(error) {
  const code = cleanString(error?.code) || cleanString(error?.name) || 'email_provider_error';
  const statusCode = Number(error?.$metadata?.httpStatusCode || 0);
  const errorText = `${code} ${cleanString(error?.message) || ''}`;
  const missingMessageId = code === 'email_provider_response_missing_message_id';
  const timedOut = code === 'AbortError' || /abort|timeout|timed.?out/i.test(errorText);
  const serverError = statusCode >= 500 && statusCode <= 599;
  const transportError = /econnreset|econnrefused|enotfound|eai_again|epipe|network|socket.?hang.?up|connection.?reset|broken.?pipe/i
    .test(errorText);
  if (missingMessageId || timedOut || serverError || transportError) {
    const unknownOutcomeCode = missingMessageId
      ? code
      : (serverError
        ? 'email_provider_server_error_unknown_outcome'
        : (timedOut
          ? 'email_provider_timeout_unknown_outcome'
          : 'email_provider_transport_unknown_outcome'));
    return {
      code: unknownOutcomeCode,
      retryable: false,
      message: unknownOutcomeCode,
    };
  }
  const retryable = error?.retryable === true
    || error?.$retryable?.throttling === true
    || /throttl|rate.?limit|too.?many/i.test(code)
    || statusCode === 429;
  return {
    code,
    retryable: error?.retryable === false ? false : Boolean(retryable),
    message: cleanString(error?.message) || code,
  };
}

function publicConfig(env = process.env) {
  const config = getConfig(env);
  const dataEncryptionKey = cleanString(env.EMAIL_DATA_ENCRYPTION_KEY);
  const webhookToken = cleanString(env.EMAIL_EVENT_WEBHOOK_TOKEN);
  return {
    provider: config.provider,
    brokerEnabled: config.brokerEnabled,
    brokerCohort: config.brokerCohort,
    brokerConfigured: config.brokerEnabled && require('./emailBroker.service').isConfigured(env),
    enabled: config.enabled,
    marketingEnabled: config.marketingEnabled,
    region: config.region,
    defaultFromConfigured: Boolean(config.defaultFrom),
    defaultReplyToConfigured: Boolean(config.defaultReplyTo),
    transactionalConfigurationSet: config.transactionalConfigurationSet,
    marketingConfigurationSet: config.marketingConfigurationSet,
    accessKeyIdConfigured: config.accessKeyIdConfigured,
    secretAccessKeyConfigured: config.secretAccessKeyConfigured,
    sesSandboxMode: config.sesSandboxMode,
    requireRecipientAllowlist: config.requireRecipientAllowlist,
    recipientAllowlistCount: config.recipientAllowlist.length,
    dataEncryptionConfigured: Boolean(dataEncryptionKey && dataEncryptionKey.length >= 16),
    eventWebhookConfigured: Boolean(webhookToken),
    timeoutMs: config.timeoutMs,
  };
}

module.exports = {
  getConfig,
  publicConfig,
  sendEmail,
  classifyProviderError,
  commercialExclusionReason,
  mapStreamToConfigurationSet,
  identityNameFromAddress,
};

'use strict';

const { Op } = require('sequelize');
const { resolveWhatsappChannelRole } = require('./whatsapp-channel-role');
const { normalizePhoneDigits } = require('./phone');
const { configuredClinicIds } = require('./intake-page-clinic');

function publicNumber(asset) {
  return normalizePhoneDigits(asset?.additionalData?.displayPhoneNumber
    || asset?.additionalData?.display_phone_number || asset?.metaAssetName);
}

// Public inbound destinations follow explicit clinic routing, not updatedAt:
// syncing templates or health must never turn a secondary into the web number.
function resolvePublicWhatsapp({ clinic, assets = [], bindings = [], configured = {} }) {
  const clinicId = Number(clinic.id_clinica);
  const inScope = assets.filter(a => [true, 1, '1'].includes(a.isActive)
    && a.assetType === 'whatsapp_phone_number'
    && (a.assignmentScope === 'group'
      ? Number(a.grupoClinicaId) === Number(clinic.grupoClinicaId) && Number(clinic.grupoClinicaId) > 0
      : Number(a.clinicaId) === clinicId));
  const saved = bindings.filter(b => Number(b.clinic_id) === clinicId && [true, 1, '1'].includes(b.is_active));
  const eligible = saved.length
    ? inScope.filter(a => saved.some(b => Number(b.asset_id) === Number(a.id)))
    : inScope.filter(a => !a.additionalData?.routing_disabled && !a.additionalData?.requireClinicSelection);
  const aliases = [...new Set(eligible.map(publicNumber).filter(Boolean))];
  // Observing a link already published by the site does not select a sender.
  // A clinic-owned asset can be recognized even when only another line has a
  // sending role. Shared assets still need their existing routing eligibility.
  const captureAliases = [...new Set(inScope.filter(a =>
    !a.additionalData?.routing_disabled
    && (eligible.includes(a) || (
      a.assignmentScope === 'clinic' && !a.additionalData?.requireClinicSelection
    ))
  ).map(publicNumber).filter(Boolean))];
  const chosen = normalizePhoneDigits(configured.public_whatsapp);
  if (configured.public_whatsapp != null && configured.public_whatsapp !== '') return {
    whatsapp: chosen && aliases.includes(chosen) ? chosen : null,
    whatsapp_source: chosen && aliases.includes(chosen) ? 'web_selection' : 'web_selection_unavailable',
    whatsapp_connected: Boolean(chosen && aliases.includes(chosen)), whatsapp_aliases: aliases,
    whatsapp_capture_aliases: captureAliases,
  };
  const bound = saved.filter(b => b.role === 'primary');
  const primary = saved.length
    ? eligible.filter(a => bound.some(b => Number(b.asset_id) === Number(a.id)))
    : eligible.filter(a => (resolveWhatsappChannelRole(a) || 'primary') === 'primary');
  const own = primary.filter(a => a.assignmentScope !== 'group');
  const numbers = [...new Set((own.length ? own : primary).map(publicNumber).filter(Boolean))];
  if (saved.length || inScope.length) return {
    whatsapp: numbers.length === 1 ? numbers[0] : null,
    whatsapp_source: numbers.length === 1 ? 'primary_routing' : 'routing_unavailable',
    whatsapp_connected: numbers.length === 1, whatsapp_aliases: aliases,
    whatsapp_capture_aliases: captureAliases,
  };
  const manual = normalizePhoneDigits(clinic.telefono_whatsapp);
  return {whatsapp: manual, whatsapp_source: manual ? 'clinic_manual' : null,
    whatsapp_connected: false, whatsapp_aliases: manual ? [manual] : [],
    whatsapp_capture_aliases: manual ? [manual] : []};
}

async function loadPublicWhatsappAssets({ models, clinicIds, groupId, transaction }) {
  const assets = await models.ClinicMetaAsset.findAll({
    where: { assetType: 'whatsapp_phone_number', isActive: true, [Op.or]: [
      { assignmentScope: 'clinic', clinicaId: { [Op.in]: clinicIds } },
      ...(groupId > 0 ? [{ assignmentScope: 'group', grupoClinicaId: groupId }] : []),
    ] }, attributes: ['id', 'clinicaId', 'grupoClinicaId', 'assignmentScope', 'assetType', 'isActive', 'metaAssetName',
      'phoneNumberId', 'additionalData'], raw: true, transaction,
  });
  const bindings = assets.length ? await models.WhatsappChannelBinding.findAll({
    where: { asset_id: { [Op.in]: assets.map(asset => asset.id) }, is_active: true },
    attributes: ['clinic_id', 'asset_id', 'role', 'is_active'], raw: true, transaction,
  }) : [];
  return { assets, bindings };
}

function publicWhatsappRoutes({ clinic, assets, bindings }) {
  const clinicId = Number(clinic.id_clinica);
  const { whatsapp_capture_aliases: aliases } = resolvePublicWhatsapp({ clinic, assets, bindings });
  const matches = new Map();
  for (const asset of assets) {
    const number = publicNumber(asset);
    if (!number || !aliases.includes(number)) continue;
    const owners = new Set(bindings.filter(binding => Number(binding.asset_id) === Number(asset.id))
      .map(binding => Number(binding.clinic_id)));
    const routed = asset.assignmentScope === 'clinic'
      ? Number(asset.clinicaId) === clinicId && (!owners.size || (owners.size === 1 && owners.has(clinicId)))
      : Number(asset.grupoClinicaId) === Number(clinic.grupoClinicaId) && owners.size === 1 && owners.has(clinicId);
    const existing = matches.get(number) || [];
    existing.push(routed ? asset : null);
    matches.set(number, existing);
  }
  return new Map([...matches].filter(([, values]) => values.length === 1 && values[0])
    .map(([number, [asset]]) => [number, asset]));
}

async function resolveGroupWhatsappOrigin({ models, config, phone }) {
  const groupId = Number(config?.group_id);
  const number = typeof phone === 'string' && /^\d{9,15}$/.test(phone) ? normalizePhoneDigits(phone) : null;
  if (config?.assignment_scope !== 'group' || !Number.isSafeInteger(groupId) || groupId <= 0 || !number) return null;
  const clinics = await models.Clinica.findAll({
    where: { grupoClinicaId: groupId, estado_clinica: true },
    attributes: ['id_clinica', 'grupoClinicaId', 'telefono_whatsapp'], raw: true,
  });
  if (!clinics.length) return null;
  const { assets, bindings } = await loadPublicWhatsappAssets({ models, clinicIds: clinics.map(clinic => clinic.id_clinica), groupId });
  const matchingAssets = assets.filter(asset => publicNumber(asset) === number);
  if (matchingAssets.length !== 1 || !/^[1-9][0-9]{0,29}$/.test(matchingAssets[0].phoneNumberId || '')) return null;
  // The relay signs the group and keeps the clicked number. Ownership comes from CRM, not a browser location hint.
  const allowed = new Set(configuredClinicIds(config));
  const clinic = clinics.find(candidate => (!allowed.size || allowed.has(Number(candidate.id_clinica)))
    && publicWhatsappRoutes({ clinic: candidate, assets: matchingAssets, bindings }).get(number) === matchingAssets[0]);
  return clinic ? { clinicId: Number(clinic.id_clinica), phoneId: matchingAssets[0].phoneNumberId } : null;
}

async function resolveClinicWhatsappOrigin({ models, config, clinicId, phone }) {
  if (config?.assignment_scope !== 'clinic' || Number(config.clinic_id) !== clinicId
    || !/^[0-9]{9,15}$/.test(phone || '')) return null;
  const clinic = await models.Clinica.findOne({ where: { id_clinica: clinicId, estado_clinica: true },
    attributes: ['id_clinica', 'grupoClinicaId', 'telefono_whatsapp'], raw: true });
  if (!clinic) return null;
  const { assets, bindings } = await loadPublicWhatsappAssets({ models, clinicIds: [clinicId], groupId: Number(clinic.grupoClinicaId) });
  const asset = publicWhatsappRoutes({ clinic, assets, bindings }).get(normalizePhoneDigits(phone));
  return /^[1-9][0-9]{0,29}$/.test(asset?.phoneNumberId || '') ? asset.phoneNumberId : null;
}

module.exports = { resolvePublicWhatsapp, loadPublicWhatsappAssets, publicWhatsappRoutes, resolveGroupWhatsappOrigin,
  resolveClinicWhatsappOrigin };

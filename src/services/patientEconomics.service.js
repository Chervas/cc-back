'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');
const db = require('../../models');
const whatsappService = require('./whatsapp.service');
const economicPrograms = require('../lib/economicProgramSnapshot');
const economicPromotions = require('../lib/economic-promotions');
const promotionContract = require('../lib/treatment-promotion-contract');
const economicPrices = require('../lib/economicPriceProfile');
const commercialPolicy = require('../lib/economic-commercial-policy');
const budgetAmounts = require('../lib/economicBudgetAcceptance');
const fiscalPrices = require('../lib/economicFiscalPriceSource');
const economicFinancing = require('../lib/economicFinancing');
const treatmentPrograms = require('./treatmentPrograms.service');

const {
  sequelize,
  EconomicBudget,
  EconomicBudgetVersion,
  EconomicBudgetEvent,
  EconomicBudgetSignatureRequest,
  WhatsappTemplate,
  WhatsappTemplateCatalog,
  ClinicEconomicTemplate,
  EconomicPayment,
  PatientWalletEntry,
  PatientVoucher,
  PatientVoucherMovement,
  PatientFiscalDocument,
  CitaPaciente,
  Paciente,
  PacienteClinica,
  Clinica,
  Tratamiento,
} = db;

const BUDGET_STATUSES = new Set([
  'draft',
  'presented',
  'accepted',
  'partially_accepted',
  'rejected',
  'expired',
  'superseded',
]);
const PAYMENT_MODES = new Set(['none', 'single', 'clinic_installments', 'external_financing', 'patient_balance']);
const PAYMENT_OPTION_MODES = new Set(['single', 'clinic_installments', 'external_financing', 'patient_balance']);
const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer', 'direct_debit', 'bizum', 'financing', 'insurance', 'other']);
const ACCEPTANCE_COLLECTION_METHODS = new Set([
  'pending',
  'cash',
  'card',
  'transfer',
  'direct_debit',
  'bizum',
  'financing',
  'patient_balance',
  'insurance',
  'other',
]);
const ACCEPTANCE_SEND_CHANNELS = new Set(['whatsapp', 'email', 'printed', 'none']);
const ACCEPTANCE_SIGNATURE_CHANNELS = new Set(['tablet', 'mobile', 'printed', 'not_required']);
const ACCEPTANCE_BANK_DATA_STATUSES = new Set(['not_required', 'pending', 'complete']);
const ACCEPTANCE_FINANCING_STATUSES = new Set(['pending_approval', 'approved', 'rejected', 'paid_by_finance']);
const BUDGET_SIGNATURE_CHANNELS = new Set(['whatsapp', 'email', 'custom_email', 'tablet']);
const BUDGET_SIGNATURE_STATUSES = new Set(['pending', 'sent', 'viewed', 'signed', 'cancelled', 'expired', 'failed']);
const BUDGET_SIGNATURE_PAYMENT_MODES = new Set(['patient_choice', ...PAYMENT_OPTION_MODES]);
const BUDGET_SIGNATURE_TYPES = new Set(['accept_full', 'accept_partial']);
const BUDGET_SIGNATURE_BANK_POLICIES = new Set(['defer', 'request_now']);
const BUDGET_SIGNATURE_WHATSAPP_TEMPLATE = 'clinicaclick_envio_presupuesto_firma';
const TEMPLATE_TYPES = new Set(['budget', 'invoice']);
const PRODUCT_TYPES = new Set(['treatment', 'voucher', 'pack']);
const FISCAL_DOCUMENT_TYPES = new Set(['receipt', 'invoice', 'credit_note']);
const AREA_ALIASES = {
  dental: ['dental', 'odontologia', 'odontología', 'odontologico', 'odontológico'],
  capilar: ['capilar', 'tricologia', 'tricología'],
  estetica: ['estetica', 'estética', 'medicina_estetica', 'medicina estética'],
  nutricion: ['nutricion', 'nutrición', 'dietetica', 'dietética'],
  psicologia: ['psicologia', 'psicología'],
  fisioterapia: ['fisioterapia', 'fisio'],
};

const BUILTIN_BUDGET_TEMPLATES = [
  {
    public_id: 'builtin-family',
    template_type: 'budget',
    name: 'Familiar',
    area_code: null,
    is_default: true,
    source: 'builtin',
    config: {
      header_variant: 'family',
      accent: 'primary',
      highlighted_block: 'clinic_installments',
      blocks: ['header', 'patient', 'services', 'single_payment', 'clinic_installments', 'financing', 'patient_balance', 'conditions'],
      block_visibility: {
        header: true,
        patient: true,
        services: true,
        single_payment: true,
        clinic_installments: true,
        financing: true,
        patient_balance: true,
        conditions: true,
      },
    },
  },
  {
    public_id: 'builtin-young',
    template_type: 'budget',
    name: 'Paciente joven',
    area_code: null,
    is_default: false,
    source: 'builtin',
    config: {
      header_variant: 'young',
      accent: 'primary',
      highlighted_block: 'financing',
      blocks: ['header', 'patient', 'services', 'financing', 'single_payment', 'conditions'],
      block_visibility: {
        header: true,
        patient: true,
        services: true,
        financing: true,
        single_payment: true,
        conditions: true,
      },
    },
  },
  {
    public_id: 'builtin-senior',
    template_type: 'budget',
    name: 'Paciente senior',
    area_code: null,
    is_default: false,
    source: 'builtin',
    config: {
      header_variant: 'senior',
      accent: 'neutral',
      highlighted_block: 'clinic_installments',
      blocks: ['header', 'patient', 'services', 'clinic_installments', 'single_payment', 'conditions'],
      block_visibility: {
        header: true,
        patient: true,
        services: true,
        clinic_installments: true,
        single_payment: true,
        conditions: true,
      },
    },
  },
  {
    public_id: 'builtin-clinical',
    template_type: 'budget',
    name: 'Clínico',
    area_code: null,
    is_default: false,
    source: 'builtin',
    config: {
      header_variant: 'clinical',
      accent: 'neutral',
      highlighted_block: 'services',
      blocks: ['header', 'patient', 'services', 'single_payment', 'clinic_installments', 'conditions'],
      block_visibility: {
        header: true,
        patient: true,
        services: true,
        single_payment: true,
        clinic_installments: true,
        conditions: true,
      },
    },
  },
];

const BUILTIN_INVOICE_TEMPLATE = {
  public_id: 'builtin-invoice-standard',
  template_type: 'invoice',
  name: 'Moderna',
  area_code: null,
  is_default: true,
  source: 'builtin',
  config: {
    renderer: 'modern',
    header_variant: 'modern',
    show_logo: true,
    show_payment_details: true,
    show_legal_footer: true,
    accent: 'neutral',
  },
};

const BUILTIN_COMPACT_INVOICE_TEMPLATE = {
  public_id: 'builtin-invoice-compact',
  template_type: 'invoice',
  name: 'Compacta',
  area_code: null,
  is_default: false,
  source: 'builtin',
  config: {
    renderer: 'compact',
    header_variant: 'compact',
    show_logo: true,
    show_payment_details: true,
    show_legal_footer: true,
    accent: 'neutral',
  },
};

function domainError(statusCode, code, message, details = null) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.code = code;
  if (details) error.details = details;
  return error;
}

function positiveInteger(value, field) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw domainError(400, 'invalid_positive_integer', `${field} no es válido.`, { field });
  }
  return parsed;
}

function optionalPositiveInteger(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function cleanString(value, maxLength = 255) {
  const normalized = String(value ?? '').replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, maxLength) : '';
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function numberValue(value) {
  return Number(value) || 0;
}

function dateOrNull(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function budgetSignatureTokenSecret() {
  return process.env.BUDGET_SIGNATURE_TOKEN_SECRET
    || process.env.CONSENT_PUBLIC_TOKEN_SECRET
    || process.env.JWT_SECRET
    || 'clinicaclick-dev-budget-signatures';
}

function getPublicBudgetBaseUrl() {
  return String(
    process.env.BUDGET_SIGNATURE_PUBLIC_BASE_URL
    || process.env.FRONTEND_PUBLIC_URL
    || process.env.FRONTEND_URL
    || 'http://localhost:4203'
  ).trim().replace(/\/+$/, '');
}

function addHours(date, hours) {
  const parsed = Number.parseInt(String(hours ?? 168), 10);
  const safeHours = Number.isFinite(parsed) && parsed > 0 ? parsed : 168;
  const base = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  return new Date(base.getTime() + safeHours * 60 * 60 * 1000);
}

function signBudgetSignatureToken(request, { channel = null, ttlHours = null } = {}) {
  const expiresInHours = Number.parseInt(String(ttlHours ?? 168), 10);
  return jwt.sign({
    type: 'economic_budget_signature_request',
    request_public_id: request.public_id,
    request_id: String(request.id),
    budget_public_id: request.snapshot_json?.budget?.public_id || null,
    channel: channel || request.channel,
  }, budgetSignatureTokenSecret(), {
    expiresIn: `${Number.isFinite(expiresInHours) && expiresInHours > 0 ? expiresInHours : 168}h`,
  });
}

function verifyBudgetSignatureToken(tokenRaw) {
  const token = cleanString(tokenRaw, 4096);
  if (!token) throw domainError(400, 'budget_signature_token_required', 'El enlace de firma no es válido.');
  try {
    const payload = jwt.verify(token, budgetSignatureTokenSecret());
    if (payload?.type !== 'economic_budget_signature_request' || !payload?.request_public_id) {
      throw domainError(401, 'invalid_budget_signature_token', 'El enlace de firma no es válido.');
    }
    return payload;
  } catch (error) {
    if (error.statusCode) throw error;
    throw domainError(
      401,
      error.name === 'TokenExpiredError' ? 'expired_budget_signature_token' : 'invalid_budget_signature_token',
      'El enlace de firma no es válido o ha caducado.',
    );
  }
}

function buildPublicBudgetSignatureUrl(token, baseUrl = null, route = 'public') {
  const resolvedBase = cleanString(baseUrl, 1000) || getPublicBudgetBaseUrl();
  const path = route === 'tablet' ? '/tablet/presupuestos/' : '/presupuestos/firma/';
  return `${resolvedBase.replace(/\/+$/, '')}${path}${encodeURIComponent(token)}`;
}

function hashSnapshot(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload || {}))
    .digest('hex');
}

function normalizeAreaCode(value) {
  const raw = cleanString(value, 50).toLowerCase();
  if (!raw) return '';
  const entry = Object.entries(AREA_ALIASES)
    .find(([, aliases]) => aliases.includes(raw));
  return entry?.[0] || raw;
}

function expandAreaCodes(values) {
  const expanded = new Set();
  for (const value of values) {
    const canonical = normalizeAreaCode(value);
    if (!canonical) continue;
    expanded.add(canonical);
    for (const alias of AREA_ALIASES[canonical] || []) expanded.add(alias);
  }
  return [...expanded];
}

function parseJson(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function mapPatientSnapshot(patient) {
  return {
    id: Number(patient.id_paciente),
    public_id: patient.public_id || null,
    name: [patient.nombre, patient.apellidos].filter(Boolean).join(' ').trim(),
    tax_id: patient.dni || null,
    email: patient.email || null,
    phone: patient.telefono_movil || null,
    address: null,
    postal_code: null,
    city: null,
    province: null,
    country: 'España',
  };
}

async function mapClinicSnapshot(clinic) {
  const avatar = await require('./clinicBranding.service').resolveClinicAvatar(clinic);
  clinic.effective_avatar_url = avatar.url;
  const fiscal = parseJson(clinic.datos_fiscales_clinica, {});
  return {
    id: Number(clinic.id_clinica),
    name: clinic.nombre_clinica || '',
    legal_name: fiscal.denominacion_social || fiscal.razon_social || clinic.nombre_clinica || '',
    tax_id: fiscal.cif_nif || fiscal.nif || fiscal.cif || fiscal.identificacion_fiscal || null,
    address: fiscal.billing_same_as_clinic === true ? clinic.direccion || null : fiscal.direccion_facturacion || fiscal.direccion || clinic.direccion || null,
    postal_code: fiscal.billing_same_as_clinic === true ? clinic.codigo_postal || null : fiscal.codigo_postal_facturacion || fiscal.codigo_postal || clinic.codigo_postal || null,
    city: fiscal.billing_same_as_clinic === true ? clinic.ciudad || null : fiscal.ciudad_facturacion || fiscal.ciudad || clinic.ciudad || null,
    province: fiscal.billing_same_as_clinic === true ? clinic.provincia || null : fiscal.provincia_facturacion || fiscal.provincia || clinic.provincia || null,
    country: fiscal.billing_same_as_clinic === true ? clinic.pais || 'España' : fiscal.pais_facturacion || fiscal.pais || clinic.pais || 'España',
    email: fiscal.email || clinic.email || null,
    phone: clinic.telefono || clinic.telefono_fijo || clinic.telefono_movil || null,
    logo_url: clinic.url_avatar || clinic.effective_avatar_url || null,
    bank_account: fiscal.iban || fiscal.numero_cuenta || null,
  };
}

async function resolvePatient(identifier) {
  const numericId = optionalPositiveInteger(identifier);
  const patient = numericId
    ? await Paciente.findByPk(numericId)
    : await Paciente.findOne({ where: { public_id: cleanString(identifier, 64) } });
  if (!patient) {
    throw domainError(404, 'patient_not_found', 'Paciente no encontrado.');
  }
  return patient;
}

async function loadContext(patientIdentifier, clinicId) {
  const resolvedClinicId = positiveInteger(clinicId, 'clinic_id');
  const [patient, clinic] = await Promise.all([
    resolvePatient(patientIdentifier),
    Clinica.findByPk(resolvedClinicId),
  ]);
  if (!clinic) throw domainError(404, 'clinic_not_found', 'Clínica no encontrada.');
  const isPrimaryClinic = Number(patient.clinica_id) === resolvedClinicId;
  const link = isPrimaryClinic
    ? true
    : await PacienteClinica.findOne({
      where: { paciente_id: patient.id_paciente, clinica_id: resolvedClinicId },
      attributes: ['id'],
    });
  if (!isPrimaryClinic && !link) {
    throw domainError(404, 'patient_not_in_clinic', 'El paciente no pertenece a esta clínica.');
  }
  return { clinicId: resolvedClinicId, patient, clinic };
}

function normalizeProductType(treatment) {
  const config = parseJson(treatment.clinical_config, {});
  const explicit = cleanString(
    config.product_type
    || config.commercial?.product_type
    || config.budget?.product_type,
    20
  ).toLowerCase();
  if (PRODUCT_TYPES.has(explicit)) return explicit;
  const normalizedName = cleanString(treatment.nombre, 255).toLowerCase();
  if (/\bbono\b/.test(normalizedName)) return 'voucher';
  if (/\bpack\b|\bpaquete\b/.test(normalizedName)) return 'pack';
  return 'treatment';
}

function normalizeTreatmentArea(treatment) {
  const config = parseJson(treatment.clinical_config, {});
  const raw = cleanString(config.medical_area_code || treatment.disciplina || 'general', 50)
    .toLowerCase()
    .replace(/\s+/g, '_');
  return normalizeAreaCode(raw) || raw;
}

function mapCatalogItem(treatment) {
  const config = parseJson(treatment.clinical_config, {});
  return {
    id: String(treatment.id_tratamiento),
    treatment_id: Number(treatment.id_tratamiento),
    code: treatment.codigo || `TR-${treatment.id_tratamiento}`,
    name: treatment.nombre,
    description: treatment.descripcion || '',
    area_code: normalizeTreatmentArea(treatment),
    specialty: treatment.especialidad || null,
    category: treatment.categoria || null,
    product_type: normalizeProductType(treatment),
    base_price: treatment.precio_base == null ? null : roundMoney(treatment.precio_base),
    standalone_sellable: require('../lib/treatment-commercial-policy').saleMode(treatment) === 'standalone',
    price_profile: economicPrices.profileFromTreatment(treatment),
    price_semantics: config.price_profile ? 'gross_tax_included' : 'existing_catalog_price',
    default_units: Math.max(1, Number(treatment.sesiones_defecto) || 1),
    unit_label: cleanString(config.commercial?.unit_label || config.unit_label, 40)
      || (Number(treatment.sesiones_defecto) > 1 ? 'sesiones' : 'unidad'),
    duration_minutes: Number(treatment.duracion_min) || 0,
    requires_tooth: !!treatment.requiere_pieza,
    requires_zone: !!treatment.requiere_zona,
    active: !!treatment.activo,
    origin: treatment.origen,
    recommended: !!config.commercial?.recommended,
    activation_rule: cleanString(config.voucher?.activation_rule, 30) || 'on_first_payment',
  };
}

function treatmentIsAvailableForClinic(treatment, context) {
  if (!treatment?.activo) return false;
  if (['draft', 'obsolete'].includes(parseJson(treatment.clinical_config, {}).catalog_status)) return false;
  const hiddenFor = parseJson(treatment.eliminado_por_clinica, []).map(Number);
  if (hiddenFor.includes(Number(context.clinicId))) return false;
  const origin = cleanString(treatment.origen, 30).toLowerCase();
  return origin === 'sistema'
    || (origin === 'clinica' && Number(treatment.clinica_id) === Number(context.clinicId))
    || (
      origin === 'grupo'
      && Number(treatment.grupo_clinica_id) === Number(context.clinic.grupoClinicaId)
    );
}

async function resolveCatalogItemForClinic(treatmentId, context) {
  if (!treatmentId) return null;
  const treatment = await Tratamiento.findByPk(treatmentId);
  if (!treatmentIsAvailableForClinic(treatment, context)) {
    throw domainError(
      400,
      'voucher_treatment_invalid',
      'El servicio seleccionado no está disponible en el catálogo de esta clínica.',
    );
  }
  require('../lib/treatment-commercial-policy').assertStandalone(treatment);
  return mapCatalogItem(treatment);
}

async function listCatalog({ clinicId, patientIdentifier, query = {} }) {
  const { clinic, patient } = await loadContext(patientIdentifier, clinicId);
  if (query.promotion_id) {
    const promotion = await require('./treatmentPromotions.service').quote({ clinic, ...promotionContract.reference(query) });
    const { base } = promotion;
    const item = base.kind === 'service'
      ? mapCatalogItem(await Tratamiento.findByPk(Number(base.id)))
      : economicPrograms.catalogItem(await treatmentPrograms.resolveForBudget({
        id: base.id, version: base.version, clinicId,
      }));
    return {
      patient: mapPatientSnapshot(patient), clinic: await mapClinicSnapshot(clinic),
      items: [{ ...item, id: 'promotion:' + promotion.id, name: promotion.name, description: base.name,
        category: 'Promociones', base_price: promotion.price, default_units: 1,
        promotion_id: promotion.id, promotion_version: promotion.version }],
      pagination: { page: 1, page_size: 1, total: 1, pages: 1 },
      filters: { categories: ['Promociones'], specialties: [] },
      capabilities: economicPrograms.integrationCapabilities({ programsAvailable: base.kind !== 'service' }),
    };
  }
  const clinicConfig = parseJson(clinic.configuracion, {});
  const groupId = optionalPositiveInteger(clinic.grupoClinicaId);
  const requestedArea = normalizeAreaCode(query.area_code || query.area);
  const configuredAreas = (Array.isArray(clinicConfig.disciplinas) ? clinicConfig.disciplinas : [])
    .map((item) => normalizeAreaCode(typeof item === 'object' ? item.code || item.codigo : item))
    .filter(Boolean);
  const scope = [
    { origen: 'clinica', clinica_id: clinic.id_clinica },
    { origen: 'sistema' },
  ];
  if (groupId) scope.push({ origen: 'grupo', grupo_clinica_id: groupId });
  const where = { activo: true, [Op.or]: scope };
  const search = cleanString(query.q, 120);
  if (search) {
    where[Op.and] = [{
      [Op.or]: [
        { nombre: { [Op.like]: `%${search}%` } },
        { codigo: { [Op.like]: `%${search}%` } },
        { descripcion: { [Op.like]: `%${search}%` } },
        { categoria: { [Op.like]: `%${search}%` } },
        { especialidad: { [Op.like]: `%${search}%` } },
      ],
    }];
  }
  if (requestedArea) {
    where.disciplina = { [Op.in]: expandAreaCodes([requestedArea]) };
  } else if (configuredAreas.length) {
    where.disciplina = { [Op.in]: expandAreaCodes(configuredAreas) };
  }
  if (query.category) where.categoria = cleanString(query.category, 100);
  if (query.specialty) where.especialidad = cleanString(query.specialty, 100);

  const treatments = await Tratamiento.findAll({
    where,
    order: [['nombre', 'ASC'], ['id_tratamiento', 'ASC']],
  });
  const clinicIdNumber = Number(clinic.id_clinica);
  let items = treatments
    .filter((treatment) => {
      if (['draft', 'obsolete'].includes(parseJson(treatment.clinical_config, {}).catalog_status)) return false;
      if (require('../lib/treatment-commercial-policy').saleMode(treatment) === 'program_component_only') return false;
      const hiddenFor = parseJson(treatment.eliminado_por_clinica, []);
      return !Array.isArray(hiddenFor) || !hiddenFor.map(Number).includes(clinicIdNumber);
    })
    .map(mapCatalogItem);
  // Opt-in only: legacy direct voucher-sale/import selectors expect numeric
  // treatment IDs and must not accidentally sell a program as one treatment.
  let programsAvailable = false;
  if (String(query.include_programs) === '1' && economicPrograms.economicsEnabled()) {
    try {
      let page = 1;
      let response;
      do {
        response = await treatmentPrograms.list({ clinicId, query: { status: 'active', q: search, page, page_size: 50 } });
        items.push(...response.items.filter((program) => program.summary.issues.length === 0 && program.total_price != null && program.commercial_ready !== false)
          .map(economicPrograms.catalogItem)
          .filter((item) => !query.category || item.category === query.category));
        page += 1;
      } while ((page - 1) * 50 < response.total);
      programsAvailable = true;
    } catch (error) {
      // A code rollout may precede the explicit schema migration. Existing
      // budgets and treatment sales remain available, with an honest capability.
      if (error.code !== 'program_schema_pending') throw error;
    }
    items.sort((a, b) => a.name.localeCompare(b.name, 'es') || String(a.id).localeCompare(String(b.id)));
  }
  const productTypes = cleanString(query.product_type || query.type, 80)
    .toLowerCase()
    .split(',')
    .map((value) => value.trim())
    .filter((value) => PRODUCT_TYPES.has(value));
  if (productTypes.length) {
    items = items.filter((item) => productTypes.includes(item.product_type));
  }

  const page = Math.max(1, optionalPositiveInteger(query.page) || 1);
  const pageSize = Math.min(100, Math.max(10, optionalPositiveInteger(query.page_size) || 30));
  const start = (page - 1) * pageSize;
  const categories = Array.from(new Set(items.map((item) => item.category).filter(Boolean))).sort();
  const specialties = Array.from(new Set(items.map((item) => item.specialty).filter(Boolean))).sort();
  return {
    patient: mapPatientSnapshot(patient),
    clinic: await mapClinicSnapshot(clinic),
    items: items.slice(start, start + pageSize),
    pagination: {
      page,
      page_size: pageSize,
      total: items.length,
      pages: Math.max(1, Math.ceil(items.length / pageSize)),
    },
    filters: { categories, specialties },
    capabilities: economicPrograms.integrationCapabilities({ programsAvailable }),
  };
}

function normalizeLine(raw, index) {
  const quantity = Number(raw.quantity ?? raw.cantidad);
  const rawUnitPrice = raw.unit_price ?? raw.precio_unitario ?? raw.precioUnitario;
  const unitPrice = !['number', 'string'].includes(typeof rawUnitPrice) || (typeof rawUnitPrice === 'string' && rawUnitPrice.trim() === '') ? NaN : Number(rawUnitPrice);
  const discountPercent = Number(raw.discount_percent ?? raw.descuento ?? 0);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw domainError(400, 'budget_line_quantity_invalid', `La cantidad de la línea ${index + 1} no es válida.`);
  }
  if (!Number.isFinite(unitPrice) || unitPrice < 0) {
    throw domainError(400, 'budget_line_price_invalid', `El precio de la línea ${index + 1} no es válido.`);
  }
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw domainError(400, 'budget_line_discount_invalid', `El descuento de la línea ${index + 1} no es válido.`);
  }
  const productType = cleanString(raw.product_type || raw.type || 'treatment', 20).toLowerCase();
  if (!PRODUCT_TYPES.has(productType)) {
    throw domainError(400, 'budget_line_product_type_invalid', `El tipo de la línea ${index + 1} no es válido.`);
  }
  const base = roundMoney(quantity * unitPrice);
  const total = roundMoney(base * (1 - discountPercent / 100));
  return {
    key: cleanString(raw.key || raw.id, 80) || `line-${index + 1}-${crypto.randomUUID().slice(0, 8)}`,
    treatment_id: optionalPositiveInteger(raw.treatment_id ?? raw.catalogoId),
    code: cleanString(raw.code || raw.codigo, 50) || `LINE-${index + 1}`,
    name: cleanString(raw.name || raw.nombre, 180),
    description: cleanString(raw.description || raw.descripcion, 500),
    product_type: productType,
    area_code: cleanString(raw.area_code || raw.area || 'general', 50),
    specialty: cleanString(raw.specialty || raw.especialidad, 100) || null,
    category: cleanString(raw.category || raw.categoria, 100) || null,
    tooth: optionalPositiveInteger(raw.tooth ?? raw.pieza),
    zone: cleanString(raw.zone || raw.zona, 100) || null,
    quantity: roundMoney(quantity),
    unit_label: cleanString(raw.unit_label || raw.unidad, 40) || 'unidad',
    unit_price: roundMoney(unitPrice),
    discount_percent: roundMoney(discountPercent),
    base,
    total,
    accepted: raw.accepted ?? raw.aceptada ?? true,
    activation_rule: cleanString(raw.activation_rule, 30) || 'on_first_payment',
    expires_in_months: optionalPositiveInteger(raw.expires_in_months),
    notes: cleanString(raw.notes || raw.notas, 500) || null,
    ...(raw.price_snapshot ? { price_snapshot: cloneJson(raw.price_snapshot) } : {}),
    ...(raw.promotion_snapshot ? { promotion_id: raw.promotion_id, promotion_version: raw.promotion_version,
      promotion_snapshot: cloneJson(raw.promotion_snapshot) } : {}),
    ...(raw.program_id ? { program_id: raw.program_id, program_version: Number(raw.program_version),
      program_snapshot: raw.program_snapshot, entitlement_units: raw.entitlement_units } : {}),
  };
}

function calculateBudgetPayload(payload) {
  const rawLines = Array.isArray(payload.lines || payload.lineas) ? payload.lines || payload.lineas : [];
  if (!rawLines.length) {
    throw domainError(400, 'budget_lines_required', 'Selecciona al menos un tratamiento, bono o pack.');
  }
  const lines = rawLines.map(normalizeLine);
  if (lines.some((line) => !line.name)) {
    throw domainError(400, 'budget_line_name_required', 'Todas las líneas necesitan un nombre.');
  }
  const subtotal = roundMoney(lines.reduce((sum, line) => sum + line.total, 0));
  const discountPercent = Number(payload.global_discount_percent ?? payload.descuentoGlobal ?? 0);
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw domainError(400, 'budget_global_discount_invalid', 'El descuento global no es válido.');
  }
  const discountAmount = roundMoney(subtotal * discountPercent / 100);
  const total = roundMoney(Math.max(0, subtotal - discountAmount));
  const fiscal = economicPrices.budgetBreakdown(lines, total);
  return {
    lines,
    totals: {
      currency: 'EUR',
      subtotal,
      global_discount_percent: roundMoney(discountPercent),
      global_discount_amount: discountAmount,
      tax_base: fiscal.tax_base,
      taxes: fiscal.taxes,
      tax_breakdown_status: fiscal.tax_breakdown_status,
      tax_breakdown: fiscal.lines,
      total,
    },
  };
}

function normalizePaymentProposal(raw, total) {
  const proposal = raw && typeof raw === 'object' ? cloneJson(raw) : {};
  const legacyMode = cleanString(proposal.mode || 'none', 30).toLowerCase();
  if (!PAYMENT_MODES.has(legacyMode)) {
    throw domainError(400, 'payment_mode_invalid', 'La forma de pago no es válida.');
  }
  const requestedModes = Array.isArray(proposal.included_modes)
    ? proposal.included_modes.map((value) => cleanString(value, 30).toLowerCase())
    : legacyMode === 'none' ? [] : [legacyMode];
  const includedModes = [...new Set(requestedModes)];
  if (includedModes.some((mode) => !PAYMENT_OPTION_MODES.has(mode))) {
    throw domainError(400, 'payment_options_invalid', 'Una de las alternativas de pago no es válida.');
  }
  const normalized = {
    mode: includedModes[0] || 'none',
    included_modes: includedModes,
    single_payment: null,
    selected_financing_months: null,
    schedule: [],
    financing_options: [],
    balance_application: null,
    option_discounts: {},
  };
  const rawDiscounts = proposal.option_discounts && typeof proposal.option_discounts === 'object'
    ? proposal.option_discounts
    : {};
  for (const mode of PAYMENT_OPTION_MODES) {
    const percentage = roundMoney(rawDiscounts[mode] || 0);
    if (percentage < 0 || percentage > 100) {
      throw domainError(400, 'payment_option_discount_invalid', 'El descuento de una forma de pago no es válido.');
    }
    normalized.option_discounts[mode] = percentage;
  }
  const optionTotal = (mode) => budgetAmounts.discountedAmount(total, normalized.option_discounts[mode]);
  if (includedModes.includes('single')) {
    normalized.single_payment = {
      base_amount: total,
      amount: optionTotal('single'),
      discount_percent: normalized.option_discounts.single,
      savings: roundMoney(total - optionTotal('single')),
    };
  }
  if (includedModes.includes('clinic_installments')) {
    const clinicInstallmentsTotal = optionTotal('clinic_installments');
    const schedule = Array.isArray(proposal.schedule) ? proposal.schedule : [];
    if (!schedule.length) {
      throw domainError(400, 'payment_schedule_required', 'Define al menos una fase de pago.');
    }
    normalized.schedule = schedule.map((step, index) => ({
      key: cleanString(step.key, 60) || `phase-${index + 1}`,
      label: cleanString(step.label, 100) || `Pago ${index + 1}`,
      amount: roundMoney(step.amount),
      due_date: dateOrNull(step.due_date)?.toISOString() || null,
      milestone: cleanString(step.milestone, 80) || null,
    }));
    if (normalized.schedule.some((step) => step.amount <= 0)) {
      throw domainError(400, 'payment_schedule_amount_invalid', 'Todas las fases deben tener un importe mayor que cero.');
    }
    const scheduleTotal = roundMoney(normalized.schedule.reduce((sum, step) => sum + step.amount, 0));
    if (Math.abs(scheduleTotal - clinicInstallmentsTotal) > 0.01) {
      throw domainError(400, 'payment_schedule_total_mismatch', 'Las fases deben sumar el total del presupuesto.', {
        expected: clinicInstallmentsTotal,
        actual: scheduleTotal,
      });
    }
    normalized.clinic_installments = {
      base_amount: total,
      amount: clinicInstallmentsTotal,
      discount_percent: normalized.option_discounts.clinic_installments,
      savings: roundMoney(total - clinicInstallmentsTotal),
    };
  }
  if (includedModes.includes('external_financing')) {
    const externalFinancingTotal = optionTotal('external_financing');
    const options = Array.isArray(proposal.financing_options) ? proposal.financing_options : [];
    if (!options.length) {
      throw domainError(400, 'financing_options_required', 'Añade al menos una opción de financiación.');
    }
    normalized.financing_options = options.map((option) => {
      const months = positiveInteger(option.months, 'months');
      const entry = roundMoney(option.entry || 0);
      const openingFeePercent = roundMoney(option.opening_fee_percent || 0);
      const interestPercent = roundMoney(option.interest_percent || option.nominal_interest_percent || 0);
      if (entry < 0 || entry > externalFinancingTotal) {
        throw domainError(400, 'financing_entry_invalid', 'La entrada de financiación no es válida.');
      }
      if (openingFeePercent < 0 || openingFeePercent > 100) {
        throw domainError(400, 'financing_opening_fee_invalid', 'Los gastos de apertura no son válidos.');
      }
      if (interestPercent < 0 || interestPercent > 100) {
        throw domainError(400, 'financing_interest_invalid', 'El interés de financiación no es válido.');
      }
      const financedPrincipal = roundMoney(Math.max(0, externalFinancingTotal - entry));
      const totalFinanced = roundMoney(financedPrincipal * (1 + interestPercent / 100));
      return {
        months,
        provider: cleanString(option.provider, 120) || 'Financiación externa',
        entry,
        opening_fee_percent: openingFeePercent,
        opening_fee_amount: roundMoney(financedPrincipal * openingFeePercent / 100),
        interest_percent: interestPercent,
        monthly_amount: roundMoney(totalFinanced / months),
        total_financed: totalFinanced,
        conditions: cleanString(option.conditions, 1000) || null,
        required_documents: Array.isArray(option.required_documents)
          ? option.required_documents.map((item) => cleanString(item, 120)).filter(Boolean)
          : [],
        highlighted: !!option.highlighted,
        base_amount: total,
        option_amount: externalFinancingTotal,
        discount_percent: normalized.option_discounts.external_financing,
        savings: roundMoney(total - externalFinancingTotal),
      };
    });
    const selectedMonths = optionalPositiveInteger(proposal.selected_financing_months)
      || normalized.financing_options.find((option) => option.highlighted)?.months
      || null;
    if (!selectedMonths || !normalized.financing_options.some((option) => option.months === selectedMonths)) {
      throw domainError(400, 'financing_selection_required', 'Selecciona el plazo que se mostrará como principal.');
    }
    normalized.selected_financing_months = selectedMonths;
  }
  if (includedModes.includes('patient_balance')) {
    const amount = roundMoney(proposal.balance_application?.amount || 0);
    if (amount <= 0 || amount > optionTotal('patient_balance')) {
      throw domainError(400, 'balance_application_invalid', 'El saldo aplicado no es válido.');
    }
    normalized.balance_application = {
      amount,
      option_amount: optionTotal('patient_balance'),
      discount_percent: normalized.option_discounts.patient_balance,
    };
  }
  return normalized;
}

function serializePaymentProposal(value) {
  const proposal = parseJson(value, {});
  const mode = PAYMENT_MODES.has(proposal.mode) ? proposal.mode : 'none';
  const includedModes = Array.isArray(proposal.included_modes)
    ? [...new Set(proposal.included_modes.filter((item) => PAYMENT_OPTION_MODES.has(item)))]
    : mode === 'none' ? [] : [mode];
  return {
    ...proposal,
    mode: includedModes[0] || 'none',
    included_modes: includedModes,
    single_payment: includedModes.includes('single')
      ? proposal.single_payment || {
        amount: numberValue(proposal.schedule?.find((step) => step.key === 'single')?.amount),
        savings: 0,
      }
      : null,
    schedule: Array.isArray(proposal.schedule) ? proposal.schedule : [],
    financing_options: Array.isArray(proposal.financing_options) ? proposal.financing_options : [],
    balance_application: proposal.balance_application || null,
    option_discounts: proposal.option_discounts || {},
    clinic_installments: proposal.clinic_installments || null,
  };
}

function normalizeDesignConfig(payload, template) {
  const requested = payload && typeof payload === 'object' ? cloneJson(payload) : {};
  const base = cloneJson(template?.config || BUILTIN_BUDGET_TEMPLATES[0].config);
  const blocks = Array.isArray(requested.blocks) ? requested.blocks.map((item) => cleanString(item, 50)).filter(Boolean) : base.blocks;
  return {
    template_id: template?.public_id || 'builtin-family',
    template_name: template?.name || 'Familiar',
    header_variant: cleanString(requested.header_variant || base.header_variant, 50) || 'family',
    header_asset_url: cleanString(requested.header_asset_url, 1000) || null,
    logo_mode: ['clinic', 'custom', 'none'].includes(requested.logo_mode) ? requested.logo_mode : 'clinic',
    logo_url: cleanString(requested.logo_url, 1000) || null,
    accent: cleanString(requested.accent || base.accent, 30) || 'primary',
    highlighted_block: cleanString(requested.highlighted_block || base.highlighted_block, 50) || 'services',
    blocks,
    block_visibility: { ...(base.block_visibility || {}), ...(requested.block_visibility || {}) },
    conditions: cleanString(requested.conditions, 4000) || null,
    clinic_message: cleanString(requested.clinic_message, 4000) || null,
    custom_title: cleanString(requested.custom_title, 180) || null,
    header_clinic_name: cleanString(requested.header_clinic_name, 180) || null,
    header_subtitle: cleanString(requested.header_subtitle, 500) || null,
  };
}

async function listTemplates({ clinicId, templateType = null, areaCode = null }) {
  const type = templateType && TEMPLATE_TYPES.has(templateType) ? templateType : null;
  const where = { clinic_id: clinicId, active: true };
  if (type) where.template_type = type;
  if (areaCode) {
    where[Op.or] = [{ area_code: null }, { area_code: cleanString(areaCode, 50) }];
  }
  const custom = await ClinicEconomicTemplate.findAll({ where, order: [['is_default', 'DESC'], ['name', 'ASC']] });
  const builtins = [
    ...(type === 'invoice' ? [] : BUILTIN_BUDGET_TEMPLATES),
    ...(type === 'budget' ? [] : [BUILTIN_INVOICE_TEMPLATE, BUILTIN_COMPACT_INVOICE_TEMPLATE]),
  ];
  return [
    ...custom.map((row) => ({ ...row.toJSON(), source: 'clinic' })),
    ...builtins,
  ];
}

async function resolveTemplate({ clinicId, templateId, templateType = 'budget' }) {
  const templates = await listTemplates({ clinicId, templateType });
  return templates.find((template) => String(template.public_id) === String(templateId))
    || templates.find((template) => template.is_default)
    || templates[0];
}

async function nextBudgetNumber(clinicId, transaction) {
  const year = new Date().getFullYear();
  const prefix = `PRES-${year}-`;
  const budgets = await EconomicBudget.findAll({
    where: {
      clinic_id: clinicId,
      number: { [Op.like]: `${prefix}%` },
    },
    attributes: ['number'],
    transaction,
  });
  const lastSequence = budgets.reduce((max, budget) => {
    const sequence = Number.parseInt(String(budget.number).slice(prefix.length), 10);
    return Number.isInteger(sequence) ? Math.max(max, sequence) : max;
  }, 0);
  return `${prefix}${String(lastSequence + 1).padStart(4, '0')}`;
}

async function assertBudgetCommercial(lines, { clinicId, clinic, transaction, selling = true } = {}) {
  const owner = clinic || await Clinica.findByPk(clinicId, { transaction });
  if (!owner) throw domainError(404, 'clinic_not_found', 'Clínica no encontrada.');
  await commercialPolicy.assertCommercialLines(lines, {
    selling,
    resolveTreatments: async ids => {
      const scopes = [{ origen: 'sistema' }, { origen: 'clinica', clinica_id: owner.id_clinica }];
      if (owner.grupoClinicaId) scopes.push({ origen: 'grupo', grupo_clinica_id: owner.grupoClinicaId });
      const result = new Map();
      for (let start = 0; start < ids.length; start += 200) {
        const rows = await Tratamiento.findAll({ where: { id_tratamiento: { [Op.in]: ids.slice(start, start + 200) }, [Op.or]: scopes }, transaction });
        for (const row of rows) if (treatmentIsAvailableForClinic(row, { clinicId: owner.id_clinica, clinic: owner })) result.set(Number(row.id_tratamiento), row);
      }
      return result;
    },
  });
}

async function createVersion({ budget, payload, patient, clinic, actorId, versionNumber, transaction, changeSummary }) {
  const previous = versionNumber > 1 ? await EconomicBudgetVersion.findOne({
    where: { budget_id: budget.id, version_number: versionNumber - 1 }, transaction,
  }) : null;
  const catalogLines = await economicPromotions.resolveLines(payload.lines || payload.lineas || [], { clinic, transaction });
  const programLines = await economicPrograms.resolveLines(catalogLines, {
    previousLines: parseJson(previous?.lines, []),
    resolve: (id, version) => treatmentPrograms.resolveForBudget({ id, version, clinicId: clinic.id_clinica, transaction }),
  });
  await assertBudgetCommercial(programLines, { clinic, transaction, selling: budget.status !== 'draft' });
  const lines = await economicPrices.resolveBudgetPriceProfiles(programLines, {
    previousLines: parseJson(previous?.lines, []),
    resolveTreatments: async ids => {
      const scopes = [{ origen: 'sistema' }, { origen: 'clinica', clinica_id: clinic.id_clinica }];
      if (clinic.grupoClinicaId) scopes.push({ origen: 'grupo', grupo_clinica_id: clinic.grupoClinicaId });
      const rows = await Tratamiento.findAll({ where: { id_tratamiento: { [Op.in]: ids }, [Op.or]: scopes, activo: true }, transaction });
      return new Map(rows.filter(row => treatmentIsAvailableForClinic(row, { clinicId: clinic.id_clinica, clinic }))
        .map(row => [Number(row.id_tratamiento), row]));
    },
  });
  const calculated = calculateBudgetPayload({ ...payload, lines });
  const template = await resolveTemplate({
    clinicId: clinic.id_clinica,
    templateId: payload.design_config?.template_id || payload.template_id,
    templateType: 'budget',
  });
  const paymentProposal = normalizePaymentProposal(payload.payment_proposal, calculated.totals.total);
  const designConfig = normalizeDesignConfig(payload.design_config, template);
  if (lines.some((line) => line.program_id || line.promotion_id)) designConfig.program_request_hash = economicPrograms.requestHash(payload);
  return EconomicBudgetVersion.create({
    budget_id: budget.id,
    version_number: versionNumber,
    lines: calculated.lines,
    totals: calculated.totals,
    payment_proposal: paymentProposal,
    design_config: designConfig,
    clinic_snapshot: await mapClinicSnapshot(clinic),
    patient_snapshot: mapPatientSnapshot(patient),
    notes: cleanString(payload.notes || payload.notas, 10000) || null,
    internal_notes: cleanString(payload.internal_notes || payload.notasInternas, 10000) || null,
    change_summary: cleanString(changeSummary, 255) || null,
    created_by: actorId,
    created_at: new Date(),
  }, { transaction });
}

async function syncVoucherDefinitions({ budget, version, actorId, transaction }) {
  const lines = parseJson(version.lines, []);
  economicPrograms.assertIntegrationEnabled(lines);
  const programKeys = new Set(lines.filter((line) => line.program_snapshot).map((line) => line.key));
  // Draft edits may remove a previously selected program. Keep its audit row,
  // but never activate a removed entitlement when this budget is accepted.
  const priorPrograms = await PatientVoucher.findAll({ where: { budget_id: budget.id, source_system: 'treatment_program' }, transaction });
  for (const voucher of priorPrograms) {
    if (voucher.status === 'pending' && !programKeys.has(voucher.budget_line_key)) await voucher.update({ status: 'cancelled' }, { transaction });
  }
  for (const line of lines.filter((item) => ['voucher', 'pack'].includes(item.product_type))) {
    const existing = await PatientVoucher.findOne({
      where: { budget_id: budget.id, budget_line_key: line.key },
      transaction,
    });
    const expiry = promotionContract.expiry(line.promotion_snapshot, line.promotion_snapshot?.time_zone) || (line.expires_in_months
      ? new Date(new Date().setMonth(new Date().getMonth() + line.expires_in_months))
      : null);
    const payload = {
      clinic_id: budget.clinic_id,
      patient_id: budget.patient_id,
      budget_id: budget.id,
      budget_line_key: line.key,
      treatment_id: line.treatment_id,
      name: line.name,
      unit_label: line.program_snapshot ? 'citas' : line.unit_label,
      total_units: line.program_snapshot ? line.entitlement_units : line.quantity,
      available_units: line.program_snapshot && (!existing || ['pending', 'cancelled'].includes(existing.status))
        ? line.entitlement_units : existing ? existing.available_units : line.quantity,
      sold_amount: line.total,
      activation_rule: line.activation_rule,
      status: line.program_snapshot && existing?.status === 'cancelled' ? 'pending' : existing?.status || 'pending',
      expires_at: expiry,
      created_by: actorId,
      ...(line.program_snapshot ? { source_system: 'treatment_program', source_reference: `${budget.public_id}:${line.key}` } : {}),
    };
    if (existing) {
      if (existing.status === 'pending' || (line.program_snapshot && existing.status === 'cancelled')) await existing.update(payload, { transaction });
    } else {
      await PatientVoucher.create({ public_id: crypto.randomUUID(), ...payload }, { transaction });
    }
  }
}

async function createBudget({ patientIdentifier, clinicId, actorId, payload }) {
  // Before the transaction or the first EconomicBudget write: older shared-DB
  // runtimes do not understand program snapshots or the operational guards.
  economicPrograms.assertIntegrationEnabled(payload.lines || payload.lineas || []);
  const { patient, clinic } = await loadContext(patientIdentifier, clinicId);
  const requestedStatus = cleanString(payload.status || 'draft', 30).toLowerCase();
  if (requestedStatus !== 'draft' && !economicPrograms.integrationCapabilities().program_batch_booking) economicPrograms.assertOperational(payload.lines || payload.lineas || []);
  const sourceSystem = cleanString(payload.source_system, 40) || 'clinicaclick';
  const hasPromotion = economicPromotions.hasReferences(payload);
  const needsRequestKey = hasPromotion || (payload.lines || []).some((line) => line.program_id);
  if (needsRequestKey && !cleanString(payload.source_reference, 120)) throw domainError(400, 'budget_program_request_key_required', 'Falta la clave de solicitud para guardar el presupuesto sin duplicarlo.');
  const sourceReference = cleanString(payload.source_reference, 120) || null;
  if (!['draft', 'presented'].includes(requestedStatus)) {
    throw domainError(400, 'budget_initial_status_invalid', 'Un presupuesto nuevo debe guardarse como borrador o presentado.');
  }
  return sequelize.transaction(async (transaction) => {
    await Clinica.findByPk(clinic.id_clinica, {
      attributes: ['id_clinica'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (sourceReference) {
      const existing = await EconomicBudget.findOne({
        where: {
          clinic_id: clinic.id_clinica,
          source_system: sourceSystem,
          source_reference: sourceReference,
        },
        transaction,
      });
      if (existing) {
        if (Number(existing.patient_id) !== Number(patient.id_paciente)) throw domainError(409, 'budget_source_conflict', 'La referencia de esta solicitud ya pertenece a otro paciente.');
        const version = await EconomicBudgetVersion.findOne({
          where: { budget_id: existing.id, version_number: existing.current_version },
          transaction,
        });
        const requestHash = parseJson(version.design_config, {}).program_request_hash;
        if (!requestHash && needsRequestKey) throw domainError(409, 'budget_request_conflict', 'Esta referencia ya identifica otro presupuesto.');
        if (requestHash && requestHash !== economicPrograms.requestHash(payload)) throw domainError(409, 'budget_request_conflict', 'La solicitud ya se guardó con otros datos. Recarga el presupuesto antes de continuar.');
        return serializeBudget(existing, version, [], []);
      }
    }
    await assertBudgetCommercial((payload.lines || payload.lineas || []).filter(line => !line.program_id && !line.promotion_id), { clinic, transaction, selling: false });
    const budget = await EconomicBudget.create({
      public_id: crypto.randomUUID(),
      clinic_id: clinic.id_clinica,
      patient_id: patient.id_paciente,
      number: await nextBudgetNumber(clinic.id_clinica, transaction),
      status: requestedStatus,
      current_version: 1,
      valid_until: dateOrNull(payload.valid_until) || new Date(Date.now() + 30 * 86400000),
      presented_at: requestedStatus === 'presented' ? new Date() : null,
      accepted_amount: 0,
      source_system: sourceSystem,
      source_reference: sourceReference,
      created_by: actorId,
      updated_by: actorId,
    }, { transaction });
    const version = await createVersion({
      budget,
      payload,
      patient,
      clinic,
      actorId,
      versionNumber: 1,
      transaction,
      changeSummary: 'Versión inicial',
    });
    if (hasPromotion) await budget.update({
      valid_until: economicPromotions.limitValidity(parseJson(version.lines, []), budget.valid_until),
    }, { transaction });
    if (requestedStatus !== 'draft') economicPrograms.assertOperational(parseJson(version.lines, []));
    await EconomicBudgetEvent.create({
      budget_id: budget.id,
      version_number: 1,
      event_type: requestedStatus === 'presented' ? 'presented' : 'created',
      from_status: null,
      to_status: requestedStatus,
      metadata: { created_as: requestedStatus },
      actor_id: actorId,
      created_at: new Date(),
    }, { transaction });
    await syncVoucherDefinitions({ budget, version, actorId, transaction });
    return serializeBudget(budget, version, [], []);
  });
}

async function loadBudgetByPublicId(publicId, transaction = null) {
  if (transaction) {
    // All money/entitlement writers share patient -> budget order. The locator
    // is outside the transaction so waiting for that lock cannot establish an
    // older REPEATABLE READ snapshot before another writer commits.
    const located = await EconomicBudget.findOne({ where: { public_id: cleanString(publicId, 36) }, attributes: ['id', 'patient_id'] });
    if (!located) throw domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
    await Paciente.findByPk(located.patient_id, { attributes: ['id_paciente'], transaction, lock: transaction.LOCK.UPDATE });
  }
  const budget = await EconomicBudget.findOne({
    where: { public_id: cleanString(publicId, 36) },
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });
  if (!budget) throw domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
  return budget;
}

async function updateDraftBudget({ publicId, actorId, payload }) {
  economicPrograms.assertIntegrationEnabled(payload.lines || payload.lineas || []);
  return sequelize.transaction(async (transaction) => {
    const budget = await loadBudgetByPublicId(publicId, transaction);
    if (budget.status !== 'draft') {
      throw domainError(409, 'budget_revision_required', 'Solo se editan directamente los borradores. Crea una revisión nueva.');
    }
    if (payload.expected_version != null && Number(payload.expected_version) !== Number(budget.current_version)) throw domainError(409, 'budget_version_conflict', 'Otra persona ha actualizado el presupuesto. Recarga antes de guardar.');
    const [patient, clinic] = await Promise.all([
      Paciente.findByPk(budget.patient_id, { transaction }),
      Clinica.findByPk(budget.clinic_id, { transaction }),
    ]);
    const versionNumber = Number(budget.current_version) + 1;
    const version = await createVersion({
      budget,
      payload,
      patient,
      clinic,
      actorId,
      versionNumber,
      transaction,
      changeSummary: payload.change_summary || 'Borrador actualizado',
    });
    await budget.update({
      current_version: versionNumber,
      valid_until: economicPromotions.limitValidity(parseJson(version.lines, []), dateOrNull(payload.valid_until) || budget.valid_until),
      updated_by: actorId,
    }, { transaction });
    await EconomicBudgetEvent.create({
      budget_id: budget.id,
      version_number: versionNumber,
      event_type: 'edited',
      from_status: 'draft',
      to_status: 'draft',
      metadata: { change_summary: version.change_summary },
      actor_id: actorId,
      created_at: new Date(),
    }, { transaction });
    await syncVoucherDefinitions({ budget, version, actorId, transaction });
    return serializeBudget(budget, version, [], []);
  });
}

async function reviseBudget({ publicId, actorId }) {
  return sequelize.transaction(async (transaction) => {
    const original = await loadBudgetByPublicId(publicId, transaction);
    if (!['presented', 'accepted', 'partially_accepted', 'rejected', 'expired'].includes(original.status)) {
      throw domainError(409, 'budget_revision_not_allowed', 'Este presupuesto no necesita una revisión nueva.');
    }
    const sourceVersion = await EconomicBudgetVersion.findOne({
      where: { budget_id: original.id, version_number: original.current_version },
      transaction,
    });
    economicPrograms.assertIntegrationEnabled(parseJson(sourceVersion.lines, []));
    const [patient, clinic] = await Promise.all([
      Paciente.findByPk(original.patient_id, { transaction }),
      Clinica.findByPk(original.clinic_id, { transaction }),
    ]);
    await Clinica.findByPk(original.clinic_id, {
      attributes: ['id_clinica'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    await assertBudgetCommercial(parseJson(sourceVersion.lines, []), { clinic, transaction, selling: false });
    const revision = await EconomicBudget.create({
      public_id: crypto.randomUUID(),
      clinic_id: original.clinic_id,
      patient_id: original.patient_id,
      number: await nextBudgetNumber(original.clinic_id, transaction),
      status: 'draft',
      current_version: 1,
      valid_until: new Date(Date.now() + 30 * 86400000),
      accepted_amount: 0,
      source_system: 'clinicaclick_revision',
      source_reference: original.public_id,
      created_by: actorId,
      updated_by: actorId,
    }, { transaction });
    const version = await EconomicBudgetVersion.create({
      budget_id: revision.id,
      version_number: 1,
      lines: cloneJson(sourceVersion.lines),
      totals: cloneJson(sourceVersion.totals),
      payment_proposal: cloneJson(sourceVersion.payment_proposal),
      design_config: cloneJson(sourceVersion.design_config),
      clinic_snapshot: await mapClinicSnapshot(clinic),
      patient_snapshot: mapPatientSnapshot(patient),
      notes: sourceVersion.notes,
      internal_notes: sourceVersion.internal_notes,
      change_summary: `Revisión de ${original.number}`,
      created_by: actorId,
      created_at: new Date(),
    }, { transaction });
    await EconomicBudgetEvent.bulkCreate([
      {
        budget_id: original.id,
        version_number: original.current_version,
        event_type: 'duplicated',
        from_status: original.status,
        to_status: original.status,
        metadata: { revision_budget_id: revision.public_id },
        actor_id: actorId,
        created_at: new Date(),
      },
      {
        budget_id: revision.id,
        version_number: 1,
        event_type: 'duplicated',
        from_status: null,
        to_status: 'draft',
        metadata: { source_budget_id: original.public_id },
        actor_id: actorId,
        created_at: new Date(),
      },
    ], { transaction });
    await syncVoucherDefinitions({ budget: revision, version, actorId, transaction });
    return serializeBudget(revision, version, [], []);
  });
}

async function activateVouchers({ budget, rule, actorId, transaction }) {
  const vouchers = await PatientVoucher.findAll({
    where: { budget_id: budget.id, activation_rule: rule, status: 'pending' },
    transaction,
  });
  const acceptedProgramKeys = new Set();
  if (budget.status === 'partially_accepted') {
    const event = await EconomicBudgetEvent.findOne({ where: { budget_id: budget.id, event_type: 'partially_accepted' }, order: [['id', 'DESC']], transaction });
    for (const key of parseJson(event?.metadata, {}).accepted_line_keys || []) acceptedProgramKeys.add(key);
  }
  for (const voucher of vouchers) {
    if (voucher.source_system === 'treatment_program' && budget.status === 'partially_accepted' && !acceptedProgramKeys.has(voucher.budget_line_key)) continue;
    await voucher.update({ status: 'active' }, { transaction });
    await PatientVoucherMovement.create({
      voucher_id: voucher.id,
      movement_type: 'activation',
      units: voucher.total_units,
      notes: rule === 'on_acceptance'
        ? 'Activado al aceptar el presupuesto.'
        : (rule === 'on_full_payment'
          ? 'Activado al completar el pago del presupuesto.'
          : 'Activado al registrar el primer cobro.'),
      occurred_at: new Date(),
      created_by: actorId,
      created_at: new Date(),
    }, { transaction });
  }
}

async function previewBudgetAcceptance({ publicId, payload = {} }) {
  const budget = await loadBudgetByPublicId(publicId);
  if (budget.status !== 'presented') throw domainError(409, 'budget_transition_not_allowed', 'Este presupuesto ya no esta pendiente de aceptacion.');
  if (Number(payload.expected_version) !== Number(budget.current_version)) {
    throw domainError(409, 'budget_acceptance_changed', 'El presupuesto ha cambiado. Vuelve a abrirlo antes de aceptar.');
  }
  if (!['accept', 'accept_partial'].includes(payload.action)) throw domainError(400, 'budget_transition_invalid', 'Selecciona una aceptacion total o parcial.');
  const version = await EconomicBudgetVersion.findOne({ where: { budget_id: budget.id, version_number: budget.current_version } });
  if (!version) throw domainError(404, 'budget_version_not_found', 'Version de presupuesto no encontrada.');
  const lines = parseJson(version.lines, []);
  economicPrograms.assertOperational(lines);
  await assertBudgetCommercial(lines, { clinicId: budget.clinic_id });
  const modes = offeredPaymentModes(version);
  const mode = cleanString(payload.selected_payment_mode || (modes.length === 1 ? modes[0] : ''), 30);
  if ((modes.length && !modes.includes(mode)) || (!modes.length && mode)) {
    throw domainError(400, 'accepted_payment_mode_invalid', 'Selecciona una forma de pago ofrecida.');
  }
  const keys = payload.action === 'accept' ? lines.map(line => line.key)
    : [...new Set((Array.isArray(payload.accepted_line_keys) ? payload.accepted_line_keys : []).map(key => cleanString(key, 80)).filter(Boolean))];
  if (!keys.length) throw domainError(400, 'accepted_lines_required', 'Selecciona los conceptos que acepta el paciente.');
  await economicPromotions.assertContractable(lines, { keys });
  return { budget_id: budget.public_id, version: Number(budget.current_version), currency: 'EUR',
    selected_payment_mode: mode || null, accepted_line_keys: keys, ...budgetAmounts.acceptanceQuote(version, keys, mode) };
}

async function transitionBudget({ publicId, actorId, action, payload = {} }) {
  const transitions = {
    present: { from: ['draft'], to: 'presented', event: 'presented' },
    present_again: { from: ['presented'], to: 'presented', event: 'presented' },
    accept: { from: ['presented'], to: 'accepted', event: 'accepted' },
    accept_partial: { from: ['presented'], to: 'partially_accepted', event: 'partially_accepted' },
    reject: { from: ['presented'], to: 'rejected', event: 'rejected' },
    expire: { from: ['draft', 'presented'], to: 'expired', event: 'expired' },
  };
  const transition = transitions[action];
  if (!transition) throw domainError(400, 'budget_transition_invalid', 'La transición solicitada no es válida.');
  return sequelize.transaction(async (transaction) => {
    const budget = await loadBudgetByPublicId(publicId, transaction);
    if (payload.expected_version !== undefined && Number(payload.expected_version) !== Number(budget.current_version)) {
      throw domainError(409, 'budget_acceptance_changed', 'El presupuesto ha cambiado. Vuelve a abrirlo antes de aceptar.');
    }
    const previousStatus = budget.status;
    if (!transition.from.includes(budget.status)) {
      throw domainError(409, 'budget_transition_not_allowed', `No se puede aplicar esta acción desde ${budget.status}.`);
    }
    const version = await EconomicBudgetVersion.findOne({
      where: { budget_id: budget.id, version_number: budget.current_version },
      transaction,
    });
    const versionLines = parseJson(version.lines, []);
    if (['present', 'present_again', 'accept', 'accept_partial'].includes(action)) {
      economicPrograms.assertOperational(versionLines);
      await assertBudgetCommercial(versionLines, { clinicId: budget.clinic_id, transaction });
      if (['present', 'present_again'].includes(action) && versionLines.some(line => line.promotion_snapshot)) {
        const clinic = await Clinica.findByPk(budget.clinic_id, { transaction });
        await economicPromotions.assertContractable(versionLines, { clinic, transaction, revalidate: action === 'present' });
        await budget.update({ valid_until: economicPromotions.limitValidity(versionLines, budget.valid_until) }, { transaction });
      }
    }
    const totals = parseJson(version.totals, {});
    const proposal = parseJson(version.payment_proposal, {});
    let acceptedAmount = 0;
    let acceptedLineKeys = [];
    let acceptance = {};
    let presentation = {};
    if (transition.to === 'presented') {
      presentation = {
        presentation_channel: cleanString(
          payload.presentation_channel || payload.send_channel,
          40,
        ).toLowerCase() || null,
        presentation_recipient: cleanString(
          payload.presentation_recipient || payload.recipient,
          190,
        ) || null,
        presentation_delivery_status: cleanString(payload.presentation_delivery_status, 40).toLowerCase() || null,
        signature_request_public_id: cleanString(payload.signature_request_public_id, 36) || null,
        provider_message_id: cleanString(payload.provider_message_id, 255) || null,
      };
    }
    if (transition.to === 'accepted') {
      acceptedAmount = numberValue(totals.total);
      acceptedLineKeys = parseJson(version.lines, []).map((line) => line.key);
    } else if (transition.to === 'partially_accepted') {
      acceptedLineKeys = Array.isArray(payload.accepted_line_keys)
        ? payload.accepted_line_keys.map((item) => cleanString(item, 80)).filter(Boolean)
        : [];
      const acceptedSet = new Set(acceptedLineKeys);
      acceptedAmount = roundMoney(parseJson(version.lines, [])
        .filter((line) => acceptedSet.has(line.key))
        .reduce((sum, line) => sum + numberValue(line.total), 0));
      if (!acceptedLineKeys.length || acceptedAmount <= 0) {
        throw domainError(400, 'accepted_lines_required', 'Selecciona las líneas que el paciente ha aceptado.');
      }
    }
    if (['accepted', 'partially_accepted'].includes(transition.to)) {
      await economicPromotions.assertContractable(versionLines, { keys: acceptedLineKeys });
      const includedModes = Array.isArray(proposal.included_modes)
        ? proposal.included_modes.filter((mode) => PAYMENT_OPTION_MODES.has(mode))
        : PAYMENT_OPTION_MODES.has(proposal.mode) ? [proposal.mode] : [];
      const selectedPaymentMode = cleanString(
        payload.selected_payment_mode || (includedModes.length === 1 ? includedModes[0] : ''),
        30,
      ).toLowerCase();
      if (includedModes.length > 1 && !selectedPaymentMode) {
        throw domainError(
          400,
          'accepted_payment_mode_required',
          'Indica qué forma de pago ha elegido el paciente.',
        );
      }
      if (selectedPaymentMode && !includedModes.includes(selectedPaymentMode)) {
        throw domainError(
          400,
          'accepted_payment_mode_invalid',
          'La forma de pago elegida no forma parte de este presupuesto.',
        );
      }
      let selectedFinancingMonths = null;
      let financingProvider = null;
      let financingStatus = null;
      let financingFallbackMode = null;
      if (selectedPaymentMode === 'external_financing') {
        selectedFinancingMonths = optionalPositiveInteger(
          payload.selected_financing_months || proposal.selected_financing_months,
        );
        const financingOptions = Array.isArray(proposal.financing_options)
          ? proposal.financing_options
          : [];
        financingProvider = cleanString(payload.financing_provider, 120) || null;
        if (!selectedFinancingMonths
          || !financingOptions.some((option) => Number(option.months) === selectedFinancingMonths)) {
          throw domainError(
            400,
            'accepted_financing_term_invalid',
            'Selecciona uno de los plazos de financiación ofrecidos.',
          );
        }
        if (financingProvider
          && !financingOptions.some((option) =>
            Number(option.months) === selectedFinancingMonths
            && cleanString(option.provider, 120) === financingProvider
          )) {
          throw domainError(
            400,
            'accepted_financing_provider_invalid',
            'La financiera elegida no forma parte de este presupuesto.',
          );
        }
        financingStatus = cleanString(payload.financing_status || 'pending_approval', 40).toLowerCase();
        if (!ACCEPTANCE_FINANCING_STATUSES.has(financingStatus)) {
          throw domainError(
            400,
            'accepted_financing_status_invalid',
            'El estado de la financiación no es válido.',
          );
        }
        financingFallbackMode = cleanString(payload.financing_fallback_mode, 40).toLowerCase() || null;
        if (financingFallbackMode === 'none') financingFallbackMode = null;
        if (financingFallbackMode
          && (!includedModes.includes(financingFallbackMode) || financingFallbackMode === 'external_financing')) {
          throw domainError(
            400,
            'accepted_financing_fallback_invalid',
            'La alternativa de financiación no es válida.',
          );
        }
      }
      const defaultCollectionMethod = selectedPaymentMode === 'external_financing'
        ? 'financing'
        : selectedPaymentMode === 'patient_balance' ? 'patient_balance' : 'pending';
      const collectionMethod = cleanString(
        payload.collection_method || defaultCollectionMethod,
        30,
      ).toLowerCase();
      if (!ACCEPTANCE_COLLECTION_METHODS.has(collectionMethod)) {
        throw domainError(
          400,
          'accepted_collection_method_invalid',
          'El método de cobro previsto no es válido.',
        );
      }
      const sendChannel = cleanString(payload.send_channel || 'whatsapp', 30).toLowerCase();
      if (!ACCEPTANCE_SEND_CHANNELS.has(sendChannel)) {
        throw domainError(400, 'accepted_send_channel_invalid', 'El canal de entrega no es válido.');
      }
      const signatureChannel = cleanString(payload.signature_channel || 'tablet', 30).toLowerCase();
      if (!ACCEPTANCE_SIGNATURE_CHANNELS.has(signatureChannel)) {
        throw domainError(400, 'accepted_signature_channel_invalid', 'El canal de firma no es válido.');
      }
      const bankDataStatus = cleanString(payload.bank_data_status || 'not_required', 30).toLowerCase();
      if (!ACCEPTANCE_BANK_DATA_STATUSES.has(bankDataStatus)) {
        throw domainError(400, 'accepted_bank_data_status_invalid', 'El estado de datos bancarios no es válido.');
      }
      acceptedAmount = amountForAcceptedLineKeys(version, acceptedLineKeys, selectedPaymentMode);
      if (payload.expected_accepted_amount !== undefined && (payload.expected_accepted_amount === null
        || typeof payload.expected_accepted_amount !== 'number' || !Number.isFinite(payload.expected_accepted_amount)
        || payload.expected_accepted_amount !== acceptedAmount)) {
        throw domainError(409, 'budget_acceptance_changed', 'El importe ha cambiado. Revisa de nuevo el presupuesto antes de aceptar.');
      }
      acceptance = {
        selected_payment_mode: selectedPaymentMode || null,
        selected_financing_months: selectedFinancingMonths,
        financing_provider: financingProvider,
        financing_status: financingStatus,
        financing_fallback_mode: financingFallbackMode,
        collection_method: collectionMethod,
        send_channel: sendChannel,
        signature_channel: signatureChannel,
        bank_data_status: bankDataStatus,
      };
    }
    const now = new Date();
    await budget.update({
      status: transition.to,
      presented_at: transition.to === 'presented' ? (budget.presented_at || now) : budget.presented_at,
      responded_at: ['accepted', 'partially_accepted', 'rejected'].includes(transition.to) ? now : budget.responded_at,
      accepted_amount: acceptedAmount,
      updated_by: actorId,
    }, { transaction });
    await EconomicBudgetEvent.create({
      budget_id: budget.id,
      version_number: budget.current_version,
      event_type: transition.event,
      from_status: previousStatus,
      to_status: transition.to,
      metadata: {
        reason: cleanString(payload.reason, 500) || null,
        accepted_line_keys: acceptedLineKeys,
        accepted_amount: acceptedAmount,
        ...presentation,
        ...acceptance,
      },
      actor_id: actorId,
      created_at: now,
    }, { transaction });
    if (['accepted', 'partially_accepted'].includes(transition.to)) {
      await activateVouchers({ budget, rule: 'on_acceptance', actorId, transaction });
    }
    return serializeBudget(budget, version, [], []);
  });
}

async function loadBudgetSignatureContext(publicId, transaction = null) {
  const budget = await loadBudgetByPublicId(publicId, transaction);
  const [version, patient, clinic] = await Promise.all([
    EconomicBudgetVersion.findOne({
      where: { budget_id: budget.id, version_number: budget.current_version },
      transaction,
    }),
    Paciente.findByPk(budget.patient_id, { transaction }),
    Clinica.findByPk(budget.clinic_id, { transaction }),
  ]);
  if (!version) throw domainError(404, 'budget_version_not_found', 'Versión de presupuesto no encontrada.');
  if (!patient) throw domainError(404, 'patient_not_found', 'Paciente no encontrado.');
  if (!clinic) throw domainError(404, 'clinic_not_found', 'Clínica no encontrada.');
  return { budget, version, patient, clinic };
}

function offeredPaymentModes(version) {
  const proposal = serializePaymentProposal(version.payment_proposal);
  return Array.isArray(proposal.included_modes)
    ? proposal.included_modes.filter((mode) => PAYMENT_OPTION_MODES.has(mode))
    : [];
}

function defaultCollectionMethodForPaymentMode(mode) {
  if (mode === 'external_financing') return 'financing';
  if (mode === 'patient_balance') return 'patient_balance';
  return 'pending';
}

function defaultFinancingMonthsForProposal(proposal) {
  const months = optionalPositiveInteger(proposal.selected_financing_months);
  if (months) return months;
  const highlighted = (Array.isArray(proposal.financing_options) ? proposal.financing_options : [])
    .find((option) => option?.highlighted);
  return optionalPositiveInteger(highlighted?.months)
    || optionalPositiveInteger(proposal.financing_options?.[0]?.months);
}

function validateSignaturePaymentMode(modeRaw, modes, { allowPatientChoice = true } = {}) {
  const mode = cleanString(modeRaw || (allowPatientChoice ? 'patient_choice' : ''), 40).toLowerCase();
  if (!mode && !modes.length) return '';
  if (!BUDGET_SIGNATURE_PAYMENT_MODES.has(mode)) {
    throw domainError(400, 'budget_signature_payment_mode_invalid', 'La forma de pago no es válida.');
  }
  if (mode !== 'patient_choice' && !modes.includes(mode)) {
    throw domainError(400, 'budget_signature_payment_mode_not_offered', 'La forma de pago no forma parte del presupuesto.');
  }
  return mode;
}

function resolveSignedPaymentMode({ request, payload, version }) {
  const modes = offeredPaymentModes(version);
  if (!modes.length) return null;
  const requestMode = cleanString(request.selected_payment_mode, 40).toLowerCase();
  if (requestMode && requestMode !== 'patient_choice') return validateSignaturePaymentMode(requestMode, modes);
  const payloadMode = cleanString(payload.selected_payment_mode, 40).toLowerCase();
  if (payloadMode) return validateSignaturePaymentMode(payloadMode, modes, { allowPatientChoice: false });
  if (modes.length === 1) return modes[0];
  throw domainError(400, 'budget_signature_payment_choice_required', 'Elige la forma de pago aceptada.');
}

function acceptedLineKeysForRequest(request, version, payload = {}) {
  const lines = parseJson(version.lines, []);
  if (request.request_type === 'accept_partial') {
    const requested = Array.isArray(payload.accepted_line_keys) && payload.accepted_line_keys.length
      ? payload.accepted_line_keys
      : parseJson(request.accepted_line_keys, []);
    const keys = requested.map((item) => cleanString(item, 80)).filter(Boolean);
    const lineKeySet = new Set(lines.map((line) => line.key));
    const accepted = keys.filter((key) => lineKeySet.has(key));
    if (!accepted.length) {
      throw domainError(400, 'accepted_lines_required', 'Selecciona las líneas que acepta el paciente.');
    }
    return accepted;
  }
  return lines.map((line) => line.key);
}

function amountForAcceptedLineKeys(version, acceptedLineKeys, paymentMode = null) {
  return budgetAmounts.acceptedAmount(version, acceptedLineKeys, paymentMode);
}

function normalizeBankDataForSignature(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const holder = cleanString(source.holder || source.account_holder || source.titular, 180) || null;
  const iban = String(source.iban || '').replace(/\s+/g, '').toUpperCase();
  const ibanValue = /^[A-Z]{2}\d{2}[A-Z0-9]{8,30}$/.test(iban) ? iban : null;
  return {
    holder,
    iban: ibanValue,
    iban_last4: ibanValue ? ibanValue.slice(-4) : null,
    iban_masked: ibanValue ? `${ibanValue.slice(0, 4)}••••${ibanValue.slice(-4)}` : null,
  };
}

function serializeBudgetSignatureRequest(request, { includeInternal = false } = {}) {
  if (!request) return null;
  const plain = request.toJSON ? request.toJSON() : request;
  const snapshot = parseJson(plain.snapshot_json, {});
  const signedPayload = parseJson(plain.signed_payload, null);
  return {
    id: plain.public_id,
    budget_id: snapshot.budget?.public_id || null,
    budget_number: snapshot.budget?.number || null,
    budget_version: Number(plain.budget_version),
    clinic_id: Number(plain.clinic_id),
    patient_id: Number(plain.patient_id),
    request_type: plain.request_type,
    status: plain.status,
    channel: plain.channel,
    recipient: plain.recipient || null,
    selected_payment_mode: plain.selected_payment_mode,
    selected_financing_months: plain.selected_financing_months || null,
    collection_method: plain.collection_method,
    signature_channel: plain.signature_channel,
    bank_data_policy: plain.bank_data_policy,
    bank_data_status: plain.bank_data_status,
    accepted_amount: numberValue(plain.accepted_amount),
    accepted_line_keys: parseJson(plain.accepted_line_keys, []),
    public_url: plain.public_url || null,
    expires_at: plain.expires_at || null,
    sent_at: plain.sent_at || null,
    viewed_at: plain.viewed_at || null,
    signed_at: plain.signed_at || null,
    created_at: plain.created_at || null,
    delivery_result: includeInternal ? parseJson(plain.delivery_result, null) : undefined,
    signed_payload: includeInternal ? signedPayload : undefined,
  };
}

function publicBudgetSignaturePayload(request) {
  const snapshot = parseJson(request.snapshot_json, {});
  const proposal = serializePaymentProposal(snapshot.version?.payment_proposal || {});
  const signed = request.status === 'signed';
  const quote = signed ? parseJson(request.signed_payload, {}).acceptance_quote || null
    : budgetAmounts.acceptanceQuote(snapshot.version, parseJson(request.accepted_line_keys, []), request.selected_payment_mode);
  const paymentOptions = (proposal.included_modes || []).map((mode) => ({
    mode,
    quote: signed ? null : budgetAmounts.acceptanceQuote(snapshot.version, parseJson(request.accepted_line_keys, []), mode),
    label: mode === 'single'
      ? 'Pago único'
      : mode === 'clinic_installments'
        ? 'Aplazado en clínica'
        : mode === 'external_financing'
          ? 'Financiación'
          : 'Usar saldo del paciente',
    description: mode === 'single'
      ? 'Un único cobro.'
      : mode === 'clinic_installments'
        ? 'Importe repartido entre fechas o hitos.'
        : mode === 'external_financing'
          ? 'Cuotas con las condiciones ofrecidas.'
          : 'Se descuenta del saldo disponible.',
  }));
  return {
    request: serializeBudgetSignatureRequest(request),
    acceptance_quote: quote,
    budget: snapshot.budget || null,
    version: {
      ...snapshot.version,
      payment_proposal: proposal,
    },
    patient: snapshot.patient || null,
    clinic: snapshot.clinic || null,
    payment_options: paymentOptions,
  };
}

function budgetSignatureChannelLabel(channel) {
  const labels = {
    whatsapp: 'WhatsApp',
    email: 'Email',
    custom_email: 'Email',
    tablet: 'Tablet de clínica',
  };
  return labels[channel] || channel || 'Canal no definido';
}

function budgetSignatureStatusLabel(status) {
  const labels = {
    pending: 'Pendiente',
    sent: 'Enviado',
    viewed: 'Abierto',
    signed: 'Firmado',
    cancelled: 'Cancelado',
    expired: 'Caducado',
    failed: 'Fallido',
  };
  return labels[status] || status || 'Pendiente';
}

function budgetSignatureEventMetadata(request, metadata = {}) {
  const snapshot = parseJson(request?.snapshot_json, {});
  return {
    signature_request_id: request?.public_id || null,
    budget_id: snapshot.budget?.public_id || null,
    budget_number: snapshot.budget?.number || null,
    channel: request?.channel || null,
    channel_label: budgetSignatureChannelLabel(request?.channel),
    recipient: request?.recipient || null,
    request_type: request?.request_type || null,
    status: request?.status || null,
    status_label: budgetSignatureStatusLabel(request?.status),
    public_url: request?.public_url || null,
    selected_payment_mode: request?.selected_payment_mode || null,
    selected_financing_months: request?.selected_financing_months || null,
    collection_method: request?.collection_method || null,
    signature_channel: request?.signature_channel || null,
    bank_data_policy: request?.bank_data_policy || null,
    bank_data_status: request?.bank_data_status || null,
    accepted_amount: numberValue(request?.accepted_amount),
    ...metadata,
  };
}

async function recordBudgetSignatureEvent(request, eventType, {
  transaction = null,
  actorId = undefined,
  metadata = {},
  createdAt = new Date(),
} = {}) {
  if (!request?.budget_id || !request?.budget_version) return null;
  // Signature activity is not a budget transition. Read the actual status in
  // this transaction; the signing snapshot deliberately says "presented" even
  // while the first request is still being prepared for a saved draft.
  const budget = await EconomicBudget.findByPk(request.budget_id, {
    attributes: ['id', 'status'], transaction,
  });
  if (!budget) throw domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
  return EconomicBudgetEvent.create({
    budget_id: request.budget_id,
    version_number: request.budget_version,
    event_type: eventType,
    from_status: budget.status,
    to_status: budget.status,
    metadata: budgetSignatureEventMetadata(request, metadata),
    actor_id: actorId === undefined ? (request.created_by || null) : actorId,
    created_at: createdAt,
  }, { transaction });
}

async function findApprovedBudgetSignatureWhatsappTemplate(wabaId) {
  const normalizedWabaId = cleanString(wabaId, 120);
  if (!normalizedWabaId || !WhatsappTemplate) return null;
  if (WhatsappTemplateCatalog) {
    const catalog = await WhatsappTemplateCatalog.findOne({
      where: { name: BUDGET_SIGNATURE_WHATSAPP_TEMPLATE },
      attributes: ['id'],
    });
    if (catalog) {
      const template = await WhatsappTemplate.findOne({
        where: {
          catalog_template_id: catalog.id,
          waba_id: normalizedWabaId,
          is_active: true,
          status: { [Op.in]: ['APPROVED', 'approved'] },
        },
        order: [['updatedAt', 'DESC'], ['id', 'DESC']],
      });
      if (template) return template;
    }
  }
  const rows = await WhatsappTemplate.findAll({
    where: {
      waba_id: normalizedWabaId,
      is_active: true,
      status: { [Op.in]: ['APPROVED', 'approved'] },
    },
    include: WhatsappTemplateCatalog
      ? [{ model: WhatsappTemplateCatalog, as: 'catalog', attributes: ['name'], required: false }]
      : [],
    order: [['updatedAt', 'DESC'], ['id', 'DESC']],
    limit: 50,
  });
  return rows.find((row) => {
    const plain = row?.toJSON ? row.toJSON() : row;
    return cleanString(plain?.name, 120) === BUDGET_SIGNATURE_WHATSAPP_TEMPLATE
      || cleanString(plain?.catalog?.name, 120) === BUDGET_SIGNATURE_WHATSAPP_TEMPLATE;
  }) || null;
}

async function sendBudgetSignatureWhatsapp({ request, patient, clinic, publicUrl }) {
  const phone = patient.telefono_movil || patient.telefono || patient.phone || null;
  const normalized = whatsappService.normalizePhoneNumber(phone);
  if (!normalized) {
    throw domainError(400, 'budget_signature_patient_phone_missing', 'El paciente no tiene un teléfono válido.');
  }
  const clinicConfig = await whatsappService.getClinicConfig(request.clinic_id);
  if (!clinicConfig?.phoneNumberId || !clinicConfig?.accessToken) {
    throw domainError(409, 'whatsapp_config_missing_for_scope', 'La clínica no tiene WhatsApp conectado.');
  }
  const template = await findApprovedBudgetSignatureWhatsappTemplate(clinicConfig.wabaId);
  if (!template) {
    throw domainError(
      409,
      'budget_signature_whatsapp_template_missing',
      'Falta aprobar en Meta la plantilla de envío de presupuesto para firma.',
    );
  }
  const templateJson = template.toJSON ? template.toJSON() : template;
  const snapshot = parseJson(request.snapshot_json, {});
  const firstName = cleanString(patient.nombre, 80) || 'Hola';
  const clinicName = clinic.nombre_clinica || 'tu clínica';
  const response = await whatsappService.sendMessage({
    to: normalized,
    useTemplate: true,
    templateName: templateJson.name,
    templateLanguage: templateJson.language || 'es',
    templateParams: [
      firstName,
      snapshot.budget?.number || request.budget_version || '',
      clinicName,
      publicUrl,
    ],
    clinicConfig,
  });
  return {
    to: normalized,
    provider_message_id: response?.messages?.[0]?.id || null,
    delivery_mode: 'template',
    template_name: templateJson.name,
    template_language: templateJson.language || 'es',
    template_id: templateJson.id || null,
    sent_at: new Date().toISOString(),
  };
}

async function createBudgetSignatureRequest({ publicId, actorId, payload = {} }) {
  const ttlHours = Number.parseInt(String(payload.ttl_hours ?? payload.validez_horas ?? 168), 10);
  const { budget, version, patient, clinic } = await loadBudgetSignatureContext(publicId);
  economicPrograms.assertOperational(parseJson(version.lines, []));
  await assertBudgetCommercial(parseJson(version.lines, []), { clinic });
  if (!['draft', 'presented'].includes(budget.status)) {
    throw domainError(
      409,
      'budget_signature_requires_presentable_budget',
      'Solo se puede presentar un presupuesto guardado o ya presentado.',
    );
  }
  const channel = cleanString(payload.target || payload.channel || 'patient_whatsapp', 40).toLowerCase();
  const normalizedChannel = channel === 'patient_whatsapp'
    ? 'whatsapp'
    : channel === 'patient_email'
      ? 'email'
      : channel === 'custom_email'
        ? 'custom_email'
        : channel === 'tablet'
          ? 'tablet'
          : channel;
  if (!BUDGET_SIGNATURE_CHANNELS.has(normalizedChannel)) {
    throw domainError(400, 'budget_signature_channel_invalid', 'El canal de envío no es válido.');
  }
  const requestType = cleanString(payload.request_type || 'accept_full', 30).toLowerCase();
  if (!BUDGET_SIGNATURE_TYPES.has(requestType)) {
    throw domainError(400, 'budget_signature_type_invalid', 'El tipo de solicitud no es válido.');
  }
  const proposal = serializePaymentProposal(version.payment_proposal);
  const modes = offeredPaymentModes(version);
  const selectedPaymentMode = validateSignaturePaymentMode(payload.selected_payment_mode || 'patient_choice', modes);
  const selectedFinancingMonths = selectedPaymentMode === 'external_financing'
    ? optionalPositiveInteger(payload.selected_financing_months) || defaultFinancingMonthsForProposal(proposal)
    : null;
  const collectionMethod = cleanString(
    payload.collection_method || defaultCollectionMethodForPaymentMode(selectedPaymentMode),
    40,
  ).toLowerCase();
  if (!ACCEPTANCE_COLLECTION_METHODS.has(collectionMethod)) {
    throw domainError(400, 'budget_signature_collection_method_invalid', 'El método de cobro previsto no es válido.');
  }
  const bankDataPolicy = cleanString(payload.bank_data_policy, 30).toLowerCase()
    || (payload.request_bank_data_now ? 'request_now' : 'defer');
  if (!BUDGET_SIGNATURE_BANK_POLICIES.has(bankDataPolicy)) {
    throw domainError(400, 'budget_signature_bank_policy_invalid', 'La política de datos bancarios no es válida.');
  }
  const acceptedLineKeys = requestType === 'accept_partial'
    ? acceptedLineKeysForRequest({ request_type: requestType, accepted_line_keys: payload.accepted_line_keys }, version, payload)
    : parseJson(version.lines, []).map((line) => line.key);
  const acceptedAmount = amountForAcceptedLineKeys(version, acceptedLineKeys, selectedPaymentMode);
  const promotionLines = parseJson(version.lines, []);
  await economicPromotions.assertContractable(promotionLines, {
    clinic, revalidate: budget.status === 'draft', keys: budget.status === 'draft' ? undefined : acceptedLineKeys,
  });
  const signatureChannel = normalizedChannel === 'tablet' ? 'tablet' : 'mobile';
  const now = new Date();
  const snapshot = {
    budget: {
      public_id: budget.public_id,
      number: budget.number,
      status: 'presented',
      valid_until: budget.valid_until,
    },
    version: serializeVersion(version),
    patient: mapPatientSnapshot(patient),
    clinic: await mapClinicSnapshot(clinic),
    request: {
      request_type: requestType,
      selected_payment_mode: selectedPaymentMode,
      selected_financing_months: selectedFinancingMonths,
      collection_method: collectionMethod,
      signature_channel: signatureChannel,
      bank_data_policy: bankDataPolicy,
      accepted_amount: acceptedAmount,
      accepted_line_keys: acceptedLineKeys,
    },
  };
  const request = await sequelize.transaction(async (transaction) => {
    const lockedBudget = await EconomicBudget.findOne({ where: { id: budget.id }, transaction, lock: transaction.LOCK.UPDATE });
    if (!lockedBudget || Number(lockedBudget.current_version) !== Number(version.version_number)
      || !['draft', 'presented'].includes(lockedBudget.status)) throw domainError(409, 'budget_acceptance_changed', 'El presupuesto ha cambiado. Vuelve a abrirlo antes de enviar la firma.');
    await assertBudgetCommercial(promotionLines, { clinic, transaction });
    await economicPromotions.assertContractable(promotionLines, {
      clinic, transaction, revalidate: lockedBudget.status === 'draft', keys: lockedBudget.status === 'draft' ? undefined : acceptedLineKeys,
    });
    const startsSent = ['email', 'custom_email', 'tablet'].includes(normalizedChannel);
    const row = await EconomicBudgetSignatureRequest.create({
      public_id: crypto.randomUUID(),
      budget_id: budget.id,
      clinic_id: budget.clinic_id,
      patient_id: budget.patient_id,
      budget_version: budget.current_version,
      request_type: requestType,
      status: startsSent ? 'sent' : 'pending',
      channel: normalizedChannel,
      recipient: normalizedChannel === 'custom_email'
        ? cleanString(payload.recipient_email || payload.email, 190)
        : normalizedChannel === 'email'
          ? mapPatientSnapshot(patient).email
          : normalizedChannel === 'whatsapp'
            ? mapPatientSnapshot(patient).phone
            : 'tablet_clinica',
      selected_payment_mode: selectedPaymentMode,
      selected_financing_months: selectedFinancingMonths,
      collection_method: collectionMethod,
      signature_channel: signatureChannel,
      bank_data_policy: bankDataPolicy,
      bank_data_status: bankDataPolicy === 'request_now' ? 'pending' : 'not_required',
      accepted_amount: acceptedAmount,
      accepted_line_keys: acceptedLineKeys,
      snapshot_json: snapshot,
      snapshot_hash: hashSnapshot(snapshot),
      expires_at: addHours(now, ttlHours),
      sent_at: startsSent ? now : null,
      delivery_result: normalizedChannel === 'email' || normalizedChannel === 'custom_email'
        ? { mocked: true, reason: 'email_delivery_pending' }
        : normalizedChannel === 'tablet'
          ? { queued_for_tablet: true }
        : null,
      created_by: actorId || null,
    }, { transaction });
    const token = signBudgetSignatureToken(row, {
      channel: signatureChannel,
      ttlHours: normalizedChannel === 'tablet' ? 12 : ttlHours,
    });
    const publicUrl = buildPublicBudgetSignatureUrl(
      token,
      payload.base_url || payload.baseUrl || null,
      normalizedChannel === 'tablet' ? 'tablet' : 'public',
    );
    await row.update({ public_url: publicUrl }, { transaction });
    row.public_url = publicUrl;
    await recordBudgetSignatureEvent(row, 'signature_request_created', { transaction });
    if (startsSent) {
      await recordBudgetSignatureEvent(row, 'signature_request_sent', {
        transaction,
        metadata: {
          delivery_result: normalizedChannel === 'tablet' ? { queued_for_tablet: true } : { mocked: true },
        },
      });
    }
    return row;
  });

  if (normalizedChannel === 'whatsapp') {
    let result;
    try {
      result = await sendBudgetSignatureWhatsapp({ request, patient, clinic, publicUrl: request.public_url });
    } catch (error) {
      await request.update({
        status: 'failed',
        delivery_result: {
          error: error.code || 'whatsapp_send_failed',
          message: error.message || 'No se pudo enviar el WhatsApp.',
          raw: error?.response?.data || null,
        },
      });
      await recordBudgetSignatureEvent(request, 'signature_request_failed', {
        metadata: {
          error: error.code || 'whatsapp_send_failed',
          message: error.message || 'No se pudo enviar el WhatsApp.',
        },
      });
      throw error;
    }
    await request.update({ status: 'sent', sent_at: new Date(), delivery_result: result });
    await recordBudgetSignatureEvent(request, 'signature_request_sent', {
      metadata: {
        delivery_mode: result.delivery_mode || 'template',
        template_name: result.template_name || null,
        provider_message_id: result.provider_message_id || null,
      },
    });
    await transitionBudget({
      publicId: budget.public_id,
      actorId,
      action: budget.status === 'presented' ? 'present_again' : 'present',
      payload: {
        presentation_channel: 'whatsapp',
        presentation_recipient: request.recipient,
        presentation_delivery_status: 'accepted',
        signature_request_public_id: request.public_id,
        provider_message_id: result.provider_message_id || null,
      },
    });
  } else if (normalizedChannel === 'tablet') {
    await transitionBudget({
      publicId: budget.public_id,
      actorId,
      action: budget.status === 'presented' ? 'present_again' : 'present',
      payload: {
        presentation_channel: 'tablet',
        presentation_recipient: request.recipient,
        presentation_delivery_status: 'available',
        signature_request_public_id: request.public_id,
      },
    });
  }

  return serializeBudgetSignatureRequest(await EconomicBudgetSignatureRequest.findByPk(request.id), { includeInternal: true });
}

async function findBudgetSignatureRequestFromToken(tokenRaw, { markViewed = false } = {}) {
  const token = verifyBudgetSignatureToken(tokenRaw);
  const request = await EconomicBudgetSignatureRequest.findOne({
    where: { public_id: cleanString(token.request_public_id, 36) },
  });
  if (!request) throw domainError(404, 'budget_signature_request_not_found', 'Solicitud de firma no encontrada.');
  if (request.expires_at && new Date(request.expires_at).getTime() < Date.now() && !['signed', 'expired'].includes(request.status)) {
    await request.update({ status: 'expired' });
    await recordBudgetSignatureEvent(request, 'signature_request_expired', {
      actorId: null,
      metadata: { reason: 'token_expired' },
    });
  }
  if (markViewed && ['pending', 'sent'].includes(request.status) && !request.viewed_at) {
    const budget = await EconomicBudget.findByPk(request.budget_id);
    const version = budget && await EconomicBudgetVersion.findOne({ where: { budget_id: budget.id, version_number: request.budget_version } });
    if (!budget || !version || budget.status !== 'presented' || Number(budget.current_version) !== Number(request.budget_version)) throw domainError(409, 'budget_acceptance_changed', 'El presupuesto ha cambiado. Solicita un enlace actualizado.');
    await assertBudgetCommercial(parseJson(version.lines, []), { clinicId: budget.clinic_id });
    const viewedAt = new Date();
    await request.update({ status: 'viewed', viewed_at: viewedAt });
    await recordBudgetSignatureEvent(request, 'signature_request_viewed', {
      actorId: null,
      createdAt: viewedAt,
      metadata: { source: 'public_signature_link' },
    });
  }
  return request;
}

async function getPublicBudgetSignatureRequest(tokenRaw) {
  const request = await findBudgetSignatureRequestFromToken(tokenRaw, { markViewed: true });
  return publicBudgetSignaturePayload(request);
}

async function applyBudgetSignatureAcceptance({ request, payload = {}, requestMeta = {} }) {
  return sequelize.transaction(async (transaction) => {
    const lockedRequest = await EconomicBudgetSignatureRequest.findOne({
      where: { id: request.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!lockedRequest) throw domainError(404, 'budget_signature_request_not_found', 'Solicitud de firma no encontrada.');
    if (lockedRequest.status === 'signed') {
      throw domainError(409, 'budget_signature_already_signed', 'Este presupuesto ya está firmado.');
    }
    if (!['pending', 'sent', 'viewed'].includes(lockedRequest.status)) {
      throw domainError(409, 'budget_signature_not_pending', 'Esta solicitud de firma ya no está pendiente.');
    }
    if (lockedRequest.expires_at && new Date(lockedRequest.expires_at).getTime() < Date.now()) {
      await lockedRequest.update({ status: 'expired' }, { transaction });
      throw domainError(401, 'expired_budget_signature_token', 'El enlace de firma ha caducado.');
    }
    const budget = await EconomicBudget.findOne({
      where: { id: lockedRequest.budget_id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!budget) throw domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
    if (budget.status !== 'presented') {
      throw domainError(409, 'budget_signature_budget_not_presented', 'El presupuesto ya no está pendiente de aceptación.');
    }
    if (Number(budget.current_version) !== Number(lockedRequest.budget_version)) {
      throw domainError(409, 'budget_signature_version_superseded', 'El presupuesto tiene una versión más reciente.');
    }
    const version = await EconomicBudgetVersion.findOne({
      where: { budget_id: budget.id, version_number: budget.current_version },
      transaction,
    });
    if (!version) throw domainError(404, 'budget_version_not_found', 'Versión de presupuesto no encontrada.');
    economicPrograms.assertOperational(parseJson(version.lines, []));
    await assertBudgetCommercial(parseJson(version.lines, []), { clinicId: budget.clinic_id, transaction });

    const selectedPaymentMode = resolveSignedPaymentMode({ request: lockedRequest, payload, version });
    const proposal = serializePaymentProposal(version.payment_proposal);
    const selectedFinancingMonths = selectedPaymentMode === 'external_financing'
      ? optionalPositiveInteger(payload.selected_financing_months)
        || lockedRequest.selected_financing_months
        || defaultFinancingMonthsForProposal(proposal)
      : null;
    if (selectedPaymentMode === 'external_financing'
      && !(proposal.financing_options || []).some((option) => Number(option.months) === Number(selectedFinancingMonths))) {
      throw domainError(400, 'accepted_financing_term_invalid', 'Selecciona uno de los plazos de financiación ofrecidos.');
    }
    const acceptedLineKeys = acceptedLineKeysForRequest(lockedRequest, version, payload);
    await economicPromotions.assertContractable(parseJson(version.lines, []), { keys: acceptedLineKeys });
    const acceptedAmount = amountForAcceptedLineKeys(version, acceptedLineKeys, selectedPaymentMode);
    if (payload.expected_version !== undefined && Number(payload.expected_version) !== Number(lockedRequest.budget_version)
      || payload.expected_accepted_amount !== undefined && (typeof payload.expected_accepted_amount !== 'number'
        || !Number.isFinite(payload.expected_accepted_amount) || payload.expected_accepted_amount !== acceptedAmount)) {
      throw domainError(409, 'budget_acceptance_changed', 'El presupuesto ha cambiado. Revisa de nuevo el importe antes de firmar.');
    }
    const transitionTo = lockedRequest.request_type === 'accept_partial' ? 'partially_accepted' : 'accepted';
    const bankData = normalizeBankDataForSignature(payload.bank_data);
    const bankDataStatus = bankData.iban
      ? 'complete'
      : lockedRequest.bank_data_policy === 'request_now' ? 'pending' : lockedRequest.bank_data_status;
    const signerName = cleanString(payload.signer_name, 180) || parseJson(lockedRequest.snapshot_json, {}).patient?.name || 'Paciente';
    const signaturePayload = {
      acceptance_quote: budgetAmounts.acceptanceQuote(version, acceptedLineKeys, selectedPaymentMode),
      signer_name: signerName,
      signer_role: cleanString(payload.signer_role || 'patient', 40) || 'patient',
      signed_at: new Date().toISOString(),
      method: lockedRequest.signature_channel === 'tablet' ? 'tablet_signature' : 'mobile_signature',
      accepted_statement: payload.accepted_statement !== false,
      signature_data_url: cleanString(payload.signature_data_url, 200000) || null,
      ip: requestMeta.ip || null,
      user_agent: requestMeta.user_agent || null,
      selected_payment_mode: selectedPaymentMode,
      selected_financing_months: selectedFinancingMonths,
      bank_data: bankData.iban ? bankData : null,
    };

    const now = new Date();
    await lockedRequest.update({
      status: 'signed',
      signed_at: now,
      accepted_amount: acceptedAmount,
      accepted_line_keys: acceptedLineKeys,
      selected_payment_mode: selectedPaymentMode || lockedRequest.selected_payment_mode,
      selected_financing_months: selectedFinancingMonths,
      bank_data_status: bankDataStatus,
      signed_payload: signaturePayload,
    }, { transaction });
    await budget.update({
      status: transitionTo,
      responded_at: now,
      accepted_amount: acceptedAmount,
      updated_by: lockedRequest.created_by,
    }, { transaction });
    await EconomicBudgetEvent.create({
      budget_id: budget.id,
      version_number: budget.current_version,
      event_type: transitionTo === 'accepted' ? 'accepted' : 'partially_accepted',
      from_status: 'presented',
      to_status: transitionTo,
      metadata: {
        reason: 'budget_signature_request_signed',
        signature_request_id: lockedRequest.public_id,
        accepted_line_keys: acceptedLineKeys,
        accepted_amount: acceptedAmount,
        selected_payment_mode: selectedPaymentMode,
        selected_financing_months: selectedFinancingMonths,
        financing_provider: selectedPaymentMode === 'external_financing'
          ? cleanString(payload.financing_provider, 120) || null
          : null,
        financing_status: selectedPaymentMode === 'external_financing' ? 'pending_approval' : null,
        financing_fallback_mode: null,
        collection_method: lockedRequest.collection_method || defaultCollectionMethodForPaymentMode(selectedPaymentMode),
        send_channel: lockedRequest.channel === 'custom_email' ? 'email' : lockedRequest.channel,
        signature_channel: lockedRequest.signature_channel,
        bank_data_status: bankDataStatus,
      },
      actor_id: null,
      created_at: now,
    }, { transaction });
    await recordBudgetSignatureEvent(lockedRequest, 'signature_request_signed', {
      transaction,
      actorId: null,
      createdAt: now,
      metadata: {
        selected_payment_mode: selectedPaymentMode,
        selected_financing_months: selectedFinancingMonths,
        accepted_line_keys: acceptedLineKeys,
        accepted_amount: acceptedAmount,
        bank_data_status: bankDataStatus,
      },
    });
    await activateVouchers({ budget, rule: 'on_acceptance', actorId: lockedRequest.created_by, transaction });
    return lockedRequest;
  });
}

async function signPublicBudgetSignatureRequest(tokenRaw, payload = {}, requestMeta = {}) {
  const request = await findBudgetSignatureRequestFromToken(tokenRaw);
  if (!payload.accepted_statement) {
    throw domainError(400, 'budget_signature_statement_required', 'Debes aceptar la declaración de firma.');
  }
  if (!cleanString(payload.signature_data_url, 200000)) {
    throw domainError(400, 'budget_signature_drawn_signature_required', 'Falta la firma manuscrita.');
  }
  await applyBudgetSignatureAcceptance({ request, payload, requestMeta });
  const refreshed = await EconomicBudgetSignatureRequest.findByPk(request.id);
  return publicBudgetSignaturePayload(refreshed);
}

async function listTabletBudgetSignatureRequestsForClinic({ clinicId, q = null, limit = 80 }) {
  const where = {
    clinic_id: positiveInteger(clinicId, 'clinic_id'),
    channel: 'tablet',
    status: { [Op.in]: ['pending', 'sent', 'viewed'] },
    [Op.or]: [
      { expires_at: null },
      { expires_at: { [Op.gt]: new Date() } },
    ],
  };
  const rows = await EconomicBudgetSignatureRequest.findAll({
    where,
    order: [['created_at', 'DESC']],
    limit: Math.min(Number(limit) || 80, 150),
  });
  const query = cleanString(q, 180).toLowerCase();
  const items = rows.map((row) => {
    const snapshot = parseJson(row.snapshot_json, {});
    const patient = snapshot.patient || {};
    const budget = snapshot.budget || {};
    return {
      type: 'budget',
      id: row.public_id,
      public_id: row.public_id,
      status: row.status,
      due_at: row.created_at,
      expires_at: row.expires_at,
      required_count: 1,
      signed_count: 0,
      pending_count: 1,
      blocking_pending: 1,
      paciente: {
        id_paciente: row.patient_id,
        public_id: patient.public_id || null,
        nombre_completo: patient.name || 'Paciente',
        telefono: patient.phone || null,
      },
      tratamiento: {
        id_tratamiento: null,
        nombre: `Presupuesto ${budget.number || ''}`.trim(),
      },
      cita: {
        id_cita: null,
        inicio: null,
        estado: null,
      },
      documents: [{
        id: row.id,
        public_id: row.public_id,
        title: `Presupuesto ${budget.number || ''}`.trim(),
        purpose: 'financial',
        status: row.status === 'viewed' ? 'viewed' : 'pending',
        required: true,
        blocking_policy: 'hard',
      }],
      budget: {
        number: budget.number || null,
        total: numberValue(snapshot.version?.totals?.total),
      },
    };
  });
  return query
    ? items.filter((item) => {
      const haystack = [
        item.paciente.nombre_completo,
        item.tratamiento.nombre,
        item.public_id,
      ].join(' ').toLowerCase();
      return query.split(/\s+/).filter(Boolean).every((term) => haystack.includes(term));
    })
    : items;
}

async function createTabletBudgetSignatureSession({ requestId, clinicId, payload = {} }) {
  const request = await EconomicBudgetSignatureRequest.findOne({
    where: {
      public_id: cleanString(requestId, 36),
      clinic_id: positiveInteger(clinicId, 'clinic_id'),
      channel: 'tablet',
      status: { [Op.in]: ['pending', 'sent', 'viewed'] },
    },
  });
  if (!request) {
    throw domainError(404, 'budget_signature_request_not_found', 'Solicitud de firma no encontrada.');
  }
  const token = signBudgetSignatureToken(request, {
    channel: 'tablet',
    ttlHours: payload.ttl_hours ?? payload.validez_horas ?? 12,
  });
  const publicUrl = buildPublicBudgetSignatureUrl(token, payload.base_url || payload.baseUrl || null, 'tablet');
  const sentAt = new Date();
  await request.update({
    public_url: publicUrl,
    status: request.status === 'pending' ? 'sent' : request.status,
    sent_at: request.sent_at || sentAt,
  });
  await recordBudgetSignatureEvent(request, 'signature_request_sent', {
    createdAt: sentAt,
    metadata: {
      reason: 'tablet_session_created',
      public_url: publicUrl,
    },
  });
  return {
    request_id: request.public_id,
    public_token: token,
    public_url: publicUrl,
    expires_at: jwt.decode(token)?.exp ? new Date(jwt.decode(token).exp * 1000).toISOString() : null,
  };
}

function paymentAppliedToBudget(payment) {
  const application = parseJson(payment.application, {});
  return roundMoney((Array.isArray(application.allocations) ? application.allocations : [])
    .filter((item) => ['budget', 'budget_line'].includes(item.target_type))
    .reduce((sum, item) => sum + numberValue(item.amount), 0));
}

async function conceptAdjustments(budgetId, transaction) {
  const rows = db.EconomicConceptAdjustment ? await db.EconomicConceptAdjustment.findAll({ where: { budget_id: budgetId }, transaction }) : [];
  return { rows, cancelled: roundMoney(rows.reduce((sum, row) => sum + numberValue(row.cancelled_amount), 0)),
    released: roundMoney(rows.reduce((sum, row) => sum + numberValue(row.refund_amount) + numberValue(row.credited_amount), 0)) };
}

async function createPayment({ publicId, actorId, payload }) {
  return sequelize.transaction(async (transaction) => {
    const budget = await loadBudgetByPublicId(publicId, transaction);
    await Paciente.findByPk(budget.patient_id, {
      attributes: ['id_paciente'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const ledger = require('../lib/economic-concept-ledger');
    const requestKey = payload.idempotency_key ? ledger.key(payload.idempotency_key) : null, requestHash = ledger.hash(payload);
    if (requestKey) {
      const prior = await EconomicBudgetEvent.findOne({ where: { budget_id: budget.id, event_type: 'payment_recorded', metadata: { request_key: requestKey } } });
      if (prior) {
        const receipt = parseJson(prior.metadata, {});
        if (receipt.request_hash !== requestHash || Number(prior.actor_id) !== Number(actorId)) throw domainError(409, 'economic_request_conflict', 'La solicitud ya se utilizó para otro cobro.');
        return { ...receipt.payment, replayed: true };
      }
    }
    if (db.EconomicFundingPart && !Number.isSafeInteger(payload.expected_version)) throw domainError(428, 'budget_version_required', 'Vuelve a consultar el presupuesto antes de registrar el cobro.', { applied: false });
    if (payload.expected_version !== undefined && Number(payload.expected_version) !== Number(budget.current_version)) throw domainError(409, 'budget_version_conflict', 'El presupuesto ha cambiado. Revisa sus conceptos.', { applied: false });
    if (!['accepted', 'partially_accepted', 'presented'].includes(budget.status)) {
      throw domainError(409, 'budget_not_payable', 'El presupuesto todavía no admite cobros.');
    }
    const amount = roundMoney(payload.amount);
    const method = cleanString(payload.method, 20).toLowerCase();
    if (amount <= 0) throw domainError(400, 'payment_amount_invalid', 'El importe debe ser mayor que cero.');
    if (!PAYMENT_METHODS.has(method)) throw domainError(400, 'payment_method_invalid', 'El método de cobro no es válido.');
    const allocations = Array.isArray(payload.allocations) ? payload.allocations.map((item) => ({
      target_type: cleanString(item.target_type, 30),
      line_key: cleanString(item.line_key, 80) || null,
      amount: roundMoney(item.amount),
      label: cleanString(item.label, 180) || null,
    })) : [];
    if (!allocations.length || allocations.some((item) => item.amount <= 0)) {
      throw domainError(400, 'payment_allocations_required', 'Indica a qué se aplica el cobro.');
    }
    const allocationTotal = roundMoney(allocations.reduce((sum, item) => sum + item.amount, 0));
    if (ledger.cents(allocationTotal) !== ledger.cents(amount)) {
      throw domainError(400, 'payment_allocation_total_mismatch', 'La aplicación del cobro debe sumar el importe recibido.');
    }
    if (allocations.some((item) => !['budget', 'budget_line', 'wallet'].includes(item.target_type))) {
      throw domainError(400, 'payment_allocation_target_invalid', 'Uno de los destinos del cobro no es válido.');
    }
    const budgetApplication = roundMoney(allocations
      .filter((item) => ['budget', 'budget_line'].includes(item.target_type))
      .reduce((sum, item) => sum + item.amount, 0));
    const [version, previousPayments, appliedWalletEntries] = await Promise.all([
      EconomicBudgetVersion.findOne({
        where: { budget_id: budget.id, version_number: budget.current_version },
        transaction,
      }),
      EconomicPayment.findAll({
        where: { budget_id: budget.id, status: 'confirmed' },
        transaction,
      }),
      PatientWalletEntry.findAll({
        where: { budget_id: budget.id, status: 'confirmed', entry_type: 'allocation' },
        transaction,
      }),
    ]);
    const versionLines = parseJson(version?.lines, []);
    const adjustments = await conceptAdjustments(budget.id, transaction);
    const acceptedEvents = db.EconomicFundingPart ? await EconomicBudgetEvent.findAll({ where: { budget_id: budget.id }, order: [['id', 'ASC']], transaction }) : [];
    const acceptedLines = db.EconomicFundingPart ? ledger.acceptedLines(budget, version, acceptedEvents) : versionLines;
    const linesByKey = new Map(acceptedLines.map((line) => [String(line.key), line]));
    if (db.EconomicFundingPart) {
      const state = await require('./economicFunding.service').createService({ db }).load({ clinicId: budget.clinic_id, patientId: budget.patient_id, transaction, persist: true });
      const unassigned = state.parts.some(part => String(part.budget_id) === String(budget.id) && !part.line_key && ledger.cents(part.amount) > require('./economicFunding.service').createService({ db }).released(state, part.funding_key));
      if (payload.generic === true && (!unassigned || allocations.some(row => row.target_type !== 'budget' || row.line_key))) throw domainError(400, 'payment_generic_not_required', 'El cobro genérico sólo está disponible para presupuestos con cobros históricos sin atribución.');
      if (acceptedLines.length > 1 && allocations.some(row => row.target_type === 'budget') && !(payload.generic === true && unassigned)) throw domainError(400, 'payment_concepts_required', 'Selecciona los conceptos a los que corresponde este nuevo cobro. Los cobros anteriores sin asignar se conservan.');
      if (unassigned && allocations.some(row => row.target_type === 'budget_line')) throw domainError(409, 'payment_attribution_review_required', 'Hay cobros anteriores sin atribución. Usa un cobro genérico explícito o revisa su aplicación antes de cobrar por conceptos.');
    }
    const requestedByLine = new Map();
    for (const allocation of allocations.filter((item) => item.target_type === 'budget_line')) {
      if (!allocation.line_key || !linesByKey.has(String(allocation.line_key))) {
        throw domainError(400, 'payment_budget_line_invalid', 'Una aplicación apunta a un concepto que no existe.');
      }
      const key = String(allocation.line_key);
      requestedByLine.set(key, roundMoney((requestedByLine.get(key) || 0) + allocation.amount));
    }
    const previouslyAppliedByLine = new Map();
    for (const previousPayment of previousPayments) {
      const previousApplication = parseJson(previousPayment.application, {});
      for (const allocation of Array.isArray(previousApplication.allocations)
        ? previousApplication.allocations
        : []) {
        if (allocation.target_type !== 'budget_line' || !allocation.line_key) continue;
        const key = String(allocation.line_key);
        previouslyAppliedByLine.set(
          key,
          roundMoney((previouslyAppliedByLine.get(key) || 0) + numberValue(allocation.amount))
        );
      }
    }
    for (const [lineKey, requested] of requestedByLine) {
      const lineAdjustments = adjustments.rows.filter(row => row.line_key === lineKey);
      const lineTotal = roundMoney(numberValue(linesByKey.get(lineKey)?.contracted_amount ?? linesByKey.get(lineKey)?.total) - lineAdjustments.reduce((sum, row) => sum + numberValue(row.cancelled_amount), 0));
      const previous = Math.max(0, roundMoney((previouslyAppliedByLine.get(lineKey) || 0) - lineAdjustments.reduce((sum, row) => sum + numberValue(row.refund_amount) + numberValue(row.credited_amount), 0)));
      if (ledger.cents(roundMoney(previous + requested)) > ledger.cents(lineTotal)) {
        throw domainError(
          400,
          'payment_exceeds_budget_line_pending',
          'El importe aplicado supera lo pendiente del concepto.',
          { line_key: lineKey, pending: roundMoney(Math.max(0, lineTotal - previous)) }
        );
      }
    }
    const payable = Math.max(0, roundMoney(budgetAmounts.payableAmount(budget, version) - adjustments.cancelled));
    const previouslyApplied = roundMoney(
      previousPayments.reduce((sum, item) => sum + paymentAppliedToBudget(item), 0)
      + appliedWalletEntries.reduce((sum, item) => sum + Math.abs(numberValue(item.amount)), 0) - adjustments.released
    );
    const pending = roundMoney(Math.max(0, payable - previouslyApplied));
    if (ledger.cents(budgetApplication) > ledger.cents(pending)) {
      throw domainError(
        400,
        'payment_exceeds_budget_pending',
        'El importe aplicado supera lo pendiente del presupuesto.',
        { pending, requested: budgetApplication }
      );
    }
    const payment = await EconomicPayment.create({
      public_id: crypto.randomUUID(),
      clinic_id: budget.clinic_id,
      patient_id: budget.patient_id,
      budget_id: budget.id,
      budget_version: budget.current_version,
      amount,
      method,
      reference: cleanString(payload.reference, 120) || null,
      application: { allocations },
      notes: cleanString(payload.notes, 2000) || null,
      paid_at: dateOrNull(payload.paid_at) || new Date(),
      created_by: actorId,
    }, { transaction });
    for (const allocation of allocations.filter((item) => item.target_type === 'wallet')) {
      await PatientWalletEntry.create({
        public_id: crypto.randomUUID(),
        clinic_id: budget.clinic_id,
        patient_id: budget.patient_id,
        payment_id: payment.id,
        budget_id: null,
        entry_type: 'deposit',
        amount: allocation.amount,
        reference: payment.reference,
        notes: allocation.label || 'Anticipo del paciente',
        occurred_at: payment.paid_at,
        created_by: actorId,
        created_at: new Date(),
      }, { transaction });
    }
    await activateVouchers({ budget, rule: 'on_first_payment', actorId, transaction });
    if (roundMoney(previouslyApplied + budgetApplication) >= payable) {
      await activateVouchers({ budget, rule: 'on_full_payment', actorId, transaction });
    }
    if (db.EconomicFundingPart) await require('./economicFunding.service').createService({ db }).load({ clinicId: budget.clinic_id, patientId: budget.patient_id, transaction, persist: true });
    const dto = serializePayment(payment, budget.public_id);
    if (requestKey) await EconomicBudgetEvent.create({ budget_id: budget.id, version_number: budget.current_version, event_type: 'payment_recorded', from_status: budget.status, to_status: budget.status,
      metadata: { request_key: requestKey, request_hash: requestHash, payment: dto }, actor_id: actorId, created_at: new Date() }, { transaction });
    return { ...dto, replayed: false };
  });
}

function walletRequest(payload, kind, context) {
  const ledger = require('../lib/economic-concept-ledger');
  const key = payload.idempotency_key == null ? null : ledger.key(payload.idempotency_key);
  return { key, hash: key ? ledger.hash({ kind, ...context, payload }) : null };
}

function assertWalletReceipt(command, request, actorId, kind, context) {
  const receipt = command?.receipt, proof = receipt?.command;
  if (command?.schema_version !== 1 || command.kind !== kind || command.idempotency_key !== request.key
    || command.request_hash !== request.hash || Number(command.actor_id) !== Number(actorId)
    || !proof || proof.kind !== kind || proof.idempotency_key !== request.key || proof.applied !== true
    || Number(proof.clinic_id) !== Number(context.clinic_id) || Number(proof.patient_id) !== Number(context.patient_id)
    || (context.budget_id && proof.budget_id !== context.budget_id)) {
    throw domainError(409, 'economic_request_conflict', 'La solicitud ya se utilizó para otra operación.');
  }
  if (!Number.isFinite(receipt.balance) || !Number.isFinite(proof.amount) || proof.amount <= 0
    || (kind === 'wallet_deposit' && (!receipt.payment?.id || !receipt.wallet_entry?.id))
    || (kind === 'wallet_apply' && !receipt.entry?.id)) {
    throw domainError(409, 'wallet_receipt_requires_review', 'El recibo de esta operación requiere revisión. No repitas el movimiento.');
  }
  return receipt;
}

async function createWalletDeposit({ patientIdentifier, clinicId, actorId, payload }) {
  const context = await loadContext(patientIdentifier, clinicId), patient = context.patient;
  clinicId = context.clinicId;
  const scope = { clinic_id: clinicId, patient_id: Number(patient.id_paciente) };
  const request = walletRequest(payload, 'wallet_deposit', scope);
  return sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
    await Paciente.findByPk(patient.id_paciente, { attributes: ['id_paciente'], transaction, lock: transaction.LOCK.UPDATE });
    if (request.key) {
      const matches = await EconomicPayment.findAll({ where: { clinic_id: clinicId, patient_id: patient.id_paciente,
        budget_id: null, application: { wallet_command: { idempotency_key: request.key } } }, limit: 2, transaction, lock: transaction.LOCK.UPDATE });
      if (matches.length > 1) throw domainError(409, 'wallet_receipt_requires_review', 'La identidad de este anticipo es ambigua. Revisa el diario antes de repetirlo.');
      const prior = matches[0];
      if (prior) {
        const receipt = assertWalletReceipt(parseJson(prior.application, {}).wallet_command, request, actorId, 'wallet_deposit', scope);
        const entry = await PatientWalletEntry.findOne({ where: { public_id: receipt.wallet_entry?.id, payment_id: prior.id,
          clinic_id: clinicId, patient_id: patient.id_paciente, entry_type: 'deposit' }, transaction, lock: transaction.LOCK.UPDATE });
        if (!entry || Number(prior.created_by) !== Number(actorId) || Number(entry.created_by) !== Number(actorId) || receipt.payment?.id !== prior.public_id || Number(receipt.payment.amount) !== Number(prior.amount)
          || receipt.payment.method !== prior.method || Number(receipt.wallet_entry.amount) !== Number(entry.amount)
          || Number(entry.amount) !== Number(prior.amount) || Number(receipt.command.amount) !== Number(prior.amount)) {
          throw domainError(409, 'wallet_receipt_requires_review', 'El recibo de este anticipo requiere revisión. No crees otro depósito.');
        }
        return { ...cloneJson(receipt), replayed: true, current_state: { payment_status: prior.status, wallet_entry_status: entry.status, balance: await walletBalance({clinicId,patientId:patient.id_paciente,transaction}) } };
      }
    }
    try {
      const amount = roundMoney(payload.amount), method = cleanString(payload.method, 20).toLowerCase();
      if (!Number.isFinite(Number(payload.amount)) || amount <= 0) throw domainError(400, 'payment_amount_invalid', 'El importe debe ser mayor que cero.');
      if (!PAYMENT_METHODS.has(method)) throw domainError(400, 'payment_method_invalid', 'El método de cobro no es válido.');
      const payment = await EconomicPayment.create({ public_id: crypto.randomUUID(), clinic_id: clinicId, patient_id: patient.id_paciente,
        budget_id: null, budget_version: null, amount, method, reference: cleanString(payload.reference, 120) || null,
        application: { allocations: [{ target_type: 'wallet', line_key: null, amount, label: cleanString(payload.label, 180) || 'Anticipo del paciente' }] },
        notes: cleanString(payload.notes, 2000) || null, paid_at: dateOrNull(payload.paid_at) || new Date(), created_by: actorId }, { transaction });
      const entry = await PatientWalletEntry.create({ public_id: crypto.randomUUID(), clinic_id: clinicId, patient_id: patient.id_paciente,
        payment_id: payment.id, budget_id: null, entry_type: 'deposit', amount, reference: payment.reference,
        notes: cleanString(payload.label, 180) || 'Anticipo del paciente', occurred_at: payment.paid_at, created_by: actorId, created_at: new Date() }, { transaction });
      const receipt = { payment: serializePayment(payment), wallet_entry: serializeWalletEntry(entry),
        balance: await walletBalance({ clinicId, patientId: patient.id_paciente, transaction }),
        ...(request.key ? { command: { kind: 'wallet_deposit', idempotency_key: request.key, applied: true, ...scope, amount } } : {}) };
      if (request.key) await payment.update({ application: { ...parseJson(payment.application, {}), wallet_command: {
        schema_version: 1, kind: 'wallet_deposit', idempotency_key: request.key, request_hash: request.hash, actor_id: Number(actorId), receipt: cloneJson(receipt) } } }, { transaction });
      return { ...receipt, replayed: false, current_state: { payment_status: payment.status, wallet_entry_status: entry.status, balance: receipt.balance } };
    } catch (error) {
      if (error.statusCode) error.details = { ...error.details, applied: false };
      throw error;
    }
  });
}

async function voidPayment({ publicId, actorId, payload }) {
  return sequelize.transaction(async (transaction) => {
    const located = await EconomicPayment.findOne({ where: { public_id: cleanString(publicId, 36) }, attributes: ['id', 'patient_id'] });
    if (!located) throw domainError(404, 'payment_not_found', 'Cobro no encontrado.');
    await Paciente.findByPk(located.patient_id, { attributes: ['id_paciente'], transaction, lock: transaction.LOCK.UPDATE });
    const payment = await EconomicPayment.findOne({
      where: { public_id: cleanString(publicId, 36) },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!payment) throw domainError(404, 'payment_not_found', 'Cobro no encontrado.');
    await Paciente.findByPk(payment.patient_id, {
      attributes: ['id_paciente'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    await require('./accountingBank.service').assertTargetEditable({clinicId:payment.clinic_id,type:'payment',id:payment.public_id,transaction});
    if (payment.status !== 'confirmed') {
      throw domainError(409, 'payment_not_voidable', 'El cobro ya no está confirmado.');
    }
    if (db.EconomicFiscalCoverage) {
      const coverage = await db.EconomicFiscalCoverage.findAll({ where: { payment_id: payment.id, document_type: { [Op.in]: ['invoice', 'credit_note'] }, status: 'issued' }, transaction });
      if (coverage.reduce((sum, row) => sum + numberValue(row.amount), 0) > 0.001) throw domainError(409, 'payment_fiscal_rectification_required', 'Este cobro tiene una factura emitida. Corrige el concepto con su rectificativa; no se anula el documento histórico.');
    }
    if (db.EconomicConceptAdjustment) {
      const changes = await db.EconomicConceptAdjustment.findAll({ where: { clinic_id: payment.clinic_id, patient_id: payment.patient_id }, transaction });
      if (changes.some(row => parseJson(row.funding_allocations, []).some(part => Number(part.payment_id) === Number(payment.id) && numberValue(part.amount) > 0))) throw domainError(409, 'payment_settled_concept_locked', 'Parte del cobro ya se ha devuelto o convertido en saldo mediante una corrección. Conserva el cobro y su historial.');
      const historical = await PatientFiscalDocument.findAll({ where: { clinic_id: payment.clinic_id, patient_id: payment.patient_id, status: 'issued', document_type: { [Op.in]: ['invoice', 'receipt'] }, [Op.or]: [{ payment_id: payment.id }, ...(payment.budget_id ? [{ budget_id: payment.budget_id }] : [])] }, transaction });
      if (historical.length) throw domainError(409, 'payment_fiscal_rectification_required', 'Este cobro conserva documentación fiscal emitida. Corrige el concepto y conserva los documentos históricos.');
    }
    const sourceWallet = await PatientWalletEntry.findAll({ where: { payment_id: payment.id, clinic_id: payment.clinic_id, patient_id: payment.patient_id, status: 'confirmed' }, transaction });
    if (sourceWallet.length) {
      const currentBalance = await walletBalance({ clinicId: payment.clinic_id, patientId: payment.patient_id, transaction });
      const removed = sourceWallet.reduce((sum, row) => sum + numberValue(row.amount), 0);
      if (roundMoney(currentBalance - removed) < 0) throw domainError(409, 'payment_wallet_already_applied', 'El anticipo ya se ha utilizado. Conserva el ingreso y revisa su aplicación antes de anularlo.');
    }
    const reason = cleanString(payload.reason, 500);
    if (!reason) throw domainError(400, 'payment_void_reason_required', 'Indica el motivo de la anulación.');
    await payment.update({
      status: 'voided',
      notes: [payment.notes, `Anulado: ${reason}`].filter(Boolean).join('\n'),
    }, { transaction });
    const walletEntries = await PatientWalletEntry.findAll({
      where: { payment_id: payment.id, status: 'confirmed' },
      transaction,
    });
    for (const entry of walletEntries) {
      await entry.update({
        status: 'voided',
        notes: [entry.notes, `Anulado: ${reason}`].filter(Boolean).join('\n'),
      }, { transaction });
    }
    return serializePayment(payment);
  });
}

async function walletBalance({ clinicId, patientId, transaction = null }) {
  const entries = await PatientWalletEntry.findAll({
    where: { clinic_id: clinicId, patient_id: patientId, status: 'confirmed' },
    transaction,
  });
  return roundMoney(entries.reduce((sum, entry) => sum + numberValue(entry.amount), 0));
}

async function applyWallet({ publicId, actorId, payload }) {
  return sequelize.transaction({ isolationLevel: 'READ COMMITTED' }, async (transaction) => {
    const budget = await loadBudgetByPublicId(publicId, transaction);
    const scope = { clinic_id: Number(budget.clinic_id), patient_id: Number(budget.patient_id), budget_id: budget.public_id };
    const request = walletRequest(payload, 'wallet_apply', scope);
    if (request.key) {
      const budgets = await EconomicBudget.findAll({ where: { clinic_id: budget.clinic_id, patient_id: budget.patient_id }, attributes: ['id'], transaction });
      const matches = await EconomicBudgetEvent.findAll({ where: { budget_id: { [Op.in]: budgets.map(row => row.id) },
        event_type: 'payment_recorded', metadata: { request_key: request.key } }, limit: 2, transaction, lock: transaction.LOCK.UPDATE });
      if (matches.length) {
        if (matches.length !== 1) throw domainError(409, 'wallet_receipt_requires_review', 'La identidad de esta aplicación es ambigua. Revisa el diario antes de repetirla.');
        if (Number(matches[0].budget_id) !== Number(budget.id)) throw domainError(409, 'economic_request_conflict', 'La solicitud ya corresponde a otro presupuesto.');
        const metadata = parseJson(matches[0].metadata, {});
        const receipt = assertWalletReceipt(metadata.wallet_command, request, actorId, 'wallet_apply', scope);
        const entry = await PatientWalletEntry.findOne({ where: { public_id: receipt.entry?.id, clinic_id: budget.clinic_id,
          patient_id: budget.patient_id, budget_id: budget.id, entry_type: 'allocation' }, transaction, lock: transaction.LOCK.UPDATE });
        if (metadata.operation !== 'wallet_apply' || metadata.request_hash !== request.hash || Number(entry?.created_by) !== Number(actorId) || Number(matches[0].actor_id) !== Number(actorId) || !entry
          || Number(receipt.entry.amount) !== Number(entry.amount) || Number(entry.amount) !== -Number(receipt.command.amount)) {
          throw domainError(409, 'wallet_receipt_requires_review', 'El recibo de esta aplicación requiere revisión. No repitas el movimiento.');
        }
        return { ...cloneJson(receipt), replayed: true, current_state: { wallet_entry_status: entry.status, budget_status: budget.status, budget_version: Number(budget.current_version), balance: await walletBalance({clinicId:budget.clinic_id,patientId:budget.patient_id,transaction}) } };
      }
    }
    try {
    if (payload.expected_version !== undefined && (!Number.isSafeInteger(payload.expected_version) || payload.expected_version !== Number(budget.current_version))) throw domainError(409, 'budget_version_conflict', 'El presupuesto ha cambiado. Revisa antes de aplicar saldo.', { applied: false });
    if (!['accepted', 'partially_accepted', 'presented'].includes(budget.status)) {
      throw domainError(409, 'budget_not_payable', 'El presupuesto todavía no admite saldo.');
    }
    await Paciente.findByPk(budget.patient_id, {
      attributes: ['id_paciente'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    const amount = roundMoney(payload.amount);
    const available = await walletBalance({
      clinicId: budget.clinic_id,
      patientId: budget.patient_id,
      transaction,
    });
    if (amount <= 0 || amount > available) {
      throw domainError(400, 'wallet_balance_insufficient', 'El saldo disponible no cubre el importe solicitado.', {
        available,
      });
    }
    const [version, confirmedPayments, previousAllocations] = await Promise.all([
      EconomicBudgetVersion.findOne({
        where: { budget_id: budget.id, version_number: budget.current_version },
        transaction,
      }),
      EconomicPayment.findAll({
        where: { budget_id: budget.id, status: 'confirmed' },
        transaction,
      }),
      PatientWalletEntry.findAll({
        where: { budget_id: budget.id, status: 'confirmed', entry_type: 'allocation' },
        transaction,
      }),
    ]);
    const adjustments = await conceptAdjustments(budget.id, transaction);
    const payable = Math.max(0, roundMoney(budgetAmounts.payableAmount(budget, version) - adjustments.cancelled));
    const alreadyApplied = roundMoney(
      confirmedPayments.reduce((sum, item) => sum + paymentAppliedToBudget(item), 0)
      + previousAllocations.reduce((sum, item) => sum + Math.abs(numberValue(item.amount)), 0) - adjustments.released
    );
    const pending = roundMoney(Math.max(0, payable - alreadyApplied));
    if (Math.round(amount * 100) > Math.round(pending * 100)) {
      throw domainError(400, 'wallet_allocation_exceeds_pending', 'El saldo aplicado supera lo pendiente.', {
        pending,
      });
    }
    const entry = await PatientWalletEntry.create({
      public_id: crypto.randomUUID(),
      clinic_id: budget.clinic_id,
      patient_id: budget.patient_id,
      budget_id: budget.id,
      entry_type: 'allocation',
      amount: -amount,
      reference: cleanString(payload.reference, 120) || budget.number,
      notes: cleanString(payload.notes, 2000) || `Aplicado a ${budget.number}`,
      occurred_at: new Date(),
      created_by: actorId,
      created_at: new Date(),
    }, { transaction });
    if (roundMoney(alreadyApplied + amount) >= payable) {
      await activateVouchers({ budget, rule: 'on_full_payment', actorId, transaction });
    }
    const receipt = { entry: serializeWalletEntry(entry, budget.public_id), balance: roundMoney(available - amount),
      ...(request.key ? { command: { kind: 'wallet_apply', idempotency_key: request.key, applied: true, ...scope, amount } } : {}) };
    if (request.key) await EconomicBudgetEvent.create({ budget_id: budget.id, version_number: budget.current_version, event_type: 'payment_recorded',
      from_status: budget.status, to_status: budget.status, actor_id: actorId, created_at: new Date(), metadata: { operation: 'wallet_apply', request_key: request.key,
        request_hash: request.hash, wallet_command: { schema_version: 1, kind: 'wallet_apply', idempotency_key: request.key, request_hash: request.hash,
          actor_id: Number(actorId), receipt: cloneJson(receipt) } } }, { transaction });
    return { ...receipt, replayed: false, current_state: { wallet_entry_status: entry.status, budget_status: budget.status, budget_version: Number(budget.current_version), balance: receipt.balance } };
    } catch (error) {
      if (error.statusCode) error.details = { ...error.details, applied: false };
      throw error;
    }
  });
}

async function consumeVoucher({ publicId, actorId, payload }) {
  return sequelize.transaction(async (transaction) => {
    const voucher = await PatientVoucher.findOne({
      where: { public_id: cleanString(publicId, 36) },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!voucher) throw domainError(404, 'voucher_not_found', 'Bono no encontrado.');
    if (voucher.source_system === 'treatment_program') throw domainError(409, 'program_unit_consumption_pending', 'El consumo de programas debe identificar la cita de su plan. Esta operación está pendiente de habilitar.');
    const appointmentId = optionalPositiveInteger(payload.appointment_id);
    if (appointmentId) {
      const existingMovement = await PatientVoucherMovement.findOne({
        where: {
          voucher_id: voucher.id,
          movement_type: 'consumption',
          appointment_id: appointmentId,
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (existingMovement) {
        return {
          voucher: serializeVoucher(voucher, [existingMovement]),
          movement: existingMovement.toJSON(),
          already_consumed: true,
        };
      }
    }
    if (voucher.status !== 'active') throw domainError(409, 'voucher_not_active', 'El bono no está activo.');
    const units = roundMoney(payload.units);
    const available = numberValue(voucher.available_units);
    if (units <= 0 || units > available) {
      throw domainError(400, 'voucher_units_invalid', 'Las unidades consumidas no son válidas.', { available });
    }
    const remaining = roundMoney(available - units);
    await voucher.update({ available_units: remaining, status: remaining <= 0 ? 'consumed' : 'active' }, { transaction });
    const movement = await PatientVoucherMovement.create({
      voucher_id: voucher.id,
      movement_type: 'consumption',
      units: -units,
      appointment_id: appointmentId,
      notes: cleanString(payload.notes, 2000) || null,
      occurred_at: dateOrNull(payload.occurred_at) || new Date(),
      created_by: actorId,
      created_at: new Date(),
    }, { transaction });
    return { voucher: serializeVoucher(voucher, []), movement: movement.toJSON() };
  });
}

async function consumeVoucherForCompletedAppointment({ appointmentId, actorId }) {
  const normalizedAppointmentId = optionalPositiveInteger(appointmentId);
  if (!normalizedAppointmentId) {
    return { consumed: false, reason: 'appointment_id_invalid' };
  }

  return sequelize.transaction(async (transaction) => {
    const appointment = await CitaPaciente.findByPk(normalizedAppointmentId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!appointment) return { consumed: false, reason: 'appointment_not_found' };
    if (!require('../lib/appointment-care').hasCompletedAppointmentCare(appointment)) {
      return { consumed: false, reason: 'appointment_not_completed' };
    }

    const voucherId = optionalPositiveInteger(appointment.voucher_id);
    if (!voucherId) return { consumed: false, reason: 'appointment_without_voucher' };

    const voucher = await PatientVoucher.findOne({
      where: {
        id: voucherId,
        clinic_id: appointment.clinica_id,
        patient_id: appointment.paciente_id,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!voucher) return { consumed: false, reason: 'voucher_not_found' };
    if (voucher.source_system === 'treatment_program') return require('./patientProgramBooking.service').consumeProgramSession({ db: require('../../models'), appointment, voucher, transaction, actorId });

    const existingMovement = await PatientVoucherMovement.findOne({
      where: {
        voucher_id: voucher.id,
        movement_type: 'consumption',
        appointment_id: appointment.id_cita,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (existingMovement) {
      return {
        consumed: false,
        already_consumed: true,
        reason: 'already_consumed_for_appointment',
        voucher_id: voucher.public_id,
        movement_id: String(existingMovement.id),
        available_units: numberValue(voucher.available_units),
      };
    }

    if (voucher.status !== 'active') {
      return {
        consumed: false,
        reason: 'voucher_not_active',
        voucher_id: voucher.public_id,
        available_units: numberValue(voucher.available_units),
      };
    }

    const available = numberValue(voucher.available_units);
    if (available <= 0) {
      return {
        consumed: false,
        reason: 'voucher_without_available_units',
        voucher_id: voucher.public_id,
        available_units: available,
      };
    }

    const remaining = roundMoney(available - 1);
    await voucher.update({
      available_units: Math.max(0, remaining),
      status: remaining <= 0 ? 'consumed' : 'active',
    }, { transaction });
    const movement = await PatientVoucherMovement.create({
      voucher_id: voucher.id,
      movement_type: 'consumption',
      units: -1,
      appointment_id: appointment.id_cita,
      notes: `Consumo automático al confirmar asistencia de la cita ${appointment.id_cita}.`,
      occurred_at: new Date(),
      created_by: actorId,
      created_at: new Date(),
    }, { transaction });

    return {
      consumed: true,
      reason: 'consumed_on_attendance',
      voucher_id: voucher.public_id,
      movement_id: String(movement.id),
      consumed_units: 1,
      available_units: Math.max(0, remaining),
    };
  });
}

async function createVoucher({ patientIdentifier, clinicId, actorId, payload }) {
  const context = await loadContext(patientIdentifier, clinicId);
  const { patient } = context;
  const treatmentId = optionalPositiveInteger(payload.treatment_id);
  const totalUnits = roundMoney(payload.total_units);
  const availableUnits = payload.available_units == null
    ? totalUnits
    : roundMoney(payload.available_units);
  if (totalUnits <= 0 || availableUnits < 0 || availableUnits > totalUnits) {
    throw domainError(400, 'voucher_units_invalid', 'Las unidades del bono no son válidas.');
  }
  const name = cleanString(payload.name, 180);
  if (!name) throw domainError(400, 'voucher_name_required', 'El bono necesita un nombre.');
  let status = cleanString(payload.status, 20) || 'active';
  if (!['pending', 'active', 'consumed', 'expired', 'cancelled'].includes(status)) {
    throw domainError(400, 'voucher_status_invalid', 'El estado del bono no es válido.');
  }
  if (status === 'active' && availableUnits === 0) status = 'consumed';
  if (status === 'consumed' && availableUnits > 0) {
    throw domainError(400, 'voucher_status_units_mismatch', 'Un bono consumido no puede conservar unidades disponibles.');
  }
  const sourceSystem = cleanString(payload.source_system, 40) || 'clinicaclick';
  if (sourceSystem === 'treatment_program') throw domainError(400, 'program_enrollment_endpoint_required', 'Asigna los programas desde su catálogo; un bono manual no acredita su composición.');
  const sourceReference = cleanString(payload.source_reference, 120) || null;
  return sequelize.transaction(async (transaction) => {
    await Paciente.findByPk(patient.id_paciente, {
      attributes: ['id_paciente'],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (sourceReference) {
      const existing = await PatientVoucher.findOne({
        where: {
          clinic_id: clinicId,
          source_system: sourceSystem,
          source_reference: sourceReference,
        },
        transaction,
      });
      if (existing) {
        if (Number(existing.patient_id) !== Number(patient.id_paciente)) throw domainError(409, 'voucher_source_conflict', 'La referencia de este bono ya pertenece a otro paciente.');
        const movements = await PatientVoucherMovement.findAll({
          where: { voucher_id: existing.id },
          order: [['occurred_at', 'ASC']],
          transaction,
        });
        return serializeVoucher(existing, movements);
      }
    }
    await resolveCatalogItemForClinic(treatmentId, context);
    const voucher = await PatientVoucher.create({
      public_id: crypto.randomUUID(),
      clinic_id: clinicId,
      patient_id: patient.id_paciente,
      budget_id: null,
      budget_line_key: null,
      treatment_id: treatmentId,
      name,
      unit_label: cleanString(payload.unit_label, 40) || 'sesiones',
      total_units: totalUnits,
      available_units: availableUnits,
      sold_amount: roundMoney(payload.sold_amount || 0),
      activation_rule: 'manual',
      status,
      expires_at: dateOrNull(payload.expires_at),
      source_system: sourceSystem,
      source_reference: sourceReference,
      created_by: actorId,
    }, { transaction });
    if (status === 'active') {
      await PatientVoucherMovement.create({
        voucher_id: voucher.id,
        movement_type: 'activation',
        units: availableUnits,
        notes: cleanString(payload.notes, 2000) || 'Bono incorporado manualmente.',
        occurred_at: dateOrNull(payload.occurred_at) || new Date(),
        created_by: actorId,
        created_at: new Date(),
      }, { transaction });
    }
    return serializeVoucher(voucher, []);
  });
}

async function sellVoucher({ patientIdentifier, clinicId, actorId, payload }) {
  const context = await loadContext(patientIdentifier, clinicId);
  const treatmentId = optionalPositiveInteger(payload.treatment_id);
  const saleToken = cleanString(payload.sale_reference, 80) || crypto.randomUUID();
  const sourceReference = `voucher-sale:${saleToken}`;
  const lineKey = `voucher-${saleToken}`.slice(0, 80);
  // An accepted receipt is not a new catalogue sale. Replays and collection
  // keep its purchased amounts/profile even if the current service is hidden,
  // inactive or has subsequently become an included-only component.
  const historical = await EconomicBudget.findOne({ where: { clinic_id: context.clinicId, source_system: 'clinicaclick', source_reference: sourceReference } });
  if (historical && Number(historical.patient_id) !== Number(context.patient.id_paciente)) throw domainError(409, 'budget_source_conflict', 'La referencia de esta venta ya pertenece a otro paciente.');
  const historicalVersion = historical && ['accepted', 'partially_accepted'].includes(historical.status)
    ? await EconomicBudgetVersion.findOne({ where: { budget_id: historical.id, version_number: historical.current_version } }) : null;
  const historicalLine = parseJson(historicalVersion?.lines, []).find(line => line.key === lineKey);
  if (historicalVersion && !historicalLine) throw domainError(409, 'voucher_request_conflict', 'No se puede identificar la línea de la venta guardada.');
  if (historicalLine && Number(historicalLine.treatment_id) !== Number(treatmentId)) throw domainError(409, 'voucher_request_conflict', 'Esta venta ya se guardó para otro servicio.');
  const catalogItem = historicalLine ? { name: historicalLine.name, code: historicalLine.code, description: historicalLine.description,
    default_units: historicalLine.quantity, unit_label: historicalLine.unit_label, base_price: historicalLine.total,
    product_type: historicalLine.product_type, area_code: historicalLine.area_code, specialty: historicalLine.specialty, category: historicalLine.category }
    : await resolveCatalogItemForClinic(treatmentId, context);
  const name = cleanString(payload.name || catalogItem?.name, 180);
  const totalUnits = roundMoney(payload.total_units ?? catalogItem?.default_units);
  const unitLabel = cleanString(payload.unit_label || catalogItem?.unit_label, 40) || 'sesiones';
  const rawTotal = payload.sold_amount ?? catalogItem?.base_price;
  if (!['number', 'string'].includes(typeof rawTotal) || (typeof rawTotal === 'string' && rawTotal.trim() === '')
    || !Number.isFinite(Number(rawTotal))) throw domainError(422, 'voucher_price_required', 'Indica un precio de venta; una tarifa sin definir no es gratuita.');
  const requestedTotal = roundMoney(rawTotal);
  if (!name) throw domainError(400, 'voucher_name_required', 'El bono necesita un nombre.');
  if (totalUnits <= 0 || requestedTotal < 0) {
    throw domainError(400, 'voucher_sale_invalid', 'Revisa las sesiones y el precio del bono.');
  }
  const productType = ['voucher', 'pack'].includes(catalogItem?.product_type)
    ? catalogItem.product_type
    : 'voucher';
  let budget = historicalLine ? serializeBudget(historical, historicalVersion, [], []) : await createBudget({
    patientIdentifier,
    clinicId,
    actorId,
    payload: {
      status: 'presented',
      source_system: 'clinicaclick',
      source_reference: sourceReference,
      valid_until: payload.valid_until,
      lines: [{
        key: lineKey,
        treatment_id: treatmentId,
        code: catalogItem?.code || `BONO-${saleToken.slice(0, 8)}`,
        name,
        description: cleanString(payload.description || catalogItem?.description, 500),
        product_type: productType,
        area_code: catalogItem?.area_code || 'general',
        specialty: catalogItem?.specialty || null,
        category: catalogItem?.category || 'Bonos',
        quantity: totalUnits,
        unit_label: unitLabel,
        unit_price: totalUnits ? roundMoney(requestedTotal / totalUnits) : 0,
        discount_percent: 0,
        activation_rule: 'on_acceptance',
        notes: cleanString(payload.notes, 500) || null,
      }],
      global_discount_percent: 0,
      payment_proposal: {
        mode: 'single',
        included_modes: ['single'],
        single_payment: { amount: requestedTotal, savings: 0 },
        schedule: [],
        financing_options: [],
      },
      notes: cleanString(payload.patient_notes, 10000) || null,
      internal_notes: cleanString(payload.notes, 10000) || null,
    },
  });
  if (budget.status === 'draft') {
    budget = await transitionBudget({
      publicId: budget.id,
      actorId,
      action: 'present',
    });
  }
  if (budget.status === 'presented') {
    budget = await transitionBudget({
      publicId: budget.id,
      actorId,
      action: 'accept',
    });
  }
  if (!['accepted', 'partially_accepted'].includes(budget.status)) {
    throw domainError(409, 'voucher_sale_budget_invalid', 'La venta no ha podido quedar aceptada.');
  }

  const storedBudget = await EconomicBudget.findOne({
    where: { public_id: budget.id, clinic_id: context.clinicId },
  });
  const voucher = await PatientVoucher.findOne({
    where: {
      budget_id: storedBudget.id,
      budget_line_key: lineKey,
    },
  });
  if (!voucher) throw domainError(500, 'voucher_sale_not_created', 'No se pudo activar el bono vendido.');
  if (payload.expires_at) {
    await voucher.update({ expires_at: dateOrNull(payload.expires_at) });
  }

  let payment = null;
  if (payload.collect_now && numberValue(budget.accepted_amount) > 0) {
    const paymentReference = `voucher-payment:${saleToken}`;
    const existingPayment = await EconomicPayment.findOne({
      where: {
        budget_id: storedBudget.id,
        reference: paymentReference,
        status: 'confirmed',
      },
    });
    if (existingPayment) {
      payment = serializePayment(existingPayment, budget.id);
    } else {
      const pending = numberValue(budget.accepted_amount);
      const requestedPayment = payload.payment_amount == null
        ? pending
        : roundMoney(payload.payment_amount);
      if (requestedPayment <= 0 || requestedPayment > pending + 0.01) {
        throw domainError(
          400,
          'voucher_payment_amount_invalid',
          'El cobro debe ser mayor que cero y no superar el precio del bono.',
          { pending },
        );
      }
      payment = await createPayment({
        publicId: budget.id,
        actorId,
        payload: {
          amount: requestedPayment,
          method: payload.payment_method,
          reference: paymentReference,
          notes: cleanString(payload.payment_notes, 2000) || `Venta de ${name}`,
          paid_at: payload.paid_at,
          allocations: [{
            target_type: 'budget',
            amount: requestedPayment,
            label: name,
          }],
        },
      });
    }
  }
  voucher.setDataValue('budget_public_id', budget.id);
  const movements = await PatientVoucherMovement.findAll({
    where: { voucher_id: voucher.id },
    order: [['occurred_at', 'ASC']],
  });
  return {
    budget,
    voucher: serializeVoucher(voucher, movements),
    payment,
  };
}

function normalizeFiscalParty(raw, fallback = {}) {
  const party = { ...fallback, ...(raw && typeof raw === 'object' ? raw : {}) };
  return {
    name: cleanString(party.name || party.legal_name, 180),
    legal_name: cleanString(party.legal_name || party.name, 180),
    tax_id: cleanString(party.tax_id, 40),
    address: cleanString(party.address, 255),
    postal_code: cleanString(party.postal_code, 20),
    city: cleanString(party.city, 100),
    province: cleanString(party.province, 100),
    country: cleanString(party.country, 80) || 'España',
    email: cleanString(party.email, 180) || null,
    phone: cleanString(party.phone, 50) || null,
  };
}

function normalizeFiscalLines(rawLines, budgetVersion) {
  const source = Array.isArray(rawLines) && rawLines.length ? rawLines : parseJson(budgetVersion?.lines, []);
  if (!source.length) throw domainError(400, 'fiscal_lines_required', 'El documento necesita al menos un concepto.');
  if (source.length > 500) throw domainError(400, 'fiscal_lines_limit', 'El documento admite un máximo de 500 conceptos.');
  return source.map((line, index) => {
    const quantity = Number(line.quantity ?? line.cantidad ?? 1);
    const unitPrice = Number(line.unit_price ?? line.precio_unitario ?? line.unitPrice ?? line.total);
    const discountPercent = Number(line.discount_percent ?? line.discount ?? 0);
    const taxPercent = Number(line.tax_percent ?? line.vat_percent ?? 0);
    if (![quantity, unitPrice, discountPercent, taxPercent].every(Number.isFinite) || quantity <= 0 || unitPrice < 0) {
      throw domainError(400, 'fiscal_line_invalid', `La línea fiscal ${index + 1} no es válida.`);
    }
    if (discountPercent < 0 || discountPercent > 100) {
      throw domainError(400, 'fiscal_line_discount_invalid', `El descuento de la línea fiscal ${index + 1} no es válido.`);
    }
    if (taxPercent < 0 || taxPercent > 100) {
      throw domainError(400, 'fiscal_line_tax_invalid', `El impuesto de la línea fiscal ${index + 1} no es válido.`);
    }
    const description = cleanString(line.description || line.name || line.nombre, 500);
    if (!description) {
      throw domainError(400, 'fiscal_line_description_required', `La línea fiscal ${index + 1} necesita un concepto.`);
    }
    const baseBeforeDiscount = roundMoney(quantity * unitPrice);
    const taxableBase = roundMoney(baseBeforeDiscount * (1 - discountPercent / 100));
    const taxAmount = roundMoney(taxableBase * taxPercent / 100);
    return {
      key: cleanString(line.key, 80) || `fiscal-line-${index + 1}`,
      description,
      quantity: roundMoney(quantity),
      unit_price: roundMoney(unitPrice),
      discount_percent: roundMoney(discountPercent),
      tax_percent: roundMoney(taxPercent),
      exemption_reason: cleanString(line.exemption_reason, 500) || null,
      taxable_base: taxableBase,
      tax_amount: taxAmount,
      total: roundMoney(taxableBase + taxAmount),
    };
  });
}

// For configured prices the budget version/acceptance is authoritative, never
// payload.lines or today's catalog. Old drafts retain their original semantics.
async function fiscalPriceProjection({ budget, version, payment, payload, document = null, transaction, lockSource = true }) {
  const savedData = parseJson(document?.payment_data, {});
  let source = savedData.fiscal_price_source || null;
  if (document && !source) return null;
  if (!source && !parseJson(version?.lines, []).some(line => line.price_snapshot)) return null;
  if (!budget || !version) throw domainError(422, 'fiscal_source_snapshot_invalid', 'No se puede verificar el presupuesto de origen.');
  // Serialize the read/check/write with other fiscal creations for this budget.
  if (lockSource) {
    await EconomicBudget.findByPk(budget.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (payment) {
      const currentPayment = await EconomicPayment.findByPk(payment.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (currentPayment?.status !== 'confirmed') throw domainError(409, 'payment_not_confirmed', 'El cobro de origen ya no está confirmado.');
    }
  }
  if (!source) {
    const acceptance = await EconomicBudgetEvent.findOne({ where: {
      budget_id: budget.id, version_number: version.version_number,
      event_type: { [Op.in]: ['accepted', 'partially_accepted'] },
      to_status: { [Op.in]: ['accepted', 'partially_accepted'] },
    }, order: [['id', 'DESC']], transaction });
    source = fiscalPrices.buildSource({ version, acceptance, payment });
  }
  const previous = await PatientFiscalDocument.findAll({ where: {
    clinic_id: budget.clinic_id, patient_id: budget.patient_id, budget_id: budget.id,
    status: { [Op.ne]: 'voided' }, document_type: { [Op.in]: ['invoice', 'receipt'] },
    ...(document ? { id: { [Op.ne]: document.id } } : {}),
  }, attributes: ['id', 'payment_id', 'lines', 'totals', 'payment_data'], transaction,
  ...(lockSource ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (payment && previous.some(row => !row.payment_id)) {
    throw domainError(409, 'fiscal_payment_already_documented_by_budget', 'Este presupuesto ya tiene un documento global. Revísalo antes de documentar el cobro por separado.');
  }
  const relevant = payment ? previous.filter(row => Number(row.payment_id) === Number(payment.id)) : previous;
  const projection = fiscalPrices.project(source, payload.source_amount ?? parseJson(document?.totals, {}).total,
    relevant.flatMap(row => parseJson(row.lines, [])));
  if (payment) {
    // Payments have their own limit as well as the budget's aggregate limit.
    const acceptance = await EconomicBudgetEvent.findOne({ where: {
      budget_id: budget.id, version_number: version.version_number,
      event_type: { [Op.in]: ['accepted', 'partially_accepted'] },
      to_status: { [Op.in]: ['accepted', 'partially_accepted'] },
    }, order: [['id', 'DESC']], transaction });
    const accepted = numberValue(parseJson(acceptance?.metadata, {}).accepted_amount);
    const already = previous.reduce((total, row) => total + numberValue(parseJson(row.totals, {}).total), 0);
    if (roundMoney(already + projection.totals.total) > accepted) throw domainError(409,
      'fiscal_source_amount_exceeded', 'El importe supera la parte del presupuesto pendiente de documentar.');
  }
  if ((document?.document_type || payload.document_type) === 'credit_note') {
    throw domainError(422, 'fiscal_gross_credit_note_review_required', 'La rectificación de este precio final requiere revisar el documento original. No se genera una rectificativa automática.');
  }
  return { ...projection, snapshot: source };
}

async function nextFiscalNumber({ clinicId, documentType, series, transaction }) {
  const year = new Date().getFullYear();
  const numberPrefix = `${series}-${year}-`;
  let counter = null;
  if (db.EconomicFiscalCounter) {
    // A dedicated row avoids upgrading the clinic FK shared lock held by
    // funding/document inserts from concurrent patients. This counter and the
    // document commit or roll back together; existing numbers seed it safely.
    await sequelize.query('INSERT INTO EconomicFiscalCounters (clinic_id, document_type, series, fiscal_year, sequence_number) VALUES (:clinicId, :documentType, :series, :year, 0) ON DUPLICATE KEY UPDATE sequence_number = sequence_number', {
      replacements: { clinicId, documentType, series, year }, transaction,
    });
    counter = await db.EconomicFiscalCounter.findOne({ where: { clinic_id: clinicId, document_type: documentType, series, fiscal_year: year }, transaction, lock: transaction.LOCK.UPDATE });
  } else await Clinica.findByPk(clinicId, { attributes: ['id_clinica'], transaction, lock: transaction.LOCK.UPDATE });
  const existingDocuments = await PatientFiscalDocument.findAll({
    where: {
      clinic_id: clinicId,
      document_type: documentType,
      series,
      number: { [Op.like]: `${numberPrefix}%` },
    },
    attributes: ['number'],
    transaction,
    ...(counter ? {} : { lock: transaction.LOCK.SHARE }),
  });
  const lastSequence = existingDocuments.reduce((max, existingDocument) => {
    const sequence = Number.parseInt(String(existingDocument.number).slice(numberPrefix.length), 10);
    return Number.isInteger(sequence) ? Math.max(max, sequence) : max;
  }, 0);
  const sequence = Math.max(lastSequence, Number(counter?.sequence_number || 0)) + 1;
  if (counter) await counter.update({ sequence_number: sequence }, { transaction });
  return `${numberPrefix}${String(sequence).padStart(4, '0')}`;
}

function assertFiscalParties({ documentType, status, issuer, recipient }) {
  if (documentType === 'receipt' || status !== 'issued') return;
  const required = ['legal_name', 'tax_id', 'address', 'postal_code', 'city', 'country'];
  const recipientMissing = required.filter((field) => !recipient[field]);
  const issuerMissing = required.filter((field) => !issuer[field]);
  if (recipientMissing.length) {
    throw domainError(400, 'invoice_recipient_incomplete', 'Completa los datos fiscales del destinatario.', {
      missing: recipientMissing,
    });
  }
  if (issuerMissing.length) {
    throw domainError(400, 'invoice_issuer_incomplete', 'Completa los datos fiscales de la clínica.', {
      missing: issuerMissing,
    });
  }
}

async function loadFiscalSource({ patient, clinicId, payload, transaction }) {
  const sourceType = cleanString(payload.source_type || payload.source?.type || 'manual', 20).toLowerCase();
  if (!['manual', 'budget', 'payment'].includes(sourceType)) {
    throw domainError(400, 'fiscal_source_invalid', 'El origen del documento no es válido.');
  }
  let budget = null;
  let payment = null;
  let version = null;
  if (sourceType === 'budget') {
    const budgetId = cleanString(payload.source_id || payload.source?.id, 36);
    budget = await EconomicBudget.findOne({
      where: {
        public_id: budgetId,
        clinic_id: clinicId,
        patient_id: patient.id_paciente,
      },
      transaction,
    });
    if (!budget) throw domainError(404, 'budget_not_found', 'Presupuesto no encontrado.');
    version = await EconomicBudgetVersion.findOne({
      where: { budget_id: budget.id, version_number: budget.current_version },
      transaction,
    });
  } else if (sourceType === 'payment') {
    const paymentId = cleanString(payload.source_id || payload.source?.id, 36);
    payment = await EconomicPayment.findOne({
      where: {
        public_id: paymentId,
        clinic_id: clinicId,
        patient_id: patient.id_paciente,
        status: 'confirmed',
      },
      transaction,
    });
    if (!payment) throw domainError(404, 'payment_not_found', 'Cobro no encontrado.');
    if (payment.budget_id) {
      budget = await EconomicBudget.findByPk(payment.budget_id, { transaction });
      version = budget
        ? await EconomicBudgetVersion.findOne({
          where: { budget_id: budget.id, version_number: payment.budget_version || budget.current_version },
          transaction,
        })
        : null;
    }
  }
  return { sourceType, budget, payment, version };
}

async function legacyPreviewPatientFiscalDocument({ patientIdentifier, clinicId, payload }) {
  return sequelize.transaction(async transaction => {
    const { patient } = await loadContext(patientIdentifier, clinicId);
    let document = null, budget, payment, version;
    if (payload.document_id) {
      document = await PatientFiscalDocument.findOne({ where: {
        public_id: cleanString(payload.document_id, 36), clinic_id: clinicId, patient_id: patient.id_paciente,
      }, transaction });
      if (!document) throw domainError(404, 'fiscal_document_not_found', 'Documento fiscal no encontrado.');
      if (document.status !== 'draft') throw domainError(409, 'fiscal_document_not_editable', 'Solo se pueden editar documentos en borrador.');
      budget = document.budget_id ? await EconomicBudget.findByPk(document.budget_id, { transaction }) : null;
      payment = document.payment_id ? await EconomicPayment.findByPk(document.payment_id, { transaction }) : null;
      const saved = parseJson(document.payment_data, {}).fiscal_price_source;
      version = budget ? await EconomicBudgetVersion.findOne({ where: {
        budget_id: budget.id, version_number: saved?.budget_version || budget.current_version,
      }, transaction }) : null;
      if (saved && payment && payment.status !== 'confirmed') throw domainError(409, 'payment_not_confirmed', 'El cobro de origen ya no está confirmado.');
    } else ({ budget, payment, version } = await loadFiscalSource({ patient, clinicId, payload, transaction }));
    const projection = await fiscalPriceProjection({ budget, version, payment, payload, document, transaction, lockSource: false });
    if (projection) {
      const { snapshot, ...result } = projection;
      return { ...result, lines_locked: true };
    }
    economicPrograms.assertFiscalReady({ lines: parseJson(version?.lines, []), status: 'draft', fiscalLines: payload.lines || [] });
    const lines = normalizeFiscalLines(payload.lines || parseJson(document?.lines, []), version);
    return { lines, totals: { currency: 'EUR',
      taxable_base: roundMoney(lines.reduce((sum, line) => sum + line.taxable_base, 0)),
      taxes: roundMoney(lines.reduce((sum, line) => sum + line.tax_amount, 0)),
      total: roundMoney(lines.reduce((sum, line) => sum + line.total, 0)),
    }, lines_locked: false, price_semantics: 'legacy_net',
    issuance_blocked: parseJson(version?.lines, []).some(line => line.program_snapshot)
      ? 'Falta confirmar el desglose fiscal del programa.' : null };
  });
}

async function legacyCreatePatientFiscalDocument({
  patientIdentifier,
  clinicId,
  actorId,
  payload,
  transaction: parentTransaction = null,
}) {
  return sequelize.transaction(parentTransaction ? { transaction: parentTransaction } : {}, async (transaction) => {
    const { patient, clinic } = await loadContext(patientIdentifier, clinicId);
    const { sourceType, budget, payment, version } = await loadFiscalSource({ patient, clinicId, payload, transaction });
    const documentType = cleanString(payload.document_type, 20).toLowerCase();
    if (!FISCAL_DOCUMENT_TYPES.has(documentType)) {
      throw domainError(400, 'fiscal_document_type_invalid', 'El tipo de documento no es válido.');
    }
    const status = cleanString(payload.status || 'draft', 20);
    if (!['draft', 'issued'].includes(status)) {
      throw domainError(400, 'fiscal_document_status_invalid', 'Estado fiscal no válido.');
    }
    const issuer = normalizeFiscalParty(payload.issuer, await mapClinicSnapshot(clinic));
    const recipient = normalizeFiscalParty(payload.recipient, mapPatientSnapshot(patient));
    const fiscalProjection = await fiscalPriceProjection({ budget, version, payment, payload, transaction });
    if (!fiscalProjection) economicPrograms.assertFiscalReady({ lines: parseJson(version?.lines, []), status, fiscalLines: payload.lines || [] });
    assertFiscalParties({ documentType, status, issuer, recipient });
    const lines = fiscalProjection?.lines || normalizeFiscalLines(payload.lines, version);
    const totals = fiscalProjection?.totals || {
      currency: 'EUR',
      taxable_base: roundMoney(lines.reduce((sum, line) => sum + line.taxable_base, 0)),
      taxes: roundMoney(lines.reduce((sum, line) => sum + line.tax_amount, 0)),
      total: roundMoney(lines.reduce((sum, line) => sum + line.total, 0)),
    };
    if (documentType !== 'credit_note' && sourceType !== 'manual') {
      const sourceWhere = sourceType === 'budget'
        ? { budget_id: budget.id }
        : { payment_id: payment.id };
      const previousDocuments = await PatientFiscalDocument.findAll({
        where: {
          clinic_id: clinicId,
          patient_id: patient.id_paciente,
          status: { [Op.ne]: 'voided' },
          document_type: { [Op.in]: ['invoice', 'receipt'] },
          ...sourceWhere,
        },
        attributes: ['totals'],
        transaction,
      });
      const alreadyDocumented = roundMoney(previousDocuments.reduce(
        (sum, document) => sum + numberValue(parseJson(document.totals, {}).total),
        0,
      ));
      const sourceAmount = sourceType === 'payment'
        ? roundMoney(payment.amount)
        : numberValue(parseJson(version?.totals, {}).total);
      if (totals.total - roundMoney(sourceAmount - alreadyDocumented) > 0.01) {
        throw domainError(
          409,
          'fiscal_source_amount_exceeded',
          'El importe supera la parte pendiente de documentar.',
          {
            source_amount: sourceAmount,
            already_documented: alreadyDocumented,
            available: roundMoney(Math.max(0, sourceAmount - alreadyDocumented)),
          },
        );
      }
    }
    const template = await resolveTemplate({
      clinicId,
      templateId: payload.template_id,
      templateType: 'invoice',
    });
    const series = cleanString(payload.series, 30) || (documentType === 'receipt' ? 'REC' : 'FAC');
    const number = cleanString(payload.number, 60)
      || await nextFiscalNumber({ clinicId, documentType, series, transaction });
    const sourceData = {
      ...(payload.payment_data && typeof payload.payment_data === 'object' ? payload.payment_data : {}),
      // Reserved server-owned field: never accept a client fiscal snapshot.
      fiscal_price_source: fiscalProjection?.snapshot || null,
      source: {
        type: sourceType,
        id: sourceType === 'budget'
          ? budget?.public_id
          : sourceType === 'payment'
            ? payment?.public_id
            : null,
        applied_amount: totals.total,
      },
    };
    const document = await PatientFiscalDocument.create({
      public_id: crypto.randomUUID(),
      clinic_id: clinicId,
      patient_id: patient.id_paciente,
      budget_id: budget?.id || null,
      payment_id: payment?.id || null,
      document_type: documentType,
      series,
      number,
      status,
      issue_date: dateOrNull(payload.issue_date) || new Date(),
      due_date: dateOrNull(payload.due_date),
      issuer_snapshot: issuer,
      recipient_snapshot: recipient,
      lines,
      totals,
      payment_data: sourceData,
      template_snapshot: {
        id: template.public_id,
        name: template.name,
        config: {
          ...cloneJson(template.config),
          logo_mode: payload.logo_mode || template.config?.logo_mode || 'clinic',
          logo_url: cleanString(payload.logo_url, 1000) || template.config?.logo_url || null,
        },
      },
      verifactu_status: documentType === 'receipt'
        ? 'not_applicable'
        : (status === 'issued' ? 'ready' : 'mock_pending'),
      notes: cleanString(payload.notes, 5000) || null,
      created_by: actorId,
      updated_by: actorId,
    }, { transaction });
    return serializeFiscalDocument(document, budget?.public_id || null);
  });
}

async function legacyCreateFiscalDocument({ publicId, actorId, payload }) {
  return sequelize.transaction(async transaction => {
    const budget = await loadBudgetByPublicId(publicId, transaction);
    return createPatientFiscalDocument({
      patientIdentifier: budget.patient_id, clinicId: budget.clinic_id, actorId, transaction,
      payload: { ...payload, source_type: 'budget', source_id: budget.public_id },
    });
  });
}

async function legacyUpdateFiscalDocument({ publicId, actorId, payload }) {
  return sequelize.transaction(async (transaction) => {
    const located = await PatientFiscalDocument.findOne({
      where: { public_id: cleanString(publicId, 36) }, attributes: ['id', 'budget_id'], transaction,
    });
    if (!located) throw domainError(404, 'fiscal_document_not_found', 'Documento fiscal no encontrado.');
    // Same lock order as creation: parent budget before fiscal documents.
    // Re-read the document after waiting, so another issuance cannot be edited.
    if (located.budget_id) await EconomicBudget.findByPk(located.budget_id, { transaction, lock: transaction.LOCK.UPDATE });
    const document = await PatientFiscalDocument.findOne({
      where: { id: located.id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!document) throw domainError(404, 'fiscal_document_not_found', 'Documento fiscal no encontrado.');
    if (document.status !== 'draft') {
      throw domainError(409, 'fiscal_document_not_editable', 'Solo se pueden editar documentos en borrador.');
    }
    const [budget, clinic, patient] = await Promise.all([
      document.budget_id ? EconomicBudget.findByPk(document.budget_id, { transaction }) : null,
      Clinica.findByPk(document.clinic_id, { transaction }),
      Paciente.findByPk(document.patient_id, { transaction }),
    ]);
    const savedSource = parseJson(document.payment_data, {}).fiscal_price_source;
    const version = budget
      ? await EconomicBudgetVersion.findOne({
        where: { budget_id: budget.id, version_number: savedSource?.budget_version || budget.current_version },
        transaction,
      })
      : null;
    const issuer = normalizeFiscalParty(
      payload.issuer,
      parseJson(document.issuer_snapshot, await mapClinicSnapshot(clinic))
    );
    const recipient = normalizeFiscalParty(
      payload.recipient,
      parseJson(document.recipient_snapshot, mapPatientSnapshot(patient))
    );
    const payment = document.payment_id ? await EconomicPayment.findByPk(document.payment_id, { transaction }) : null;
    if (savedSource && payment && payment.status !== 'confirmed') throw domainError(409, 'payment_not_confirmed', 'El cobro de origen ya no está confirmado.');
    const fiscalProjection = await fiscalPriceProjection({ budget, version, payment, payload, document, transaction });
    if (!fiscalProjection) economicPrograms.assertFiscalReady({ lines: parseJson(version?.lines, []), status: payload.status || 'draft', fiscalLines: payload.lines || parseJson(document.lines, []) });
    const lines = fiscalProjection?.lines || normalizeFiscalLines(payload.lines || parseJson(document.lines, []), version);
    const requestedStatus = cleanString(payload.status || 'draft', 20);
    if (!['draft', 'issued'].includes(requestedStatus)) {
      throw domainError(400, 'fiscal_document_status_invalid', 'Estado fiscal no válido.');
    }
    if (document.document_type !== 'receipt' && requestedStatus === 'issued') {
      const required = ['legal_name', 'tax_id', 'address', 'postal_code', 'city', 'country'];
      const recipientMissing = required.filter((field) => !recipient[field]);
      const issuerMissing = required.filter((field) => !issuer[field]);
      if (recipientMissing.length) {
        throw domainError(400, 'invoice_recipient_incomplete', 'Completa los datos fiscales del destinatario.', {
          missing: recipientMissing,
        });
      }
      if (issuerMissing.length) {
        throw domainError(400, 'invoice_issuer_incomplete', 'Completa los datos fiscales de la clínica.', {
          missing: issuerMissing,
        });
      }
    }
    const totals = fiscalProjection?.totals || {
      currency: 'EUR',
      taxable_base: roundMoney(lines.reduce((sum, line) => sum + line.taxable_base, 0)),
      taxes: roundMoney(lines.reduce((sum, line) => sum + line.tax_amount, 0)),
      total: roundMoney(lines.reduce((sum, line) => sum + line.total, 0)),
    };
    const template = await resolveTemplate({
      clinicId: document.clinic_id,
      templateId: payload.template_id || parseJson(document.template_snapshot, {}).id,
      templateType: 'invoice',
    });
    await document.update({
      status: requestedStatus,
      issue_date: dateOrNull(payload.issue_date) || document.issue_date,
      due_date: payload.due_date === null ? null : (dateOrNull(payload.due_date) || document.due_date),
      issuer_snapshot: issuer,
      recipient_snapshot: recipient,
      lines,
      totals,
      payment_data: {
        ...parseJson(document.payment_data, {}),
        ...(payload.payment_data && typeof payload.payment_data === 'object' ? payload.payment_data : {}),
        source: parseJson(document.payment_data, {}).source
          ? { ...parseJson(document.payment_data, {}).source, applied_amount: totals.total } : null,
        fiscal_price_source: fiscalProjection?.snapshot || null,
      },
      template_snapshot: { id: template.public_id, name: template.name, config: cloneJson(template.config) },
      verifactu_status: document.document_type === 'receipt'
        ? 'not_applicable'
        : (requestedStatus === 'issued' ? 'ready' : 'mock_pending'),
      notes: payload.notes === undefined ? document.notes : (cleanString(payload.notes, 5000) || null),
      updated_by: actorId,
    }, { transaction });
    return serializeFiscalDocument(document, budget?.public_id || null);
  });
}

async function saveTemplate({ clinicId, actorId, payload, publicId = null }) {
  const templateType = cleanString(payload.template_type, 20);
  if (!TEMPLATE_TYPES.has(templateType)) throw domainError(400, 'template_type_invalid', 'Tipo de plantilla no válido.');
  const name = cleanString(payload.name, 120);
  if (!name) throw domainError(400, 'template_name_required', 'La plantilla necesita un nombre.');
  const config = payload.config && typeof payload.config === 'object' ? cloneJson(payload.config) : null;
  if (!config) throw domainError(400, 'template_config_required', 'La plantilla necesita configuración.');
  return sequelize.transaction(async (transaction) => {
    let template = null;
    if (publicId) {
      template = await ClinicEconomicTemplate.findOne({
        where: { public_id: cleanString(publicId, 36), clinic_id: clinicId },
        transaction,
      });
      if (!template) throw domainError(404, 'template_not_found', 'Plantilla no encontrada.');
    }
    if (payload.is_default) {
      await ClinicEconomicTemplate.update(
        { is_default: false, updated_by: actorId },
        { where: { clinic_id: clinicId, template_type: templateType }, transaction }
      );
    }
    const values = {
      clinic_id: clinicId,
      template_type: templateType,
      name,
      area_code: cleanString(payload.area_code, 50) || null,
      config,
      is_default: !!payload.is_default,
      active: payload.active !== false,
      updated_by: actorId,
    };
    if (template) {
      await template.update(values, { transaction });
    } else {
      template = await ClinicEconomicTemplate.create({
        public_id: crypto.randomUUID(),
        ...values,
        created_by: actorId,
      }, { transaction });
    }
    return { ...template.toJSON(), source: 'clinic' };
  });
}

function serializeVersion(version) {
  return {
    version: Number(version.version_number),
    lines: parseJson(version.lines, []),
    totals: parseJson(version.totals, {}),
    payment_proposal: serializePaymentProposal(version.payment_proposal),
    design_config: parseJson(version.design_config, {}),
    clinic_snapshot: parseJson(version.clinic_snapshot, {}),
    patient_snapshot: parseJson(version.patient_snapshot, {}),
    notes: version.notes || null,
    internal_notes: version.internal_notes || null,
    change_summary: version.change_summary || null,
    created_by: version.created_by || null,
    created_at: version.created_at,
  };
}

function serializeEvent(event) {
  return {
    id: String(event.id),
    version: Number(event.version_number),
    event_type: event.event_type,
    from_status: event.from_status,
    to_status: event.to_status,
    metadata: parseJson(event.metadata, {}),
    actor_id: event.actor_id || null,
    created_at: event.created_at,
  };
}

function serializeBudget(budget, version, events, payments, walletApplied = 0, signatureRequests = [], programVouchers = [], programLedger = {}) {
  const paid = roundMoney(payments
    .filter((payment) => payment.status === 'confirmed')
    .reduce((sum, payment) => sum + paymentAppliedToBudget(payment), 0) + walletApplied);
  const serializedVersion = serializeVersion(version);
  // Canonical purchase relation belongs to the backend. History must not show
  // both the accepted program line and its issued entitlement as two services.
  serializedVersion.lines = serializedVersion.lines.map(line => ({ ...line,
    fulfillment_voucher_id: programVouchers.find(voucher => String(voucher.budget_line_key) === String(line.key))?.public_id || null,
  }));
  const payable = budgetAmounts.payableAmount(budget, version);
  return {
    id: budget.public_id,
    number: budget.number,
    clinic_id: Number(budget.clinic_id),
    patient_id: Number(budget.patient_id),
    status: budget.status,
    current_version: Number(budget.current_version),
    valid_until: budget.valid_until,
    presented_at: budget.presented_at,
    responded_at: budget.responded_at,
    accepted_amount: numberValue(budget.accepted_amount),
    source_system: budget.source_system,
    source_reference: budget.source_reference,
    created_at: budget.created_at,
    updated_at: budget.updated_at,
    current: serializedVersion,
    program_preparation_only: serializedVersion.lines.some((line) => !!line.program_snapshot) && !economicPrograms.integrationCapabilities().program_batch_booking,
    appointment_links: require('./budgetAppointmentLinks.service').linksFromEvents(events).map(link => ({ ...link,
      status: (programLedger.appointments || []).find(row => Number(row.id_cita) === link.appointment_id)?.estado || 'unknown' })),
    program_plans: economicPrograms.programPlans({ budget, lines: serializedVersion.lines, events, vouchers: programVouchers, ...programLedger }),
    events: events.map(serializeEvent),
    signature_requests: signatureRequests.map((request) => serializeBudgetSignatureRequest(request)),
    financial_summary: {
      payable: roundMoney(payable),
      paid,
      pending: roundMoney(Math.max(0, payable - paid)),
    },
    financing_summary: economicFinancing.summary(budget, version, events, payments),
  };
}

function serializePayment(payment, budgetPublicId = null) {
  return {
    id: payment.public_id,
    budget_id: budgetPublicId,
    amount: numberValue(payment.amount),
    method: payment.method,
    status: payment.status,
    reference: payment.reference,
    application: parseJson(payment.application, {}),
    notes: payment.notes,
    paid_at: payment.paid_at,
    created_by: payment.created_by,
    created_at: payment.created_at,
  };
}

function serializeWalletEntry(entry, budgetPublicId = null) {
  return {
    id: entry.public_id,
    budget_id: budgetPublicId,
    entry_type: entry.entry_type,
    amount: numberValue(entry.amount),
    status: entry.status,
    reference: entry.reference,
    notes: entry.notes,
    occurred_at: entry.occurred_at,
    created_by: entry.created_by,
  };
}

function serializeVoucher(voucher, movements, medicalAreas = []) {
  const enrollment = require('../lib/patient-program-enrollment').readProgramEnrollment(voucher);
  return {
    id: voucher.public_id,
    created_at: voucher.created_at || null,
    medical_areas: medicalAreas,
    budget_id: voucher.budget_public_id || null,
    budget_line_key: voucher.budget_line_key,
    treatment_id: voucher.treatment_id ? Number(voucher.treatment_id) : null,
    name: voucher.name,
    unit_label: voucher.unit_label,
    total_units: numberValue(voucher.total_units),
    available_units: numberValue(voucher.available_units),
    sold_amount: enrollment ? null : numberValue(voucher.sold_amount),
    ...(enrollment ? { commercial_status: 'not_contracted', origin: 'program_enrollment',
      catalog_reference_amount: enrollment.catalog_total_price, program_id: enrollment.program_id, program_version: enrollment.program_version } : {}),
    ...(enrollment?.enrollment?.start_from_position > 1 ? require('../lib/patient-program-enrollment').enrollmentProgress(voucher, enrollment) : {}),
    activation_rule: voucher.activation_rule,
    status: voucher.status,
    expires_at: voucher.expires_at,
    source_system: voucher.source_system,
    source_reference: voucher.source_reference,
    ...(voucher.source_system === 'treatment_program' ? { can_schedule: voucher.status === 'active' && economicPrograms.integrationCapabilities().program_batch_booking,
      capability_reason: economicPrograms.integrationCapabilities().program_batch_booking ? null : 'program_batch_booking_pending' } : {}),
    movements: movements.map((movement) => ({
      id: String(movement.id),
      movement_type: movement.movement_type,
      units: numberValue(movement.units),
      appointment_id: movement.appointment_id,
      notes: movement.notes,
      occurred_at: movement.occurred_at,
      created_by: movement.created_by,
    })),
  };
}

function serializeFiscalDocument(document, budgetPublicId = null) {
  return {
    id: document.public_id,
    budget_id: budgetPublicId,
    document_type: document.document_type,
    version: Number(document.version_number || 1),
    series: document.series,
    number: document.number,
    status: document.status,
    issue_date: document.issue_date,
    due_date: document.due_date,
    issuer: parseJson(document.issuer_snapshot, {}),
    recipient: parseJson(document.recipient_snapshot, {}),
    lines: parseJson(document.lines, []),
    totals: parseJson(document.totals, {}),
    payment_data: parseJson(document.payment_data, null),
    template: parseJson(document.template_snapshot, {}),
    verifactu_status: document.verifactu_status,
    notes: document.notes,
    created_at: document.created_at,
  };
}

async function getWorkspace({ patientIdentifier, clinicId }) {
  const { clinicId: resolvedClinicId, patient, clinic } = await loadContext(patientIdentifier, clinicId);
  const budgets = await EconomicBudget.findAll({
    where: { clinic_id: resolvedClinicId, patient_id: patient.id_paciente },
    order: [['created_at', 'DESC'], ['id', 'DESC']],
  });
  const budgetIds = budgets.map((budget) => budget.id);
  const [
    versions,
    events,
    signatureRequests,
    payments,
    walletEntries,
    vouchers,
    fiscalDocuments,
    templates,
  ] = await Promise.all([
    budgetIds.length
      ? EconomicBudgetVersion.findAll({ where: { budget_id: { [Op.in]: budgetIds } } })
      : [],
    budgetIds.length
      ? EconomicBudgetEvent.findAll({
        where: { budget_id: { [Op.in]: budgetIds } },
        order: [['created_at', 'ASC']],
      })
      : [],
    budgetIds.length
      ? EconomicBudgetSignatureRequest.findAll({
        where: { budget_id: { [Op.in]: budgetIds } },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
      })
      : [],
    EconomicPayment.findAll({
      where: { clinic_id: resolvedClinicId, patient_id: patient.id_paciente },
      order: [['paid_at', 'DESC']],
    }),
    PatientWalletEntry.findAll({
      where: { clinic_id: resolvedClinicId, patient_id: patient.id_paciente },
      order: [['occurred_at', 'DESC']],
    }),
    PatientVoucher.findAll({
      where: { clinic_id: resolvedClinicId, patient_id: patient.id_paciente },
      order: [['created_at', 'DESC'], ['id', 'DESC']],
    }),
    PatientFiscalDocument.findAll({
      where: { clinic_id: resolvedClinicId, patient_id: patient.id_paciente },
      order: [['issue_date', 'DESC'], ['id', 'DESC']],
    }),
    listTemplates({ clinicId: resolvedClinicId }),
  ]);
  const { voucherTreatmentIds, voucherMedicalAreas } = require('../lib/clinical-service-metadata');
  const storedVoucherLines = voucher => {
    const budget = budgets.find(row => String(row.id) === String(voucher.budget_id));
    const version = budget && versions.find(row => String(row.budget_id) === String(budget.id)
      && Number(row.version_number) === Number(budget.current_version));
    return parseJson(version?.lines, []);
  };
  const treatmentIds = [...new Set(vouchers.flatMap(voucher => voucherTreatmentIds(voucher, storedVoucherLines(voucher))))];
  const treatmentScope = [{ origen: 'clinica', clinica_id: resolvedClinicId }, { origen: 'sistema' }];
  if (clinic.grupoClinicaId) treatmentScope.push({ origen: 'grupo', grupo_clinica_id: clinic.grupoClinicaId });
  const serviceTreatments = treatmentIds.length ? await Tratamiento.findAll({
    where: { id_tratamiento: { [Op.in]: treatmentIds }, [Op.or]: treatmentScope },
    attributes: ['id_tratamiento', 'disciplina', 'clinical_config'], raw: true,
  }) : [];
  const areasByTreatment = new Map(serviceTreatments.map(treatment => [Number(treatment.id_tratamiento),
    parseJson(treatment.clinical_config, {}).medical_area_code || treatment.disciplina ? [normalizeTreatmentArea(treatment)] : []]));
  const voucherIds = vouchers.map((voucher) => voucher.id);
  const programVoucherIds = vouchers.filter(v => v.source_system === 'treatment_program').map(v => v.id);
  // Two scoped bulk reads for the whole workspace, never a query per program
  // or session. Old schemas remain untouched while the compatibility gate is off.
  let programLedger = { timezone: require('../lib/availability-calendar').resolveClinicTimezone(clinic) };
  if (programVoucherIds.length && require('../lib/program-booking').programBookingEnabled()) {
    const [sessions, appointments] = await Promise.all([
      db.PatientProgramSession.findAll({ where: { voucher_id: { [Op.in]: programVoucherIds } },
        attributes: ['voucher_id', 'session_key', 'snapshot_sha256', 'appointment_id', 'consumption_movement_id'], raw: true }),
      CitaPaciente.findAll({ where: { voucher_id: { [Op.in]: programVoucherIds }, clinica_id: resolvedClinicId, paciente_id: patient.id_paciente },
        attributes: ['id_cita', 'voucher_id', 'estado', 'inicio'], raw: true }),
    ]);
    programLedger = { ...programLedger, sessions, appointments };
  }
  const linkedAppointmentIds = require('./budgetAppointmentLinks.service').linksFromEvents(events).map(link => link.appointment_id);
  if (linkedAppointmentIds.length) {
    const linkedRows = await CitaPaciente.findAll({ where: { id_cita: { [Op.in]: linkedAppointmentIds },
      clinica_id: resolvedClinicId, paciente_id: patient.id_paciente }, attributes: ['id_cita', 'voucher_id', 'estado', 'inicio'], raw: true });
    programLedger.appointments = [...(programLedger.appointments || []), ...linkedRows];
  }
  const voucherMovements = voucherIds.length
    ? await PatientVoucherMovement.findAll({
      where: { voucher_id: { [Op.in]: voucherIds } },
      order: [['occurred_at', 'ASC']],
    })
    : [];
  const budgetPublicIds = new Map(budgets.map((budget) => [String(budget.id), budget.public_id]));
  const currentVersions = new Map(
    versions.map((version) => [`${version.budget_id}:${version.version_number}`, version])
  );
  const eventsByBudget = new Map();
  for (const event of events) {
    const key = String(event.budget_id);
    eventsByBudget.set(key, [...(eventsByBudget.get(key) || []), event]);
  }
  const signatureRequestsByBudget = new Map();
  for (const request of signatureRequests) {
    const key = String(request.budget_id);
    signatureRequestsByBudget.set(key, [...(signatureRequestsByBudget.get(key) || []), request]);
  }
  const paymentsByBudget = new Map();
  for (const payment of payments) {
    const key = String(payment.budget_id || '');
    paymentsByBudget.set(key, [...(paymentsByBudget.get(key) || []), payment]);
  }
  const walletAppliedByBudget = new Map();
  for (const entry of walletEntries.filter((item) => item.status === 'confirmed' && item.budget_id && numberValue(item.amount) < 0)) {
    const key = String(entry.budget_id);
    walletAppliedByBudget.set(key, roundMoney((walletAppliedByBudget.get(key) || 0) + Math.abs(numberValue(entry.amount))));
  }
  const movementsByVoucher = new Map();
  for (const movement of voucherMovements) {
    const key = String(movement.voucher_id);
    movementsByVoucher.set(key, [...(movementsByVoucher.get(key) || []), movement]);
  }
  const serializedBudgets = budgets
    .map((budget) => {
      const version = currentVersions.get(`${budget.id}:${budget.current_version}`);
      return version
        ? serializeBudget(
          budget,
          version,
          eventsByBudget.get(String(budget.id)) || [],
          paymentsByBudget.get(String(budget.id)) || [],
          walletAppliedByBudget.get(String(budget.id)) || 0,
          signatureRequestsByBudget.get(String(budget.id)) || [],
          vouchers.filter(voucher => String(voucher.budget_id) === String(budget.id)),
          programLedger
        )
        : null;
    })
    .filter(Boolean);
  const wallet = walletEntries.map((entry) => serializeWalletEntry(
    entry,
    entry.budget_id ? budgetPublicIds.get(String(entry.budget_id)) : null
  ));
  const walletAvailable = roundMoney(walletEntries
    .filter((entry) => entry.status === 'confirmed')
    .reduce((sum, entry) => sum + numberValue(entry.amount), 0));
  const result = {
    patient: mapPatientSnapshot(patient),
    clinic: await mapClinicSnapshot(clinic),
    budgets: serializedBudgets,
    clinical_service_count: vouchers.length + serializedBudgets
      .filter(budget => ['accepted', 'partially_accepted'].includes(budget.status))
      .reduce((total, budget) => total + budget.current.lines.filter(line => line.accepted !== false && !line.fulfillment_voucher_id).length, 0),
    payments: payments.map((payment) => serializePayment(
      payment,
      payment.budget_id ? budgetPublicIds.get(String(payment.budget_id)) : null
    )),
    wallet: { available: walletAvailable, entries: wallet },
    vouchers: vouchers.map((voucher) => {
      voucher.budget_public_id = voucher.budget_id ? budgetPublicIds.get(String(voucher.budget_id)) : null;
      return serializeVoucher(voucher, movementsByVoucher.get(String(voucher.id)) || [],
        voucherMedicalAreas(voucher, storedVoucherLines(voucher), areasByTreatment));
    }),
    fiscal_documents: fiscalDocuments.map((document) => serializeFiscalDocument(
      document,
      document.budget_id ? budgetPublicIds.get(String(document.budget_id)) : null
    )),
    templates,
    verifactu: {
      mode: 'mock',
      enabled: false,
      label: 'Preparado para integración futura',
    },
  };
  return db.EconomicFundingPart ? require('./economicConcepts.service').createService({ db }).workspace({ workspace: result, clinicId: resolvedClinicId, patientId: patient.id_paciente }) : result;
}

/** Financial-only quote view for an already verified fiscal-document origin. */
async function readBudgetForAccounting({ publicId, clinicId, versionNumber }) {
  const budget = await EconomicBudget.findOne({ where: { public_id: publicId, clinic_id: clinicId } });
  if (!budget) throw domainError(404, 'accounting_budget_source_not_found', 'No se encuentra el presupuesto de origen.');
  const version = await EconomicBudgetVersion.findOne({ where: { budget_id: budget.id, version_number: versionNumber } });
  if (!version) throw domainError(409, 'accounting_budget_source_requires_review', 'No se puede comprobar la versión de origen del presupuesto.');
  // Reuse the canonical patient/clinic assignment guard and financial projection;
  // this read path does not persist funding parts or mutate the source ledger.
  const workspace = await getWorkspace({ patientIdentifier: String(budget.patient_id), clinicId });
  const actual = workspace.budgets.find(item => item.id === publicId);
  if (!actual) throw domainError(404, 'accounting_budget_source_not_found', 'No se encuentra el presupuesto de origen.');
  const events = actual.events.filter(event => event.version === Number(versionNumber) && ['accepted', 'partially_accepted'].includes(event.event_type))
    .map(event => ({ ...event, actor_id: null, metadata: Object.fromEntries(['selected_payment_mode', 'collection_method', 'accepted_line_keys']
      .filter(key => Object.hasOwn(event.metadata || {}, key)).map(key => [key, event.metadata[key]])) }));
  const current = { ...serializeVersion(version), internal_notes: null, change_summary: null, created_by: null };
  const lastAcceptance = events.at(-1);
  return { budget: {
    id: actual.id, number: actual.number, clinic_id: actual.clinic_id, patient_id: actual.patient_id,
    status: lastAcceptance?.to_status || actual.status, current_version: Number(versionNumber),
    valid_until: actual.valid_until, presented_at: actual.presented_at, responded_at: actual.responded_at,
    accepted_amount: actual.accepted_amount, source_system: actual.source_system, source_reference: actual.source_reference,
    created_at: actual.created_at, updated_at: actual.updated_at, current, events,
    financial_summary: actual.financial_summary,
  }, clinic_name: String(current.clinic_snapshot.legal_name || current.clinic_snapshot.name || workspace.clinic.legal_name || workspace.clinic.name || ''),
  patient_name: String(current.patient_snapshot.legal_name || current.patient_snapshot.name || workspace.patient.legal_name || workspace.patient.name || '') };
}

let fundedFiscal;
function fiscalCoverageService() {
  fundedFiscal ||= require('./economicFiscalCoverage.service').createService({ db, helpers: {
    loadContext, serializeFiscalDocument, normalizeFiscalParty, mapClinicSnapshot, mapPatientSnapshot, assertFiscalParties, resolveTemplate, nextFiscalNumber, dateOrNull,
  } });
  return fundedFiscal;
}
async function previewPatientFiscalDocument(input) { return fiscalCoverageService().preview(input); }
async function createPatientFiscalDocument(input) { return fiscalCoverageService().save(input); }
async function createFiscalDocument({ publicId, actorId, payload }) {
  const budget = await loadBudgetByPublicId(publicId);
  return createPatientFiscalDocument({ patientIdentifier: budget.patient_id, clinicId: budget.clinic_id, actorId, payload: { ...payload, source_type: 'budget', source_id: budget.public_id } });
}
async function updateFiscalDocument({ publicId, actorId, payload }) { return fiscalCoverageService().save({ id: publicId, actorId, payload }); }
async function rectifyEconomicCancellation(input) { return fiscalCoverageService().rectify(input); }

module.exports = {
  domainError,
  loadContext,
  listCatalog,
  listTemplates,
  saveTemplate,
  getWorkspace,
  readBudgetForAccounting,
  createBudget,
  updateDraftBudget,
  reviseBudget,
  transitionBudget,
  previewBudgetAcceptance,
  createBudgetSignatureRequest,
  getPublicBudgetSignatureRequest,
  signPublicBudgetSignatureRequest,
  listTabletBudgetSignatureRequestsForClinic,
  createTabletBudgetSignatureSession,
  createPayment,
  createWalletDeposit,
  voidPayment,
  applyWallet,
  createVoucher,
  sellVoucher,
  consumeVoucher,
  consumeVoucherForCompletedAppointment,
  createFiscalDocument,
  createPatientFiscalDocument,
  previewPatientFiscalDocument,
  updateFiscalDocument,
  rectifyEconomicCancellation,
};

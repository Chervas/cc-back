'use strict';

function money(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.round(numeric * 100) / 100 : null;
}

function treatmentAppointmentPrice(treatment, type) {
  const code = String(type || '').trim().toLowerCase();
  const config = treatment.clinical_config;
  const custom = ['primera_con_trat', 'continuacion', 'revision', 'urgencia'].includes(code)
    ? money(config?.appointment_type_prices?.[code]) : null;
  return custom ?? money(treatment.precio_base);
}

module.exports = { treatmentAppointmentPrice };

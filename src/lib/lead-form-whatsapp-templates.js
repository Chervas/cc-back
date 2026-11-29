'use strict';

const FORM_AD = 'clinicaclick_lead_solicitud_anuncio_v1';
const FORM_NIGHT = 'clinicaclick_lead_solicitud_fuera_horario_v1';
const PERMISSION = 'clinicaclick_lead_permiso_contacto';
const AD_IMAGE = 'clinicaclick_lead_solicitud_anuncio_imagen_v1';
const NIGHT_IMAGE = 'clinicaclick_lead_solicitud_fuera_horario_imagen_v1';
const NIGHT_OPTIONS = 'clinicaclick_lead_solicitud_fuera_horario_opciones_v1';
const FORM_AD_MEDIA_PURPOSE = 'lead_form_ad';

const FORM_CHOICES = Object.freeze({
  accept: 'Sí, por aquí',
  later: 'Mejor mañana',
  callback: 'Llamadme cuando podáis',
  decline: 'No, ya no me interesa',
});
const DAY_CHOICES = ['accept', 'callback', 'decline'];
const NIGHT_CHOICES = ['accept', 'later', 'callback', 'decline'];
const IMAGE_SAMPLE = 'https://crm.clinicaclick.com/assets/whatsapp/template-samples/20261118-v1/sample.png';

function matchesFamily(name, family) {
  return name === family || (typeof name === 'string' && name.startsWith(family + '_v') &&
    /^\d+$/.test(name.slice(family.length + 2)));
}

function formTemplateOptions(name) {
  if ([NIGHT_IMAGE, NIGHT_OPTIONS].some(family => matchesFamily(name, family))) return NIGHT_CHOICES;
  return matchesFamily(name, AD_IMAGE) ? DAY_CHOICES : null;
}

function optionPayload(choice) {
  return 'lead_form:' + choice;
}

function formTemplateComponents(template, bodyComponents, adMedia, wabaId) {
  const options = formTemplateOptions(template?.name);
  if (!options) return null;
  const header = template.components?.find(item => item.type === 'HEADER');
  if (header && (header.format !== 'IMAGE' || !adMedia?.image ||
    Number(adMedia.templateId) !== Number(template.id) || String(adMedia.wabaId) !== String(wabaId))) {
    throw new Error('lead_form_ad_image_required');
  }
  return [
    ...(header ? [{ type: 'header', parameters: [{ type: 'image', image: { link: adMedia.image } }] }] : []),
    ...bodyComponents,
    ...options.map((choice, index) => ({ type: 'button', sub_type: 'quick_reply', index: String(index),
      parameters: [{ type: 'payload', payload: optionPayload(choice) }] })),
  ];
}

function catalogDefinition(name, displayName, { image, options }) {
  const body = 'Hola {{1}}, somos {{2}}. ' +
    (image ? 'Hemos recibido tu solicitud de información sobre el anuncio adjunto.' :
      'Hemos recibido la solicitud de información que nos dejaste.') + ' ¿Cómo prefieres que te atendamos?';
  const variables = [
    { position: 1, name: 'nombre_paciente', example: 'Alex', template_usage: 'lead_auto_reply' },
    { position: 2, name: 'nombre_clinica', example: 'Clínica Centro', template_usage: 'lead_auto_reply' },
  ];
  return {
    name, family_key: name, locale: 'es', display_name: displayName, category: 'MARKETING', body_text: body,
    variables, is_generic: true, is_active: true,
    components: [
      ...(image ? [{ type: 'HEADER', format: 'IMAGE', example: { header_handle: [IMAGE_SAMPLE] } }] : []),
      { type: 'BODY', text: body, example: { body_text: [variables.map(variable => variable.example)] } },
      { type: 'BUTTONS', buttons: options.map(key => ({ type: 'QUICK_REPLY', text: FORM_CHOICES[key] })) },
    ],
  };
}

function catalogDefinitions() {
  return [
    catalogDefinition(AD_IMAGE, 'Solicitud desde un anuncio con imagen', { image: true, options: DAY_CHOICES }),
    catalogDefinition(NIGHT_IMAGE, 'Solicitud fuera de horario con imagen', { image: true, options: NIGHT_CHOICES }),
    catalogDefinition(NIGHT_OPTIONS, 'Solicitud fuera de horario', { image: false, options: NIGHT_CHOICES }),
  ];
}

module.exports = {
  FORM_AD, FORM_NIGHT, PERMISSION, AD_IMAGE, NIGHT_IMAGE, NIGHT_OPTIONS, FORM_AD_MEDIA_PURPOSE,
  FORM_CHOICES, matchesFamily, formTemplateOptions, optionPayload, formTemplateComponents, catalogDefinitions,
};

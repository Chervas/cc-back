'use strict';

const family = 'clinicaclick_prueba_configuracion';
const body = 'Hola. Este es un mensaje de prueba para comprobar la conexión entre ClinicaClick, el WhatsApp de {{1}} y la API de Meta. Si has recibido este mensaje, la conexión funciona. El estado puede tardar unos minutos en actualizarse en ClinicaClick.';
const definition = {
  family_key: family, name: family, locale: 'es', display_name: 'Prueba de configuración de ClinicaClick',
  category: 'MARKETING', is_active: true, is_generic: true, body_text: body,
  components: [{type:'BODY', text:body, example:{body_text:[['Clínica de prueba']]}}],
  variables: [{name:'nombre_clinica', index:1, position:1, example:'Clínica de prueba', description:'Nombre de la clínica'}],
};
function required(template) {
  return template?.family_key === family && template.locale === 'es';
}
function compatible(text, variables, components) {
  const tokens = String(text).match(/{{[^{}]*}}/g);
  return tokens?.length === 1 && tokens[0].replace(/\s/g, '') === '{{1}}'
    && Array.isArray(variables) && variables.length === 1 && variables[0]?.name === 'nombre_clinica'
    && Array.isArray(components) && components.length === 1 && components[0]?.type?.toUpperCase() === 'BODY';
}
module.exports = { family, definition, required, compatible };

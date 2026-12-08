'use strict';

const { parseDocument } = require('htmlparser2');
const { publicHttpUrl } = require('./safeHttpTarget');
const { webMeasurementUrl, destinationKey } = require('../services/campaignWorkspaceReception.service');
const { normalizePhoneDigits } = require('./phone');

const BOOKING_PATH = /(?:^|\/)(?:pedir-cita|pide-cita|solicitar-cita|reservar-cita|pedir-hora|reservar-hora|cita-online|book-appointment|booking)(?:\/|$)/i;
const BOOKING_LABEL = /\b(?:(?:pide|pedir|solicita|solicitar|reserva|reservar|agenda|agendar|concertar)\s+(?:(?:tu|mi|una)\s+)?(?:cita|hora|valoraci[oó]n|primera visita)|formulario\s+de\s+valoraci[oó]n|book\s+(?:(?:an|your)\s+)?appointment)\b/i;
const WHATSAPP = /^(?:www\.)?(?:wa\.me|(?:api|web)\.whatsapp\.com)$/i;
const IGNORE = new Set(['script', 'style', 'noscript', 'template', 'svg']);
const BOOKING_QUERY = new Set(['tratamiento', 'oferta', 'categoria']);
const contactFieldName = /(?:^|[^a-z])(?:phone|tel(?:e[fph]on(?:e|o))?|m[oó]vil|mobile|e-?mail|correo)(?:$|[^a-z])/i;

function htmlElements(root) {
  const found = [];
  const stack = [...(root.children || [])].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (node.type !== 'tag' || IGNORE.has(node.name) || Object.hasOwn(node.attribs, 'hidden')) continue;
    found.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
  }
  return found;
}

function isContactForm(form) {
  if (form.name !== 'form') return false;
  const { attribs } = form;
  const managed = attribs['data-cc-server-intake'] === 'true' || attribs['data-cc-native-intake'] === 'true';
  if (attribs['data-cc-internal'] || (!managed && attribs['data-cc-ignore'] === 'true')) return false;
  const fields = htmlElements(form).filter(node => node.name === 'input');
  return !fields.some(node => node.attribs.type?.toLowerCase() === 'password') && fields.some(node => {
    const { name, type, autocomplete } = node.attribs;
    const kind = type?.toLowerCase();
    return ['tel', 'email'].includes(kind) || (!kind || kind === 'text')
      && (['tel', 'email'].includes(autocomplete) || contactFieldName.test(name || ''));
  });
}

function isServerForm({ attribs }, page) {
  if (attribs.method?.toLowerCase() !== 'post' || !attribs.action
    || !['data-cc-native-intake', 'data-cc-server-intake'].some(name => attribs[name] === 'true')) return false;
  let action;
  try { action = new URL(attribs.action, page); } catch { return false; }
  if (action.origin !== page.origin || action.username || action.password || action.search) return false;
  if (attribs['data-cc-native-intake'] === 'true') return action.pathname === '/_clinicaclick/intake';
  return action.pathname.replace(/\/+$/, '') === page.pathname.replace(/\/+$/, '');
}

function contactForms(elements, page) {
  const forms = elements.filter(isContactForm);
  return { form: forms.length > 0, serverForm: forms.some(node => isServerForm(node, page)) };
}

function linkLabel(node) {
  const pieces = [node.attribs['aria-label'], node.attribs.title];
  const stack = [...node.children].reverse();
  while (stack.length && pieces.length < 24) {
    const child = stack.pop();
    if (child.type === 'text') pieces.push(child.data);
    else if (child.type === 'tag' && !IGNORE.has(child.name) && !Object.hasOwn(child.attribs, 'hidden')) {
      for (let index = child.children.length - 1; index >= 0; index--) stack.push(child.children[index]);
    }
  }
  return pieces.filter(Boolean).join(' ').replace(/\s+/g, ' ');
}

function scanContactActions(html, checkedUrl) {
  const current = new URL(checkedUrl);
  const elements = htmlElements(parseDocument(html));
  const { form, serverForm } = contactForms(elements, current);
  const bookingTargets = new Set();
  const whatsappNumbers = new Set();
  let booking = false;
  let inlineBooking = false;
  let uncheckedBooking = false;
  let phone = false;
  let whatsapp = false;
  for (const { attribs, name, children } of elements) {
    const href = name === 'a' ? attribs.href : null;
    const tel = attribs['data-cc-tel'] || (href && /^tel:/i.test(href.trim()) ? href.trim().slice(4) : '');
    if (typeof tel === 'string' && tel.replace(/\D/g, '').length >= 7) {
      phone = true;
      if (href && /^tel:/i.test(href.trim())) continue;
    }
    if (!href || href.length > 2048) continue;
    let url;
    try { url = new URL(href, current); } catch { continue; }
    if (url.protocol === 'whatsapp:' || ['https:', 'http:'].includes(url.protocol) && WHATSAPP.test(url.hostname)) {
      whatsapp = true;
      const pathNumber = url.hostname.replace(/^www\./i, '') === 'wa.me' ? url.pathname.slice(1).replace(/\/$/, '') : '';
      const candidate = url.searchParams.get('phone') || pathNumber;
      if (!url.username && !url.password && /^(?:\+|00)?[1-9][0-9\s().-]{7,20}$/.test(candidate)) {
        const number = normalizePhoneDigits(candidate);
        if (number) whatsappNumbers.add(number);
      }
      continue;
    }
    if (!['https:', 'http:'].includes(url.protocol) || (!BOOKING_PATH.test(url.pathname)
      && attribs['data-cc-contact-action'] !== 'booking' && !BOOKING_LABEL.test(linkLabel({ attribs, children })))) continue;
    booking = true;
    if (url.origin !== current.origin || !publicHttpUrl(url.href, { requireHttps: true })) {
      uncheckedBooking = true;
    } else if (destinationKey(url.href) === destinationKey(current.href)) {
      const fragmentTarget = url.hash && elements.find(node => node.attribs.id === url.hash.slice(1));
      const inlineForm = fragmentTarget ? [fragmentTarget, ...htmlElements(fragmentTarget)].some(isContactForm) : !url.hash && form;
      if (inlineForm) inlineBooking = true;
      else uncheckedBooking = true;
    } else {
      const target = webMeasurementUrl(url.href);
      // Some websites show the contact form through a read-only variant of the same page.
      const currentPath = current.pathname.replace(/\/+$/, '');
      const samePageContactForm = target.pathname.replace(/\/+$/, '') === currentPath
        && target.searchParams.getAll('contactar').length === 1 && target.searchParams.get('contactar') === '1';
      const safeQuery = [...target.searchParams].every(([key, value]) => key === 'contactar' ? samePageContactForm
        : BOOKING_QUERY.has(key) && /^[a-z0-9][a-z0-9-]{0,79}$/i.test(value));
      if (safeQuery && (BOOKING_PATH.test(target.pathname) || samePageContactForm)) bookingTargets.add(target.href);
      else uncheckedBooking = true;
    }
  }
  return { form, serverForm, phone, whatsapp, booking, inlineBooking, uncheckedBooking,
    bookingTargets: [...bookingTargets], whatsappNumbers: [...whatsappNumbers] };
}

function bookingForm(html, pageUrl) {
  return contactForms(htmlElements(parseDocument(html)), new URL(pageUrl));
}

function publishedFormProbe(html, pageUrl) {
  const page = new URL(pageUrl);
  const forms = htmlElements(parseDocument(html)).filter(node => isContactForm(node)
    && isServerForm(node, page) && (node.attribs['data-cc-native-intake'] === 'true'
      || /^[a-z0-9][a-z0-9_-]{2,63}$/.test(node.attribs['data-cc-server-probe'] || '')));
  if (forms.length !== 1) return null;
  const [form] = forms;
  const controls = htmlElements(form);
  const interest = controls.find(node => node.name === 'select' && node.attribs.name === 'interest');
  const options = interest ? htmlElements(interest).filter(node => node.name === 'option'
    && !Object.hasOwn(node.attribs, 'disabled') && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(node.attribs.value || '')) : [];
  const choice = options.find(node => Object.hasOwn(node.attribs, 'selected')) || options[0];
  const input = choice ? { interest: choice.attribs.value } : {};
  const endpoint = new URL(form.attribs.action, page);
  endpoint.hash = '';
  if (form.attribs['data-cc-native-intake'] !== 'true') {
    return { endpoint: endpoint.href, claim: { ...input, server_form_id: form.attribs['data-cc-server-probe'] } };
  }
  const fields = controls.filter(node => node.name === 'input' && node.attribs.type === 'hidden');
  const identity = {};
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  for (const [name, pattern] of Object.entries({ web_project_id: uuid, web_revision_id: uuid,
    web_page_id: uuid, web_form_id: /^[a-z0-9][a-z0-9_-]{2,63}$/i })) {
    const values = fields.filter(node => node.attribs.name === name).map(node => node.attribs.value);
    if (values.length !== 1 || typeof values[0] !== 'string' || !pattern.test(values[0])) return null;
    identity[name] = values[0];
  }
  return { endpoint: endpoint.href, claim: { ...identity, ...input } };
}

module.exports = { scanContactActions, bookingForm, publishedFormProbe };

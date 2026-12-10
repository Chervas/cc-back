'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

const route = '/marketing/objetivos/captar-nuevos-pacientes/campanas';
const workspace = '/api/marketing/campaign-workspace';

async function run({ actor, token, apiPort, group, clinics, expected, fullReception = false, width, artifacts, origin, chromiumPort = 9228 }) {
  assert.ok(['http://localhost:4203', 'http://localhost:4217'].includes(origin));
  assert.ok(Number.isInteger(apiPort) && apiPort > 1024 && apiPort < 65536 && ![4203, 4217].includes(apiPort));
  assert.match(artifacts, /^\/tmp\/cc-campaign-opt-mysql-[A-Za-z0-9]+$/);
  const localApi = `http://127.0.0.1:${apiPort}`;
  const groupName = 'Grupo agregado ficticio';
  const role = 'agencia';
  const user = { id_usuario: actor, nombre: 'Editor ficticio', email_usuario: 'editor@example.invalid' };
  const memberships = clinics.map(id => ({ id, name: `Sede ficticia ${id}`, userRole: role,
    grupoClinica: { id_grupo: group, nombre_grupo: groupName } }));
  const result = { width, checks: [], requests: [], errors: [], screenshots: [] };
  const check = (name, value) => { result.checks.push(name); assert.ok(value, name); };
  assert.ok(Number.isInteger(chromiumPort) && chromiumPort > 1024 && chromiumPort <= 65535);
  const browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${chromiumPort}`, defaultViewport: null });
  let context, page;
  try {
    context = await browser.createBrowserContext();
    page = await context.newPage();
    await page.bringToFront();
    await page.setViewport({ width, height: width < 400 ? (width === 320 ? 667 : 844) : 1000 });
    await page.setBypassServiceWorker(true);
    await page.setCacheEnabled(false);
    await page.mouse.move(width - 18, 74);
    page.on('pageerror', error => result.errors.push(error.message));
    await page.evaluateOnNewDocument(({ origin, token, user, role, groupName, clinics }) => {
      if (location.origin !== origin) return;
      localStorage.setItem('accessToken', token);
      localStorage.setItem('userInfo', JSON.stringify({ id: String(user.id_usuario), name: user.nombre, email: user.email_usuario }));
      localStorage.setItem('currentUser', JSON.stringify(user));
      localStorage.setItem('currentRole', role);
      localStorage.setItem('selectedClinicId', clinics.join(','));
      localStorage.setItem('selectedGroupName', groupName);
      localStorage.setItem('cc_last_activity_at', String(Date.now()));
    }, { origin, token, user, role, groupName, clinics });
    await page.setRequestInterception(true);
    const updates = [];
    let previewMeta = false;
    let catalogueScenario = null;
    let pixelSelectionScenario = false;
    let configuration;
    let attemptedPixelWrites = 0;
    let goalScenario = false;
    let googleCampaign = null;
    let selectedGoalReview = null;
    let attemptedGoalWrites = 0;
    let whatsappScenario = false;
    const whatsappWrites = [];
    page.on('request', async request => {
      const url = new URL(request.url()), method = request.method();
      if (['data:', 'blob:'].includes(url.protocol)) return request.continue();
      if (url.origin !== origin || /^\/(?:oauth|socket\.io)(?:\/|$)/.test(url.pathname)) return request.abort('blockedbyclient');
      if (!url.pathname.startsWith('/api/')) return method === 'GET' ? request.continue() : request.abort('blockedbyclient');
      const respond = body => request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      const read = method === 'GET' && [workspace, workspace + '/configuration', workspace + '/preparation'].includes(url.pathname);
      const write = method === 'PUT' && url.pathname === workspace + '/activation';
      try {
        if (read || write) {
          const response = await fetch(localApi + url.pathname + url.search, { method, redirect: 'error', signal: AbortSignal.timeout(15000),
            headers: { authorization: request.headers().authorization || '', ...(write ? { 'content-type': 'application/json' } : {}) },
            ...(write ? { body: request.postData() } : {}) });
          let data = await response.text();
          if (response.ok && url.pathname === workspace + '/configuration') configuration = JSON.parse(data).configuration;
          if (response.ok && url.pathname === workspace + '/preparation') {
            googleCampaign = JSON.parse(data).campaigns.find(row => row.campaign.campaign_id === '3000')?.campaign ?? googleCampaign;
          }
          if (previewMeta && response.ok && url.pathname === workspace + '/preparation') {
            const preparation = JSON.parse(data);
            const meta = preparation.signals.accounts.find(row => row.provider === 'meta_ads');
            const affected = preparation.campaigns.find(row => row.campaign.provider === 'meta_ads');
            const clinicId = affected.campaign.clinicId;
            const checked = Date.now() - 1500;
            affected.campaign.destination = 'web';
            Object.assign(meta, { ready: true, status: 'ready', error: null, checked_at: new Date(checked).toISOString(),
              expires_at: new Date(checked + 86400000).toISOString(), events: [{ event: 'lead', destination_id: null,
                destination_name: null, ready: true, clinic_ids: [clinicId], partial_clinic_ids: [clinicId] }] });
            preparation.signals.ready = true;
            preparation.campaigns.push({ ...affected, campaign: { ...affected.campaign,
              id: affected.campaign.id.replace(/4000$/, '4001'), campaign_id: '4001', name: 'Otra campaña ficticia' } });
            for (const count of ['total', 'assigned', 'ready']) preparation.counts[count] += 1;
            const coverage = preparation.partialReception?.signals || preparation.partialSignalCoverage;
            coverage.accounts.push({ provider: meta.provider, account_id: meta.account_id });
            coverage.campaignRefs.push(affected.campaign.id);
            data = JSON.stringify(preparation);
          }
          if (pixelSelectionScenario && response.ok && url.pathname === workspace + '/preparation') {
            const preparation = JSON.parse(data);
            preparation.signals.accounts.find(row => row.provider === 'meta_ads').meta_check_available = true;
            data = JSON.stringify(preparation);
          }
          if (whatsappScenario && response.ok && url.pathname === workspace + '/preparation') {
            const preparation = JSON.parse(data);
            const campaign = preparation.campaigns.find(row => row.campaign.clinicId === clinics[1] && row.webPages?.length);
            assert.ok(campaign);
            const active = whatsappWrites.length === 1;
            if (campaign.ready) preparation.counts.ready--;
            preparation.receptionReady = false;
            Object.assign(campaign, { ready: false, action: active ? 'web' : 'whatsapp',
              reason: active ? 'web_reception_unverified' : 'web_whatsapp_capture_required',
              title: active ? 'Comprobar si llegan contactos' : 'Activar captación por WhatsApp',
              detail: active ? 'La captación está preparada.' : 'La página enlaza a un WhatsApp de la clínica.',
              webPages: campaign.webPages.map(page => ({ ...page, received: false, attributed: false,
                reception: active ? 'awaiting_contact' : 'whatsapp_capture_required' })) });
            data = JSON.stringify(preparation);
          }
          result.requests.push({ method, path: url.pathname, scope: url.searchParams.get('scope'), status: response.status });
          if (!response.ok) result.errors.push(`${method} ${url.pathname}: ${response.status} ${JSON.parse(data).error || ''}`);
          if (write) updates.push(JSON.parse(request.postData()));
          return await request.respond({ status: response.status, contentType: 'application/json',
            headers: { 'cache-control': response.headers.get('cache-control') || 'no-store' }, body: data });
        }
        if (goalScenario && url.pathname === '/api/marketing/google-ads/campaign-goal-confirmation' && method === 'POST') {
          attemptedGoalWrites++;
          return await request.abort('blockedbyclient');
        }
        if (goalScenario && url.pathname === '/api/marketing/google-ads/conversion-actions' && method === 'GET') {
          const accountId = googleCampaign.account_id;
          assert.equal(url.searchParams.get('customer_id'), accountId);
          assert.equal(url.searchParams.get('group_id'), String(group));
          const options = [
            { id: '60', name: 'Lead - ClinicaClick', event: 'lead', current: true },
            { id: '61', name: 'Llamadas desde anuncios', current: true },
            { id: '62', name: 'Schedule - ClinicaClick', event: 'schedule', current: false },
          ];
          const measuredAt = Date.now() - 1500;
          const period = { start: new Date(measuredAt - 29 * 86400000).toISOString().slice(0, 10), end: new Date(measuredAt).toISOString().slice(0, 10) };
          const focused = url.searchParams.get('goal_review_campaign_id');
          const selected = url.searchParams.get('goal_review_primary_action_ids');
          if (focused) assert.equal(focused, googleCampaign.campaign_id);
          if (selected) {
            assert.equal(url.searchParams.get('goal_review_action_id'), '60');
            assert.deepEqual(selected.split(',').sort(), ['61', '62']);
            selectedGoalReview = selected;
          }
          return await respond({ success: true, customer_id: accountId, actions: [], action_management: { mode: 'broker', enabled: false },
            attribution: { status: 'checked', period, conversions: [{ campaign_id: googleCampaign.campaign_id,
              clinic_id: googleCampaign.clinicId, action_id: '62', event: 'schedule', count: 18 }] },
            effective_goals: { status: 'checked', campaigns: [{ campaign_id: googleCampaign.campaign_id, name: googleCampaign.name,
              source: 'campaign', actions: [{ id: '60', name: 'Lead - ClinicaClick', clinicaclick_event: 'lead',
                status: 'observed', last_tag_date: null, last_conversion_date: null },
              { id: '61', name: 'Llamadas desde anuncios', status: 'observed', last_tag_date: null, last_conversion_date: null }],
              proposal: { action_id: '60', event: 'lead', count: null, period: null, clinic_id: googleCampaign.clinicId, editable: true },
              bidding: { state: 'consider_conversions', event: 'schedule', count: 18, clinic_id: googleCampaign.clinicId, period, requires_goal: true },
            }], ...(focused ? { goal_change_review: { status: 'compatible', digest: 'c'.repeat(64), can_confirm: true,
              options, primary_action_ids: selected ? ['61', '62'] : ['60', '61'], changed: !!selected, already_applied: true } } : {}) },
          });
        }
        if (url.pathname.startsWith(workspace)) {
          if (method === 'POST' && url.pathname === workspace + '/preparation/reception-check') {
            return await respond({ success: true, pending: 0 });
          }
          if (method === 'GET' && url.pathname === workspace + '/google-preparation') {
            const accountId = url.searchParams.get('account_id');
            assert.equal(accountId, expected.signals.accounts.find(account => account.provider === 'google_ads')?.account_id);
            assert.equal(url.searchParams.get('scope'), `group:${group}`);
            return await respond({ success: true, configuration,
              preparation: { account_id: accountId, status: 'checked', events: [], existing_measurement: { status: 'unavailable' } } });
          }
          if (url.pathname === workspace + '/meta-signals/check') {
            attemptedPixelWrites++;
            if (pixelSelectionScenario && method === 'POST') {
              const { version, preferences } = configuration;
              assert.equal(url.searchParams.get('scope'), `group:${group}`);
              assert.deepEqual(JSON.parse(request.postData()), { account_id: '8812345678', clinic_id: clinics[1],
                dataset_id: '32', expected_version: version });
              const target = catalogueScenario.capi_access.targets[1];
              target.dataset_id = '32';
              target.check_issue = 'access_required';
              return await respond({ success: true, configuration, catalogue_only: true, capi_access: catalogueScenario.capi_access,
                preparation: { account_id: '8812345678', status: 'unchecked', state: null, error: null,
                  dataset_id: null, dataset_name: null, checked_at: null, expires_at: null, events: preferences.signals.events } });
            }
          }
          if (method === 'GET' && url.pathname === workspace + '/meta-signals' && catalogueScenario && configuration) {
            const accountId = url.searchParams.get('account_id');
            assert.equal(accountId, '8812345678');
            return await respond({ success: true, configuration, catalogue_only: true, ...catalogueScenario,
              preparation: { account_id: accountId, status: 'unchecked', state: null, error: null,
                dataset_id: null, dataset_name: null, checked_at: null, expires_at: null, events: configuration.preferences.signals.events } });
          }
          result.errors.push(`Unexpected workspace route ${method} ${url.pathname}`);
          return await request.abort('blockedbyclient');
        }
        if (whatsappScenario && method === 'PUT' && url.pathname === `/api/intake/lead-capture/${clinics[1]}/whatsapp`) {
          whatsappWrites.push(JSON.parse(request.postData()));
          return await respond({ channel: 'whatsapp', active: true });
        }
        if (method !== 'GET') return await request.abort('blockedbyclient');
        if (url.pathname === '/api/auth/me' || /^\/api\/users\/\d+$/.test(url.pathname)) return await respond({ success: true, user, ...user });
        if (url.pathname === '/api/userclinicas/list') return await respond({ success: true, clinicas: memberships, userRole: role, user });
        if (url.pathname === '/api/gruposclinicas') return await respond([{ id_grupo: group, nombre_grupo: groupName }]);
        if (url.pathname === '/api/common/notifications') return await respond([]);
        if (url.pathname === '/api/common/navigation') return await respond({ default: [], compact: [], futuristic: [], horizontal: [] });
        return await respond({ success: true, data: [], notifications: [], permissions: [] });
      } catch (error) {
        result.errors.push(error.message);
        if (!request.isInterceptResolutionHandled()) await request.abort('failed');
      }
    });
    const capture = async name => {
      check(`no horizontal overflow in ${name}`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await page.screenshot({ path: path.join(artifacts, `${name}.png`) });
      result.screenshots.push(`${name}.png`);
    };
    const checkbox = '.activation-review mat-checkbox input';
    const activate = '.activation-review button.mat-primary';
    const reviewUrl = origin + route + '?configurar=1&paso=revisar';
    await page.goto(reviewUrl + '&vista=salud&periodo=7', { waitUntil: 'domcontentloaded' });
    const reportBack = '[data-qa="workspace-return-to-report"]';
    await page.waitForSelector(reportBack, { visible: true });
    check('the wizard has a single return in the page header', await page.$$eval('.context-return .back', controls =>
      controls.length === 1 && controls[0].textContent.trim() === 'Volver al informe'));
    await page.click(reportBack);
    await page.waitForSelector('[data-health-block="signals"]');
    const returned = new URL(page.url()).searchParams;
    check('returning to the report restores Health and its original date range', returned.get('vista') === 'salud'
      && returned.get('periodo') === '7' && !returned.has('configurar') && !returned.has('paso'));
    await page.goto(origin + route + '?configurar=1&paso=preparar', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.preparation-campaign .landing-technical dd');
    const landingEvidence = await page.$$eval('.preparation-campaign .landing-technical dd', rows => rows.map(row => {
      let term = row.previousElementSibling;
      while (term && term.tagName !== 'DT') term = term.previousElementSibling;
      const link = [...row.closest('.preparation-campaign').querySelectorAll('.landing-checks li > a')].find(item =>
        item.getAttribute('href')?.replace(/^https?:\/\//i, '').replace(/\/$/, '') === term?.textContent.trim());
      return { actions: row.textContent.trim(), status: link?.closest('li').querySelector('.landing-state')?.textContent.trim() };
    }));
    const hasStatus = (actions, status) => landingEvidence.some(page => page.actions === actions && page.status?.includes(status));
    const otherPage = 'Teléfono · WhatsApp · Enlace de cita pendiente de comprobar';
    check(`contact actions and received contacts display separate evidence: ${JSON.stringify(landingEvidence)}`,
      hasStatus('Teléfono · WhatsApp · Formulario de cita enlazado', 'Contacto de esta campaña')
        && (fullReception ? hasStatus(otherPage, 'Contacto recibido desde esta página') && hasStatus(otherPage, 'Campaña de origen por confirmar')
          : hasStatus(otherPage, 'Página comprobada') && !hasStatus(otherPage, 'Contacto')));
    await page.waitForFunction(() => {
      const technicalDetails = [...document.querySelectorAll('.preparation-campaign .landing-technical')];
      if (!technicalDetails.length) return false;
      const campaignList = technicalDetails[0].closest('.reception-campaigns');
      if (campaignList) campaignList.open = true;
      for (const details of technicalDetails) {
        details.closest('.preparation-campaign').open = true;
        const pages = details.closest('.campaign-destination-pages');
        if (pages) pages.open = true;
        details.open = true;
      }
      const target = technicalDetails[0];
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      return true;
    });
    check('the action inventory fits the technical details at the tested width', await page.$$eval('.landing-technical dd', rows =>
      rows.every(row => row.scrollWidth <= row.clientWidth + 1)));
    await capture('acciones');
    await page.goto(reviewUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(selector => {
      const control = document.querySelector(selector);
      return control && !control.disabled && !control.checked;
    }, {}, checkbox);
    check('confirmation is required and no activation has been sent', await page.$eval(activate, button => button.disabled) && !updates.length);
    check('the review says Google will receive conversions and Meta is pending', await page.$eval('.activation-review', card => {
      const text = card.innerText;
      return text.includes('Enviaremos las conversiones preparadas a Google Ads.') && text.includes('Meta Ads')
        && !text.includes('Enviaremos las conversiones preparadas a Google y Meta');
    }));
    await page.click('[data-qa="review-campaign-coverage"] summary');
    check('the review says which campaigns can send conversions now', await page.$eval('.activation-review', (card, fullReception) => {
      const heading = card.querySelector('header p').innerText;
      const sections = [...card.querySelectorAll('[data-qa="review-campaign-coverage"] section')];
      const included = sections.find(section => section.querySelector('h3')?.innerText === 'Incluidas');
      const pending = sections.find(section => section.querySelector('h3')?.innerText === 'Pendientes');
      const countsMatch = included?.querySelectorAll('li').length === (fullReception ? 2 : 1)
        && pending?.querySelectorAll('li').length === (fullReception ? 1 : 3);
      const summaryMatches = fullReception ? /2 campañas incluidas\s*·\s*1 pendiente\b/.test(heading)
        : /1 campaña incluida\s*·\s*3 pendientes\b/.test(heading) && pending?.innerText.includes('Visita compartida');
      return countsMatch && summaryMatches && card.innerText.includes('Autorizo el envío de conversiones a Google Ads.');
    }, fullReception));
    check('the review names the change to the already active measurement', await page.$eval('.activation-review', card =>
      card.querySelector('h2').innerText.trim() === 'Activa el envío de conversiones'
      && card.querySelector('button.mat-primary').innerText.trim() === 'Activar envío a Google'));
    const details = '.activation-review details.activation-accounts campaign-signal-review';
    await page.$eval(details, panel => { panel.closest('details').open = true; });
    check('the Meta account shows deployment status without offering an unavailable action', await page.$eval(
      details + ' [data-provider="meta_ads"]', row => row.innerText.includes('Envío pendiente de habilitar') && !row.querySelector('button')));
    await capture('revision');
    await page.click('.activation-review mat-checkbox label');
    await page.waitForFunction(selector => !document.querySelector(selector)?.disabled, {}, activate);
    await page.click(activate);
    await page.waitForFunction(() => document.querySelector('.connected-summary')?.innerText.includes('Envío de conversiones autorizado para Google Ads'));
    check('the browser confirms exactly one reviewed account and scope', result.requests.filter(row => row.method === 'PUT').length === 1
      && result.requests.every(row => row.scope === `group:${group}` && row.status === 200));
    assert.deepEqual(updates, [expected]);
    const saved = '.connected-summary';
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(selector => document.querySelector(selector)?.innerText.includes('1 cuenta pendiente de configurar para el envío'), {}, saved);
    check('the persisted summary still shows the authorized platform and campaign scope', await page.$eval(saved, (section, fullReception) =>
      section.innerText.includes('Envío de conversiones autorizado para Google Ads')
      && (fullReception ? !section.innerText.includes('1 campaña activada') : section.innerText.includes('1 campaña activada')), fullReception));
    await page.$eval(saved, section => section.scrollIntoView({ block: 'center' }));
    await capture('resumen');
    await page.click('.workspace-tabs a[href*="vista=salud"]');
    await page.waitForSelector('[data-health-block="signals"]');
    const healthSignal = '[data-health-block="signals"]';
    check('Health retains six real blocks and makes no unverified delivery claim', await page.$eval(healthSignal, block =>
      document.querySelectorAll('[data-health-block]').length === 6 && block.dataset.tone !== 'good'
      && !block.innerText.includes('Entrega comprobada')));
    await page.$eval(healthSignal, block => block.scrollIntoView({ block: 'center' }));
    await capture('salud');
    await page.locator(healthSignal + ' footer button[aria-label="Revisar medición"]').click();
    const measurement = '[data-qa="campaign-measurement"]';
    await page.waitForSelector(measurement + ' .measurement-list-card', { visible: true });
    check('Health opens a single measurement page with both providers and the saved Google authorization', await page.$eval(measurement, panel => {
      const blocks = [...panel.querySelectorAll('.measurement-platform')];
      const google = blocks.find(block => block.querySelector('h3')?.textContent.trim() === 'Google Ads');
      const meta = blocks.find(block => block.querySelector('h3')?.textContent.trim() === 'Meta Ads');
      const permissions = block => [...(block?.querySelectorAll('.measurement-status dd') || [])].map(value => value.innerText.trim());
      return permissions(google).includes('Autorizado') && !!meta && !permissions(meta).includes('Autorizado')
        && !document.querySelector('.setup-section, mat-dialog-container');
    }));
    check('the measurement list labels Google totals as recorded results', await page.$eval(measurement, panel => {
      const google = [...panel.querySelectorAll('.measurement-platform')]
        .find(block => block.querySelector('h3')?.textContent.trim() === 'Google Ads');
      return [...(google?.querySelectorAll('.measurement-status dt') || [])]
        .some(label => label.textContent.trim() === 'Conversiones principales registradas');
    }));
    check('the measurement URL keeps the active Health report', new URL(page.url()).searchParams.get('vista') === 'salud');
    await capture('medicion');
    assert.ok(googleCampaign?.id);
    goalScenario = true;
    await page.goto(origin + route + '?vista=salud&medicion=' + encodeURIComponent(googleCampaign.id), { waitUntil: 'domcontentloaded' });
    const recommend = '[data-qa="review-recommended-goal"]';
    await page.waitForSelector(recommend, { visible: true });
    check('the stage recommendation shows booked appointments and the proposed roles before confirmation', await page.$eval(
      '.suggested-objective', section => section.innerText.includes('Cita agendada') && section.innerText.includes('18 conversiones atribuidas')
        && [...section.querySelectorAll('.proposed-roles li')].some(item => item.innerText.includes('Llamadas desde anuncios') && item.innerText.includes('Mantener principal'))
        && [...section.querySelectorAll('.proposed-roles li')].some(item => item.innerText.includes('Formulario recibido') && item.innerText.includes('Pasar a secundaria'))
        && [...section.querySelectorAll('.proposed-roles li')].some(item => item.innerText.includes('Cita agendada') && item.innerText.includes('Añadir como principal'))));
    await page.$eval(recommend, button => button.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await capture('pujar-por-cita-agendada');
    await page.locator(recommend).click();
    await page.waitForSelector('.goal-confirmation', { visible: true });
    check('reviewing the stage only previews the exact new roles and leaves the bidding strategy in place',
      !!selectedGoalReview && attemptedGoalWrites === 0 && await page.$eval('.goal-confirmation', section =>
        section.innerText.includes('La estrategia de puja seguirá igual.') && section.innerText.includes('Aplicar a esta campaña')));
    check('the campaign page has one set of confirmation controls', await page.$eval(measurement, panel =>
      panel.querySelectorAll('.inline-confirmation-actions').length === 1 && !panel.querySelector('mat-dialog-actions')));
    await capture('confirmar-cita-agendada');
    goalScenario = false;
    previewMeta = true;
    await page.goto(reviewUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(details + ' [data-provider="meta_ads"]');
    await page.$eval(details, panel => { panel.closest('details').open = true; });
    const metaPanel = details + ' [data-provider="meta_ads"]';
    await page.waitForFunction(selector => document.querySelector(selector)?.innerText.includes('algunas campañas'), {}, metaPanel);
    check('the Meta clinic shows explicitly that only some campaigns can send', await page.$eval(metaPanel, row => {
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
      return row.innerText.includes('Preparación parcial') && row.innerText.includes('Sede ficticia 82 (algunas campañas)');
    }));
    check('the confirmation keeps the authorized platforms and explains what remains', await page.$eval('.activation-review', card =>
      card.innerText.includes('Enviaremos las conversiones preparadas a Google Ads y Meta Ads.')
      && card.innerText.includes('Quedan conversiones de Meta por preparar en una clínica.')));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await capture('meta-parcial');

    previewMeta = false;
    const metaRow = 'campaign-signal-review .signal-account[data-provider="meta_ads"]';
    const openPixels = async () => {
      await page.goto(origin + route + '?configurar=1&paso=preparar', { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(selector => document.querySelector(selector)?.innerText.trim() === 'Ver píxeles', {}, metaRow + ' button');
      await page.locator(metaRow + ' button').setTimeout(10000).click();
      await page.waitForSelector('mat-dialog-container .meta-signal-selection', { visible: true });
      await page.waitForSelector('mat-dialog-container.mdc-dialog--open:not(.mdc-dialog--opening)');
    };
    catalogueScenario = { datasets: [{ id: '31', name: 'Píxel web A' }, { id: '32', name: 'Otro píxel' }], clinic_pixels: [
      { clinic_id: clinics[0], clinic_name: 'Sede ficticia A', dataset_id: '31', status: 'configured' },
      { clinic_id: clinics[1], clinic_name: 'Sede ficticia B', dataset_id: null, status: 'pixel_required' },
    ] };
    await openPixels();
    const dialog = 'mat-dialog-container';
    check('the shared catalogue presents the confirmed pixel and the unconfirmed clinic in separate rows',
      await page.$$eval('[data-qa="meta-clinic-pixel"]', rows => rows.length === 2
        && rows.every(row => getComputedStyle(row).display === 'grid')
        && rows[0].innerText.includes('Píxel web A') && rows[0].innerText.includes('Píxel configurado')
        && rows[1].innerText.includes('Píxel por confirmar') && !rows[1].innerText.includes('Otro píxel')));
    check('checking the catalogue points to Meta and keeps other pixels collapsed', await page.$eval(dialog, panel =>
      panel.querySelector('[data-qa="meta-events-manager"]').href === 'https://business.facebook.com/events_manager2/list'
      && panel.querySelector('details').open === false && !panel.querySelector('button.mat-primary')));
    await capture('pixeles-por-clinica');
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog, { hidden: true });
    catalogueScenario = { datasets: [], capi_access: { status: 'checked', targets: [
      { clinic_id: clinics[0], clinic_name: 'Sede ficticia A', dataset_id: '31', verified: true, eligible_events: [] },
      { clinic_id: clinics[1], clinic_name: 'Sede ficticia B', dataset_id: '32', verified: false, check_issue: 'access_required' },
    ] } };
    await openPixels();
    check('the permissions receipt distinguishes an already checked clinic from a pending sender', await page.$eval(dialog, panel =>
      panel.innerText.includes('Píxel comprobado') && panel.innerText.includes('Permiso de envío pendiente')
      && panel.querySelector('[data-qa="meta-eligible-events"]')?.innerText.includes('Sin conversiones disponibles')
      && panel.innerText.includes('quien administra el píxel')
      && panel.innerText.includes('Puedes seguir recibiendo contactos de los anuncios en Interesados')
      && !panel.querySelector('button.mat-primary')));
    check('viewing both cases performs no pixel mutations', attemptedPixelWrites === 0);
    await capture('permiso-envio-meta');
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog, { hidden: true });

    pixelSelectionScenario = true;
    catalogueScenario = { datasets: [], account_pixels: [
      { id: '31', name: 'Píxel Sede A' }, { id: '32', name: 'Píxel Sede B' }, { id: '33', name: 'Píxel antiguo' },
    ], selectable_clinic_ids: [clinics[1]], capi_access: { status: 'checked', targets: [
      { clinic_id: clinics[0], clinic_name: 'Sede ficticia A', dataset_id: '31', verified: true, eligible_events: [] },
      { clinic_id: clinics[1], clinic_name: 'Sede ficticia B', dataset_id: null, verified: false, check_issue: 'pixel_required' },
    ] } };
    await openPixels();
    const savePixel = '[data-qa="meta-save-clinic-pixel"]';
    await page.waitForSelector(savePixel, { visible: true });
    check('only the unresolved clinic can choose a pixel, and saving requires a selection', await page.$eval(dialog, panel => {
      const chooser = panel.querySelector('mat-select[aria-label="Píxel de Sede ficticia B"]');
      return !!chooser && panel.querySelectorAll('mat-select').length === 1
        && panel.querySelector('[data-qa="meta-save-clinic-pixel"]').disabled
        && !panel.querySelector('mat-dialog-actions .mat-primary');
    }));
    await capture('elegir-pixel-meta');
    await page.locator(dialog + ' mat-select').click();
    check('the selector excludes the pixel already linked to the other clinic', await page.$$eval('mat-option', rows =>
      rows.length === 2 && rows.every(row => !row.innerText.includes('Sede A'))));
    await page.locator('mat-option::-p-text(Píxel Sede B)').click();
    await page.locator(savePixel).click();
    await page.waitForFunction(() => document.querySelector('mat-snack-bar-container')?.innerText.includes('Píxel guardado'));
    await page.waitForFunction(selector => document.querySelector(selector)?.innerText.includes('Píxel Sede B'), {}, dialog);
    check('saving keeps the clinic visible and links straight to its pending permission', await page.$eval(dialog, panel =>
      panel.innerText.includes('Permiso de envío pendiente')
      && !panel.querySelector('mat-select')
      && panel.querySelector('.clinic-pixel-link')?.href === 'https://business.facebook.com/events_manager2/list/dataset/32/settings'));
    check('one explicit confirmation sends one clinic-specific request', attemptedPixelWrites === 1);
    await capture('pixel-meta-guardado');
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog, { hidden: true });
    pixelSelectionScenario = false;
    whatsappScenario = true;
    await page.goto(origin + route + '?configurar=1&paso=preparar', { waitUntil: 'domcontentloaded' });
    const whatsappAction = 'button::-p-text(Activar captación por WhatsApp)';
    await page.waitForSelector(whatsappAction);
    await page.$eval(whatsappAction, button => {
      button.closest('.reception-campaigns').open = true;
      button.closest('.preparation-campaign').open = true;
      button.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    check('the WhatsApp landing gives the exact next action before activation', await page.$eval(whatsappAction, button => {
      const state = button.closest('.preparation-campaign').querySelector('.landing-checks');
      return state.innerText.includes('Falta activar la captación por WhatsApp')
        && !state.innerText.includes('Esperando un contacto') && !state.querySelector('.landing-verified');
    }));
    await capture('captacion-whatsapp');
    await page.locator(whatsappAction).click();
    await page.waitForSelector(dialog, { visible: true });
    check('the confirmation explains that WhatsApp capture applies to the whole selected clinic',
      await page.$eval(dialog, panel => panel.innerText.includes('Sede ficticia 82')
        && panel.innerText.includes('conversaciones que empiecen fuera del anuncio')));
    await page.keyboard.press('Escape');
    await page.waitForSelector(dialog, { hidden: true });
    check('dismissing the dialog makes no change to lead capture', whatsappWrites.length === 0);
    await page.locator(whatsappAction).click();
    await page.waitForSelector(`${dialog}.mdc-dialog--open:not(.mdc-dialog--opening)`, { visible: true });
    await capture('confirmar-captacion-whatsapp');
    await page.locator(`${dialog} button::-p-text(Activar captación)`).click();
    await page.waitForSelector(whatsappAction, { hidden: true });
    await page.waitForFunction(() => [...document.querySelectorAll('.preparation-campaign')].some(row =>
      row.textContent.includes('Sede ficticia 82') && row.querySelector('.landing-checks')?.textContent.includes('Esperando un contacto')));
    check('an explicit confirmation enables WhatsApp for only the assigned clinic', whatsappWrites.length === 1
      && Object.keys(whatsappWrites[0]).length === 1 && whatsappWrites[0].active === true);
    assert.deepEqual(result.errors, []);
  } catch (error) {
    result.errors.push(error.message);
    if (page) await page.screenshot({ path: path.join(artifacts, 'fallo.png') }).catch(() => undefined);
    throw error;
  } finally {
    if (context) await context.close();
    browser.disconnect();
    fs.writeFileSync(path.join(artifacts, 'chromium.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  }
}

run(JSON.parse(fs.readFileSync(0, 'utf8'))).catch(error => { console.error(error.stack); process.exitCode = 1; });

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const {test} = require('node:test');
const {JSDOM} = require('jsdom');

const root = resolve(__dirname, '../../Aegis.Studio.PublicSite/public');
const source = file => readFileSync(join(root, file), 'utf8');
const portrait = {
  id:'portrait', name:'Family portrait', active:true, locations:['BK'],
  durationMinutes:45, priceMinor:1200000, effectivePriceMinor:1000000, depositMinor:300000, currency:'JMD',
  promotion:{
    headline:'Make a family memory',
    image:{url:'/promotion/cover', altText:'Family portrait at the studio'},
    samples:[{url:'/promotion/sample', thumbnailUrl:'/promotion/thumbnail'}],
    audio:{url:'/promotion/jingle'}, audioTranscript:'Make a family memory at Bryan’s.'
  }
};
const wedding = {...portrait, id:'wedding', name:'Wedding portraits', locations:['BE'], promotion:null};
const locations = [{code:'BK', name:'Kings Plaza'}, {code:'BE', name:'East Queen Street'}];
const slot = {id:'morning', startsAt:'2099-04-03T14:00:00Z', endsAt:'2099-04-03T14:45:00Z'};

async function waitFor(check) {
  for (let attempts=0; attempts<30; attempts++) {
    if (check()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('The booking page did not reach the expected state');
}

async function setup(t, sessionTypes) {
  const dom = new JSDOM(source('index.html'), {
    url:'https://booking.test/#booking', runScripts:'outside-only'
  });
  const {window} = dom;
  t.after(() => window.close());
  const requests = [];
  const respond = body => ({ok:true, headers:{get:() => 'application/json'}, json:async () => body});
  window.fetch = async (path, options={}) => {
    if (path === '/api/intake-session') return respond({csrf:'test-csrf'});
    if (path === '/api/session') return respond({user:null});
    if (path === '/api/auth/providers') return respond({providers:[]});
    if (path === '/api/v1/booking/catalog') return respond({revision:9, sessionTypes, locations});
    if (path.startsWith('/api/v1/booking/availability?')) {
      const query = new URL(path, 'https://booking.test').searchParams;
      return new Promise(resolve => requests.push({query, reply:() => resolve(respond({catalogRevision:9, slots:[slot]}))}));
    }
    if (path === '/api/bookings') {
      requests.push(JSON.parse(options.body));
      return respond({intakeReference:'TEST-1'});
    }
    throw new Error('Unexpected fixture request '+path);
  };
  for (const file of ['roster-editor.js', 'booking-session-card.js']) window.eval(source(file));
  await window.eval('(async()=>{'+source('app.js')+'})()');
  const document = window.document;
  const form = document.getElementById('booking-form');
  const change = (control, value) => {
    control.value = value;
    control.dispatchEvent(new window.Event('change', {bubbles:true}));
  };
  const submit = () => form.dispatchEvent(new window.Event('submit', {bubbles:true, cancelable:true}));
  return {document, form, change, requests, submit};
}

test('selects published promotion cards and submits the chosen service, location and slot', async t => {
  const {document, form, change, requests, submit} = await setup(t, [portrait, wedding, {...wedding, id:'inactive', active:false}]);
  const {locationCode, bookingDate, slotId} = form.elements;
  const buttons = [...document.querySelectorAll('.booking-card-action')];
  assert.equal(buttons.length, 2);
  assert.equal(form.elements.sessionTypeId, undefined);
  assert.equal(locationCode.labels[0].hidden, true);
  const card = buttons[0].closest('article');
  assert.equal(card.querySelector('h3').textContent, portrait.promotion.headline);
  assert.equal(card.querySelector('.booking-card-cover').getAttribute('src'), '/promotion/cover');
  assert.equal(card.querySelector('.booking-card-samples img').getAttribute('src'), '/promotion/thumbnail');
  assert.match(card.querySelector('.booking-card-price').textContent, /12,000.*10,000.*Deposit.*3,000/);
  const audio = card.querySelector('audio');
  assert.equal(audio.getAttribute('src'), '/promotion/jingle');
  assert.equal(audio.controls, true);
  assert.equal(audio.autoplay, false);
  assert.match(card.querySelector('details').textContent, /Make a family memory at Bryan’s/);

  buttons[0].click();
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'true');
  assert.equal(document.activeElement, locationCode);
  assert.deepEqual([...locationCode.options].map(option => option.value), ['', 'BK']);
  assert.equal(bookingDate.labels[0].hidden, true);
  change(locationCode, 'BK');
  assert.equal(bookingDate.labels[0].hidden, false);
  change(bookingDate, '2099-04-03');
  assert.equal(requests[0].query.get('sessionTypeId'), 'portrait');

  buttons[1].click();
  assert.deepEqual([...locationCode.options].map(option => option.value), ['', 'BE']);
  assert.equal(locationCode.value, '');
  assert.equal(bookingDate.value, '');
  requests[0].reply();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(slotId.labels[0].hidden, true);

  change(locationCode, 'BE');
  change(bookingDate, '2099-04-03');
  assert.deepEqual(Object.fromEntries(requests[1].query), {
    from:'2099-04-03', to:'2099-04-03', locationCode:'BE', sessionTypeId:'wedding'
  });
  requests[1].reply();
  await waitFor(() => !slotId.disabled);
  assert.match(slotId.options[1].text, /9:00/);
  change(slotId, slot.id);
  form.elements.clientName.value = 'Test Customer';
  form.elements.clientEmail.value = 'test@example.invalid';
  submit();
  await waitFor(() => document.getElementById('booking-result').textContent.includes('TEST-1'));
  const sent = requests[2];
  assert.deepEqual([sent.sessionTypeId, sent.locationCode, sent.slotId, sent.catalogRevision, sent.expectedPriceMinor],
    ['wedding', 'BE', 'morning', 9, 1000000]);
});

test('an empty publication keeps the inquiry path open', async t => {
  const {document, form, requests, submit} = await setup(t, []);
  assert.equal(document.getElementById('booking-cards').hidden, true);
  assert.equal(document.getElementById('booking-schedule').hidden, true);
  assert.match(document.getElementById('booking-catalog-note').textContent, /send an inquiry/);
  assert.equal(form.elements.intakeKind.value, 'Inquiry');
  assert.equal(form.elements.clientEmail.required, false);
  form.elements.clientName.value = 'Test Customer';
  submit();
  await waitFor(() => document.getElementById('booking-result').textContent.includes('TEST-1'));
  assert.deepEqual([requests[0].kind, requests[0].sessionTypeId, requests[0].locationCode, requests[0].slotId],
    ['Inquiry', '', '', '']);
  assert.equal('expectedPriceMinor' in requests[0], false);
});

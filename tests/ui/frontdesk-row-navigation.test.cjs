const {test}=require('node:test'),assert=require('node:assert/strict'),setup=require('./frontdesk-reception-fixture.cjs');
test('appointment selection updates customer workspace and preserves explicit job navigation',async t=>{const {w,fixture,render,settle}=setup(t);await render();await settle();assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,4);const row=w.document.querySelector('[data-fd-row-open="booking-arrived"]');row.click();await settle();assert.match(w.document.querySelector('.fd-selected-request').textContent,/Marcus Brown/);assert.equal(fixture.actions.length,0);w.document.querySelector('[data-fd-open-selected]').click();await settle();assert.equal(fixture.actions[0][1],'workspaces');assert.equal(fixture.actions[0][2].jobId,'arrived');});
test('customer financials and workflow details use the selected job and do not invent missing amounts',async t=>{const {w,render,settle}=setup(t);await render();await settle();const detail=w.document.querySelector('.fd-selected-request');assert.match(detail.textContent,/Total charges.*\$10,000\.00.*Paid.*\$2,000\.00.*Outstanding balance.*\$8,000\.00/s);assert.match(detail.textContent,/Lisa Brown/);assert.match(detail.textContent,/Daniel/);w.document.querySelector('[data-fd-session-plan]').click();});
test('search keeps focus and filters reference, name and phone across appointment data',async t=>{const {w,render}=setup(t);await render();const input=w.document.querySelector('#frontDeskSearch');input.focus();input.value='2026-BR-000001';input.dispatchEvent(new w.Event('input'));assert.equal(w.document.activeElement,input);assert.equal(w.document.querySelectorAll('[data-fd-row-open]').length,1);assert.match(w.document.querySelector('.fd-appointment-scroll').textContent,/Marcus Brown/);});
test('late selected-job responses cannot replace a newer customer selection',async t=>{const {w,fixture,render,settle}=setup(t);let release;const pending=new Promise(resolve=>release=resolve);fixture.custom=async url=>{if(url==='/api/jobs/expected'){await pending;return fixture.jobs[0];}};await render();w.document.querySelector('[data-fd-row-open="booking-arrived"]').click();await settle();release();await settle();assert.match(w.document.querySelector('.fd-selected-request h2').textContent,/Marcus Brown/);});

test('unknown charges and published zero-price sessions are distinct',async t=>{
 const {w,fixture,render,settle}=setup(t);
 delete fixture.requests[0].request.priceSnapshot;
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 const charge=()=>[...w.document.querySelectorAll('.fd-selected-request dt')].find(term=>term.textContent==='Total charges').nextElementSibling.textContent;
 assert.equal(charge(),'Unavailable');
 fixture.requests[0].recordedDeposit=0;
 fixture.requests[0].request.priceSnapshot={priceMinor:0};
 w.fdTest.clearDetails();
 await render();
 w.document.querySelector('[data-fd-row-open="booking-expected"]').click();
 await settle();
 assert.match(charge(),/\$0\.00/);
});

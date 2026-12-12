const {test}=require('node:test');
const assert=require('node:assert/strict');
const {JSDOM}=require('jsdom');
const {crewPayload}=require('../../Aegis.Studio.Web/wwwroot/connected-workflow.js');

test('full attendance inherits changed session times and leaves unscheduled crew unset',t=>{
 const dom=new JSDOM(`<form><input name="start"><input name="end">
  <div data-crew-row><select name="photographer"><option>Michael</option></select>
  <input name="role"><input name="notes"><input type="checkbox" name="fullSession" checked>
  <input name="attendanceStart" value="2026-12-13T04:43"><input name="attendanceEnd" value="2026-12-14T04:43"></div></form>`);
 t.after(()=>dom.window.close());
 const form=dom.window.document.forms[0],fields=form.elements;
 const range=()=>{const {start,end}=crewPayload(form)[0];return [start,end];};
 assert.deepEqual(range(),[null,null]);
 fields.start.value='2026-12-13T05:00';
 assert.throws(range,/session end/);
 fields.end.value='2026-12-13T08:01';
 assert.deepEqual(range(),[null,null]);
 fields.fullSession.checked=false;
 assert.throws(range,/Michael/);
 fields.attendanceStart.value=fields.start.value;
 fields.attendanceEnd.value=fields.end.value;
 assert.deepEqual(range(),[fields.start,fields.end].map(x=>new Date(x.value).toISOString()));
 fields.attendanceEnd.value=fields.start.value;
 assert.throws(range,/Michael/);
});

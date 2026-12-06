const {test}=require('node:test');
const assert=require('node:assert/strict');
const email=require('../../Aegis.Studio.Web/wwwroot/studio-email-body.js');
const notice='Notice of Confidentiality: The information contained in this communication is intended solely for the recipient.';
const header='On Wed, Oct 21, 2026, 08:53 Weddings Workspace <weddings@studio.test> wrote:';
test('flattened Gmail reply collapses nested history and repeated notices',()=>{
 const original="Check if this is reply 2  "+header+' Old message  '+notice+' '+notice;
 const result=email.split(original);assert.equal(result.body,'Check if this is reply 2');assert.equal(result.original,original);assert.equal(result.collapsed,true);
});
test('wrapped Gmail headers and quote-only mail',()=>{
 assert.equal(email.split('Well let’s see\nOn Wed, Oct 21, 2026,\n08:48 Weddings <weddings@studio.test>\nwrote:\nOld text').body,'Well let’s see');
 assert.equal(email.split(header+'\nOld text').body,'');
 assert.match(email.render({externalMessageId:'id',body:header+'\nOld text'}),/No new reply text/);
});
test('original disclaimer is collapsed without removing authored text',()=>{
 assert.equal(email.split('Did you see this? '+notice).body,'Did you see this?');
});
test('inline answers remain visible between explicit quoted lines',()=>{
 const result=email.split(header+'\n> Can we book Friday?\nYes, Friday works.\n> How many?\nSix people.');
 assert.equal(result.body,'Yes, Friday works.\nSix people.');
});
test('Outlook headers collapse while an ordinary From label stays visible',()=>{
 assert.equal(email.split('Confirmed\nFrom: Client <client@example.test>\nSent: Tuesday\nTo: Studio\nSubject: Booking\nOld text').body,'Confirmed');
 assert.equal(email.split('From: our discussion\nPlease book Friday.').collapsed,false);
});
test('unknown and substantive text stays visible',()=>{
 const value='Thanks\nPlease book Friday.\nOn arrival we will discuss what she wrote: a note.';
 assert.equal(email.split(value).body,value);assert.equal(email.split(value).collapsed,false);
});
test('signature and internal message handling',()=>{
 assert.equal(email.split('Confirmed\nKind regards,\nJane Smith').body,'Confirmed');
 const text='Internal note\n--\nDo not discard';
 assert.equal(email.parts({body:text}).body,text);assert.equal(email.parts({body:text}).collapsed,false);
});
test('original and displayed content are escaped, details closed by default',()=>{
 const html=email.render({externalMessageId:'id',body:'<img src=x onerror=alert(1)>  '+header+' <script>bad()</script>'});
 assert.ok(!html.includes('<img'));assert.ok(!html.includes('<script>'));assert.ok(!/<details[^>]*\bopen\b/.test(html));
 assert.match(html,/Show quoted text and signature/);
});

test('flattened Facebook notifications show concise labels with original destinations',()=>{
 const home='https://www.facebook.com/nd/?lloc=f_logo_in_email&ref=one';
 const photo='https://www.facebook.com/nd/?person%2Fposts%2F123&lloc=new_view';
 const feedback='https://www.facebook.com/email_notification_feedback/?is_useful=1';
 const html=email.renderLinks([
  '[https://static.xx.fbcdn.net/logo.png] <'+home+'>',
  '[https://static.xx.fbcdn.net/rsrc.php/reactions.png] People reacted to this.',
  '<'+photo+'>','<'+photo+'>','View photo',
  'Was this email:Useful<'+feedback+'>.',
  'Sent to team@example.test<mailto:team@example.test>.',
  '[https://www.facebook.com/email_open_log_pic.php?mid=123]'
 ].join('\n'));
 const {JSDOM}=require('jsdom');
 const {window}=new JSDOM(html);
 const links=[...window.document.querySelectorAll('a')];
 assert.deepEqual(links.map(link=>[link.textContent,link.getAttribute('href')]),[
  ['Facebook',home],['View photo',photo],['Useful',feedback],['team@example.test','mailto:team@example.test']
 ]);
 assert.match(window.document.body.textContent,/People reacted to this/);
 assert.match(window.document.body.textContent,/Was this email:Useful\./);
 assert.doesNotMatch(window.document.body.textContent,/https:\/\/|mid=|View photo\s+View photo/);
 assert.ok(links.every(link=>link.target==='_blank'&&link.rel==='noopener noreferrer'));
 assert.equal(window.document.querySelector('img'),null);
 window.close();
});

test('message links preserve authored labels, punctuation, and escaped text',()=>{
 const html=email.render({body:'@staff [Booking details](https://example.test/book?q=1&ref=2). See (https://example.org/guide_(notes)). <script>bad()</script> [Do not open](javascript:alert(1))'},
  value=>value.replaceAll('<','&lt;').replaceAll('@staff','<span class="studio-mention">@staff</span>'));
 const {window}=new (require('jsdom').JSDOM)(html);
 assert.equal(window.document.querySelector('.studio-mention').textContent,'@staff');
 assert.equal(window.document.querySelector('script'),null);
 assert.deepEqual([...window.document.querySelectorAll('a')].map(link=>[link.textContent,link.getAttribute('href')]),[
  ['Booking details','https://example.test/book?q=1&ref=2'],
  ['example.org','https://example.org/guide_(notes)']
 ]);
 assert.match(window.document.body.textContent,/See \(example\.org\)\./);
 window.close();
});

test('angle links preserve adjacent captions and keep separate prose outside the anchor',()=>{
 const html=email.renderLinks('See <https://example.test/photo>.\nBooking details<https://example.test/book>');
 const {window}=new (require('jsdom').JSDOM)(html);
 assert.deepEqual([...window.document.querySelectorAll('a')].map(link=>link.textContent),['example.test','Booking details']);
 assert.match(window.document.body.textContent,/^See example\.test\./);
 window.close();
});

test('email signatures collapse without dropping instructions or altering internal notes',()=>{
 const body='Please confirm the date.\n\nThanks,\nJane Smith\nStudio Manager\nPhone: 876-555-0100';
 assert.equal(email.parts({channel:'Email',visibility:'External',body}).body,'Please confirm the date.');
 assert.equal(email.parts({channel:'Email',visibility:'Internal',body}).body,body);
 assert.equal(email.split('Friday works.\nSent from Mail for Windows').body,'Friday works.');
 const postscript='Thanks,\nJane Smith\nPhone: 876-555-0100\nP.S. Please send your availability.';
 assert.equal(email.split(postscript).body,postscript);
});

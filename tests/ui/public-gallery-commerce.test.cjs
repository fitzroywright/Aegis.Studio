const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {test} = require('node:test');
const {JSDOM} = require('jsdom');

const root = path.join(__dirname, '../../Aegis.Studio.PublicSite/public');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'gallery-commerce.js'), 'utf8');
const digital = {id:'digital',name:'Digital portrait',fulfillment:'Digital',unitTotal:300,sizes:[],finishes:[]};
const print = {id:'print',name:'Lustre portrait',fulfillment:'Studio',unitTotal:100,sizes:['8×10'],finishes:['Lustre']};
const price = {net:500,tax:60,total:560,currency:'JMD'};

function change(control,value) {
    control.value=value;
    control.dispatchEvent(new control.ownerDocument.defaultView.Event('change',{bubbles:true}));
}

async function waitFor(isReady) {
    for(let tries=0;tries<40;tries++){
        if(isReady())return;
        await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.fail('Gallery store did not render the expected state');
}

function fixture(t,url='https://gallery.test/#galleries') {
    const dom=new JSDOM(html,{url,runScripts:'outside-only'});
    t.after(()=>dom.window.close());
    const window=dom.window, document=window.document;
    window.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
    window.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');};
    window.eval(script);
    const record=(versionId,fileName)=>({item:{versionId,fileName},card:document.createElement('article')});
    return {window,document,record};
}

test('the private gallery cart combines digital and print and displays Studio totals',async t=>{
    const {window,document,record}=fixture(t);
    const available={enabled:true,products:[digital,print],eligibleVersions:['first','second'],orders:[]};
    let posted;
    const decorate=await window.StudioGalleryCommerce.mount({reference:'gallery-1',current:()=>true,
        request:async (path,options)=>{
            if(options){
                posted=JSON.parse(options.body);
                const order={id:posted.id,status:'Open',price,downloads:[],lines:posted.lines};
                available.orders=[order];return order;
            }
            return available;
        }
    });
    const one=record('first','Family.jpg'),two=record('second','Portrait.jpg'),outside=record('third','Other.jpg');
    [one,two,outside].forEach(decorate);
    assert.equal(outside.card.children.length,0);
    assert.match(one.card.querySelector('button').getAttribute('aria-label'),/Family.jpg/);
    const dialog=document.getElementById('gallery-buy-dialog'),editor=dialog.querySelector('form');
    one.card.querySelector('button').click();
    change(editor.elements.product,'digital');
    assert.ok(editor.elements.size.disabled);
    editor.requestSubmit();
    assert.equal(dialog.open,false);
    two.card.querySelector('button').click();
    change(editor.elements.product,'print');
    change(editor.elements.size,'8×10');
    change(editor.elements.finish,'Lustre');
    editor.elements.quantity.value='2';
    editor.requestSubmit();

    const delivery=document.getElementById('gallery-store-delivery');
    assert.equal(delivery.hidden,false);
    delivery.elements.contactName.value='Fixture Buyer';
    change(delivery.elements.pickup,'East Queen Street');
    document.getElementById('gallery-store-cart-form').requestSubmit();
    const review=document.getElementById('gallery-store-review');
    await waitFor(()=>!review.hidden);
    assert.deepEqual(posted.lines.map(({productId,quantity})=>[productId,quantity]),[['digital',1],['print',2]]);
    assert.equal(posted.lines[1].finish,'Lustre');
    assert.deepEqual(posted.delivery,{method:'Pickup',contactName:'Fixture Buyer',destination:'East Queen Street',telephone:''});
    assert.match(review.textContent,/Subtotal/);
    assert.match(review.textContent,/560/);
});

test('paid order lists single and ZIP links even when the store is closed',async t=>{
    const {window,document,record}=fixture(t);
    const decorate=await window.StudioGalleryCommerce.mount({reference:'gallery-1',current:()=>true,
        request:async()=>({enabled:false,products:[],eligibleVersions:[],orders:[{
            id:'order-1',status:'Paid',receipt:'G-TEST',price,downloads:['first','second'],
            fulfillment:'ReadyForPickup',lines:[{versionId:'first',fileName:'Family.jpg'},{versionId:'second',fileName:'Portrait.jpg'}]
        }]})
    });
    const item=record('first','Family.jpg');
    decorate(item);
    assert.equal(item.card.children.length,0);
    const orders=document.getElementById('gallery-store-orders');
    assert.match(orders.textContent,/G-TEST/);
    assert.match(orders.textContent,/Ready for pickup/);
    assert.deepEqual([...orders.querySelectorAll('a')].map(link=>link.getAttribute('href')),[
        '/api/galleries/gallery-1/store/orders/order-1/download',
        '/api/galleries/gallery-1/store/orders/order-1/download?version=first',
        '/api/galleries/gallery-1/store/orders/order-1/download?version=second'
    ]);
});

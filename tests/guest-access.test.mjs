import {test,before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createLocalDatabase,demoGateway} from '../scripts/dev-support.mjs';
import {createApp,validateOwnerBooking} from '../server/core.mjs';

let s,app,day;
const date=n=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
const origin='http://localhost',owner='ch_access=local-demo';
const policy='Test cancellation terms agreed upon when booking with the property.';
const settings={booking_open:true,deposit_percent:50,cancellation_policy:policy,policy_reviewed:true,room_only_percent:15,
 room_types:[{id:'deluxe',rate_paise:350000,max_guests:3},{id:'premium',rate_paise:390000,max_guests:4}]};
async function post(path,body={},cookie='',server=app,status=200){
 const r=await server(new Request(origin+'/api/'+path,{method:'POST',body:JSON.stringify(body),
  headers:{cookie,origin,'content-type':'application/json'}}),{ip:'127.0.0.1'});
 const data=await r.json();
 assert.equal(r.status,status,JSON.stringify(data));assert.equal(r.headers.get('cache-control'),'no-store');
 const set=r.headers.get('set-cookie');
 return {...data,set,cookie:set?.split(';')[0]};
}
const manage=(b,action='show')=>post('admin/guest-access',{id:b.id,action},owner);
const add=(extra={})=>s.ownerRpc(validateOwnerBooking({guest_name:'TEST GUEST',room_ids:['D1'],source:'Direct',
 check_in:date(1),check_out:date(3),request_key:randomUUID(),guest_note:'Private test note',...extra}));
const website=(extra={})=>({quantity:2,guests:3,check_in:date(1),check_out:date(3),room_type:'deluxe',
 guest_name:'Test Guest',email:'example@example.com',phone:'+919000000000',accept_terms:true,accepted_policy:policy,
 request_key:randomUUID(),token:'d'.repeat(64),rate_plan:'ep',expected_total:1275000,expected_deposit:637500,...extra});
before(async()=>{
 s=await createLocalDatabase();
 app=createApp({},{...s,demo:true,gateway:demoGateway(s.db)});
 day=(await s.db.query("select (now() at time zone 'Asia/Kolkata')::date::text d")).rows[0].d;
 await s.db.exec('alter role service_role bypassrls');
 await s.rpc('admin_inventory',{room_ids:['D1','D2','D3','D4','D5','P1'],start:day,end:date(10),is_open:true,note:''});
 await s.rpc('admin_rates',{room_type:'deluxe',start:date(2),end:date(2),rate_paise:400000,reset:false});
});
beforeEach(async()=>{
 await s.db.exec('reset role;truncate ch_bookings,ch_rate_limits cascade;set role service_role');
 await s.rpc('admin_settings',settings);
});
after(()=>s.db.close());

test('room only: two rooms across seasonal prices, advance, gateway and private login agree',async()=>{
 const payload=website();
 const {rooms}=await post('availability',payload);
 assert.deepEqual(rooms.map(r=>[r.total_paise,r.room_only.total_paise]),[[1500000,1275000],[1560000,1326000]]);
 const quote=await post('admin/room-only-quote',{...payload,room_ids:['D1','P1']},owner);
 assert.equal(quote.total_paise,1300500);
 const held=await post('checkout',payload);
 const auth={id:held.booking.id,token:payload.token};
 assert.match(held.set,/HttpOnly; SameSite=Strict; Max-Age=1800/);
 assert.equal((await post('status',{id:auth.id},held.cookie)).booking.status,'held');
 await post('status',{id:auth.id},'',app,404);
 assert.equal(held.booking.meal_plan,'ep');assert.equal(held.booking.deposit_paise,637500);
 assert.deepEqual(held.booking.nightly_rates.map(n=>n.rate_paise),[297500,340000]);
 assert.equal((await post('guest/confirmation',auth)).code,null);
 const {booking}=await post('verify',{...auth,razorpay_order_id:held.order_id,razorpay_payment_id:'pay_demo_'+auth.id});
 assert.equal(booking.status,'confirmed');assert.equal(booking.balance_paise,637500);
 assert.equal((await post('guest/confirmation',{...auth,token:'a'.repeat(64)})).code,null);
 const {reference,code}=await post('guest/confirmation',auth);
 assert.match(code,/^[A-Z2-9]{4}(-[A-Z2-9]{4}){2}$/);
 const guest=await post('guest/login',{reference,code:code.toLowerCase().replaceAll('-','')});
 assert.equal(guest.booking.meal_plan,'ep');assert.equal(guest.booking.transfers,false);
 assert.equal(guest.booking.payment.balance_paise,637500);assert.equal(guest.booking.policy,policy);
 assert.equal(guest.booking.deluxe,2);
 await manage(booking,'replace');
 await post('status',auth,held.cookie,app,404);
 await post('checkout',payload,'',app,409);
 assert.equal((await post('guest/confirmation',auth)).code,null);
 await post('guest/session',{},guest.cookie,app,401);
});
test('rate changes apply to new quotes only, do not reprice retries and reject stale totals or a different plan',async()=>{
 const p=website(),held=await post('checkout',p);
 await post('admin/settings',{...settings,room_only_percent:10},owner);
 const next=await post('availability',p);
 assert.equal(next.rooms[0].room_only.total_paise,1350000);
 assert.equal((await post('checkout',p)).booking.total_paise,held.booking.total_paise);
 await post('checkout',{...p,rate_plan:'cp'},'',app,409);
 await post('checkout',website(),'',app,409);
 await post('checkout',website({packed_breakfast:true}),'',app,400);
 await post('checkout',website({rate_plan:'special'}),'',app,400);
 await post('checkout',website({room_type:'group',quantity:6,group_package:true}),'',app,400);
 await post('admin/settings',{...settings,room_only_percent:100},owner,app,409);
 const cp=await post('checkout',website({rate_plan:'cp',expected_total:1500000,expected_deposit:750000,packed_breakfast:true}));
 assert.equal(cp.booking.meal_plan,'cp');assert.equal(cp.booking.total_paise,1500000);assert.equal(cp.booking.packed_breakfast,true);
});

test('a name-only reservation is isolated; a replaced code or logout ends access server-side',async()=>{
 const b=await add({sale_amount_paise:800000,advance_paise:200000});
 const other=await add({room_ids:['P1'],guest_name:'PRIVATE STAY'});
 await post('admin/guest-access',{id:b.id,action:'show'},'',app,401);
 const key=await manage(b),key2=await manage(other);
 const bad=await post('guest/login',{reference:key.reference,code:key2.code},'',app,401);
 const unknown=await post('guest/login',{reference:'CH-000000000000',code:key2.code},'',app,401);
 assert.equal(bad.error,unknown.error);assert.equal(bad.set,null);
 const {cookie,booking}=await post('guest/login',key);
 assert.equal(booking.payment.balance_paise,600000);
 assert.doesNotMatch(JSON.stringify(booking),/Private test|guest_note|token|email|phone|room_ids|kpi|commission|source|payment_id|generation|owner_entry/);
 assert.equal((await post('guest/session',{id:other.id},cookie)).booking.reference,key.reference);
 await post('admin/guest-access',{id:other.id,action:'show'},cookie,app,401);
 const newKey=await manage(b,'replace');assert.notEqual(newKey.code,key.code);
 await post('guest/session',{},cookie,app,401);
 await post('guest/login',key,'',app,401);
 const next=await post('guest/login',newKey);
 assert.match((await post('guest/logout',{},next.cookie)).set,/Max-Age=0/);
 await post('guest/session',{},next.cookie,app,401);
 const last=await post('guest/login',newKey);
 await manage(b,'disable');
 await post('guest/session',{},last.cookie,app,401);
 assert.equal((await manage(b)).code,null);
 await post('guest/login',newKey,'',app,401);
});
test('OTA amounts are hidden; a change of guest, session expiry or cancellation blocks access',async()=>{
 const b=await add({source:'Booking.com',sale_amount_paise:700000,advance_paise:500000,meal_plan:'cp'});
 const key=await manage(b),g=await post('guest/login',key);
 assert.equal(g.booking.payment,null);assert.equal(g.booking.policy,null);assert.equal(g.booking.transfers,false);
 await s.db.exec("update ch_guest_sessions set expires_at=now()-interval '1 min'");
 await post('guest/session',{},g.cookie,app,401);
 const next=await post('guest/login',key);
 await s.db.query("update ch_bookings set guest_name='DIFFERENT' where id=$1",[b.id]);
 await post('guest/session',{},next.cookie,app,401);
 await post('guest/login',key,'',app,401);
 const fresh=await manage(b,'replace'),session=await post('guest/login',fresh);
 await s.rpc('admin_cancel',{id:b.id});
 await post('guest/session',{},session.cookie,app,401);
 await post('guest/login',fresh,'',app,401);
 assert.equal((await manage(b)).code,null);
});
test('production: origin, secure guest cookie, persistent throttling and server-only tables',async()=>{
 const b=await add();
 const server=createApp({SITE_URL:origin,ADMIN_EMAIL:'owner@example.com',RATE_LIMIT_SECRET:'x'.repeat(48)},
 {...s,auth:async()=>({email:'owner@example.com',email_confirmed_at:'today'})});
 const key=await post('admin/guest-access',{id:b.id,action:'show'},'ch_access=owner',server);
 const foreign=await server(new Request(origin+'/api/guest/login',{method:'POST',headers:{origin:'https://foreign.example','content-type':'application/json'},body:JSON.stringify(key)}));
 assert.equal(foreign.status,403);
 const g=await post('guest/login',key,'',server);
 assert.match(g.set,/__Host-ch_guest=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=1200; Secure/);
 for(let i=0;i<11;i++)await post('guest/login',{reference:key.reference,code:'2222-2222-2222'},'',server,401);
 await post('guest/login',key,'',server,429);
 for(const role of ['anon','authenticated']){
  await s.db.exec('reset role;set role '+role);
  for(const query of ['select * from ch_guest_sessions','select * from ch_guest_passes',"select ch_guest_access('show','{}')"])
   await assert.rejects(s.db.query(query),/permission denied/);
 }
});

test('the original checkout proof expires and older guest passes stop after the checkout window',async()=>{
 const p=website(),held=await post('checkout',p);
 const id=held.booking.id;
 await post('verify',{id,razorpay_order_id:held.order_id,razorpay_payment_id:'pay_demo_'+id},held.cookie);
 const key=await post('guest/confirmation',{id},held.cookie);
 const user=await post('guest/login',key);
 await s.db.query("update ch_bookings set created_at=now()-interval '31 minutes' where id=$1",[id]);
 await post('status',{id},held.cookie,app,404);
 assert.equal((await post('guest/confirmation',{id},held.cookie)).code,null);
 assert.equal((await post('guest/session',{},user.cookie)).booking.reference,key.reference);
 await s.db.query("update ch_bookings set check_in=$2,check_out=$3 where id=$1",[id,date(-10),date(-8)]);
 await post('guest/session',{},user.cookie,app,401);
 await post('guest/login',key,'',app,401);
});
test('the room-only price rounds on each night before the room count and partial advance',async()=>{
 await s.rpc('admin_rates',{room_type:'premium',start:date(8),end:date(8),rate_paise:390010,reset:false});
 const q=await s.rpc('availability',{check_in:date(8),check_out:date(9),quantity:1,guests:2});
 const ep=q.rooms.find(r=>r.id==='premium').room_only;
 assert.equal(ep.total_paise,331509);assert.equal(ep.deposit_paise,165755);
});

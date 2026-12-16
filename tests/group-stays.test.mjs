import {before,beforeEach,after,test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createLocalDatabase,demoGateway} from '../scripts/dev-support.mjs';
import {createApp,validateOwnerBooking,validateGuest,hash,publicBooking} from '../server/core.mjs';
import {clock,stayLine,fullChangeover,groupBreakdown,groupNightly} from '../public/stay.js';

let s,db,day;
const rooms=['D1','D2','D3','D4','D5','P1'], policy='Test property cancellation and refund policy for a guest booking.';
const date=n=>new Date(Date.parse(day)+86400000*n).toISOString().slice(0,10);
const flexible={flexible_timing:true,check_in_time:'06:45',check_out_time:'15:30'};
const manual=(ids,a,z,extra={})=>({guest_name:'TEST STAY',source:'Direct',room_ids:ids,check_in:date(a),check_out:date(z),request_key:randomUUID(),...extra});
const stay=(guests=16)=>({group_package:true,guests,quantity:6,check_in:date(3),check_out:date(5)});
const guest=(extra={})=>({...stay(),id:randomUUID(),reference:'CH-'+randomUUID(),request_key:randomUUID(),room_type:'group',expected_total:9088000,
 expected_deposit:4544000,guest_name:'TEST GROUP',email:'test@example.com',phone:'+919999999999',accepted_policy:policy,accept_terms:true,token:'f'.repeat(64),token_hash:hash('f'.repeat(64)),...extra});
const book=(...args)=>s.ownerRpc(validateOwnerBooking(manual(...args)));
const read=b=>s.rpc('get_booking',{id:b.id});
before(async()=>{
 s=await createLocalDatabase();db=s.db;
 day=(await db.query("select (now() at time zone 'Asia/Kolkata')::date::text d")).rows[0].d;
 await db.exec('alter role service_role bypassrls');
 await s.rpc('admin_settings',{booking_open:true,deposit_percent:50,cancellation_policy:policy,policy_reviewed:true,room_types:[{id:'deluxe',rate_paise:320000,max_guests:3},{id:'premium',rate_paise:380000,max_guests:4}]});
});
beforeEach(async()=>{
 await db.exec('reset role;truncate ch_bookings,ch_rate_limits cascade');
 await s.rpc('admin_inventory',{room_ids:rooms,start:day,end:date(40),is_open:true,note:''});
});
after(()=>db.close());
test('one to sixteen people can hold all six rooms; the minimum charge is per night, not a guest minimum',async()=>{
 await db.exec('set role service_role');
 const quote=(await s.rpc('availability',stay(12))).rooms[0];
 assert.deepEqual([quote.total_paise,quote.deposit_paise,quote.available],[6816000,3408000,6]);
 assert.deepEqual([quote.min_guests,quote.max_guests,quote.minimum_nightly_paise],[1,16,3408000]);
 for(const [g,nightly] of [[1,3408000],[5,3408000],[11,3408000],[12,3408000],[13,3692000],[16,4544000]]){
  const q=(await s.rpc('availability',stay(g))).rooms[0];
  assert.equal(q.total_paise,nightly*2);assert.equal(q.deposit_paise,nightly);
  assert.equal(groupNightly(g),nightly);
  assert.deepEqual(q.nightly_rates.map(n=>[n.guests,n.total_paise]),[[g,nightly],[g,nightly]]);
 }
 assert.match(groupBreakdown(5,2),/5 guests.*34,080.*minimum.*2 nights/);
 await assert.rejects(()=>s.rpc('hold',guest({guests:5,expected_total:2840000,expected_deposit:1420000})),{code:'QUOTE_CHANGED'});
 for(const g of [0,17]){
  await assert.rejects(()=>s.rpc('availability',stay(g)),{code:'GROUP_SIZE'});
  await assert.rejects(()=>s.rpc('hold',guest({guests:g})),{code:'GROUP_SIZE'});
  assert.throws(()=>validateGuest(guest({guests:g})));
 }
 await assert.rejects(()=>s.rpc('hold',guest({quantity:5})),{code:'GROUP_SIZE'});
 await assert.rejects(()=>s.rpc('hold',guest({expected_total:284000})),{code:'QUOTE_CHANGED'});
 const body=guest({...flexible}),b=await s.rpc('hold',body);
 assert.equal((await s.rpc('hold',body)).id,b.id);
 assert.equal(b.room_ids.length,6);assert.equal(b.total_paise,9088000);
 assert.equal(b.meal_plan,'package');assert.match(b.meal_plan_note,/breakfast, lunch, dinner, pickup and drop/i);
 assert.equal(b.stay_schedule.arrival,'06:45');assert.equal(b.stay_schedule.departure,'15:30');
 const ordinary=await s.rpc('availability',{...stay(1),group_package:false,quantity:1});
 assert.ok(ordinary.rooms.every(x=>x.available===0));
 await assert.rejects(()=>s.rpc('hold',guest()),{code:'NO_AVAILABILITY'});
 await s.rpc('attach_order',{id:b.id,order_id:'order_group'});
 const checked=await s.rpc('captured',{order_id:'order_group',payment_id:'pay_group',currency:'INR',amount:b.deposit_paise});
 assert.equal(checked.status,'confirmed');assert.equal(publicBooking(checked).balance_paise,4544000);
 assert.equal((await s.financeRpc('website_report')).rows[0].stay_schedule.departure,'15:30');
});
test('closed nights prevent a whole-house sale, and expired holds cannot displace a new guest',async()=>{
 await s.rpc('admin_inventory',{room_ids:['P1'],start:date(4),end:date(4),is_open:false,note:''});
 assert.equal((await s.rpc('availability',stay())).rooms[0].available,0);
 await assert.rejects(()=>s.rpc('hold',guest()),{code:'NO_AVAILABILITY'});
 await s.rpc('admin_inventory',{room_ids:['P1'],start:date(4),end:date(4),is_open:true,note:''});
 const b=await s.rpc('hold',guest());await s.rpc('attach_order',{id:b.id,order_id:'late'});
 await db.query("update ch_bookings set expires_at=now()-interval '1 second' where id=$1",[b.id]);
 await book(['P1'],4,5);
 assert.equal((await s.rpc('captured',{order_id:'late',payment_id:'late_pay',currency:'INR',amount:b.deposit_paise})).status,'payment_review');
});
test('full house including stayovers enforces checkout, clears on cancellation and keeps flexible preferences',async()=>{
 const out=await book(['D1'],1,3,flexible);
 await book(rooms.slice(1),2,5);
 await assert.rejects(()=>book(['D1'],3,4,flexible),{code:'STAY_EARLY_BLOCKED'});
 const sameDay=await book(['D1'],3,4);
 assert.equal(sameDay.stay_schedule.arrival,'12:00');assert.equal(sameDay.stay_schedule.departure,'10:00');
 const revised=await read(out);
 assert.equal(revised.stay_schedule.full_house,true);assert.equal(revised.stay_schedule.departure,'10:00');
 assert.match(stayLine(revised),/Mandatory checkout by 10:00 am/);
 const dashboard=await s.ownerDashboard(day);
 assert.equal(dashboard.bookings.find(b=>b.id===out.id).stay_schedule.mandatory_checkout,true);
 await s.rpc('admin_cancel',{id:sameDay.id});
 assert.equal((await read(out)).stay_schedule.departure,'15:30');
});
test('group rate in owner bookings changes with length and count and preserves advances within the package limits',async()=>{
 const req=manual(rooms,3,4,{guests:1,group_package:true,sale_amount_paise:1,advance_paise:1100000});
 const b=await s.ownerRpc(validateOwnerBooking(req));
 assert.equal(b.sale_amount_paise,3408000);
 assert.equal(b.guests,1);
 assert.equal((await s.financeRpc('booking',{id:b.id})).booking.balance_paise,2308000);
 const small=await s.ownerRpc(validateOwnerBooking({...req,id:b.id,revision:b.owner_revision,guests:11}));
 assert.equal(small.guests,11);assert.equal(small.sale_amount_paise,3408000);
 assert.throws(()=>validateOwnerBooking({...req,advance_paise:3408001}));
 await assert.rejects(()=>db.query('update ch_bookings set guests=11,total_paise=3124000,sale_amount_paise=3124000 where id=$1',[b.id]),/GROUP_LOCKED/);
 const edited=await s.ownerRpc(validateOwnerBooking({...req,id:b.id,revision:small.owner_revision,guests:16,check_out:date(5)}));
 assert.equal(edited.total_paise,9088000);assert.equal(edited.sale_amount_paise,9088000);assert.equal(edited.offline_received_paise,1100000);
 await assert.rejects(()=>s.financeRpc('save_sale',{id:b.id,revision:edited.owner_revision,sale_amount_paise:1}),{code:'GROUP_LOCKED'});
 await assert.rejects(()=>book(['D1'],2,3,{...flexible,check_in_time:'12:00'}),{code:'STAY_LATE_BLOCKED'});
 assert.throws(()=>validateOwnerBooking({...req,guests:null}));
 assert.throws(()=>validateOwnerBooking({...req,guests:17}));
 assert.throws(()=>validateGuest(guest({...flexible,check_in_time:'24:00'})));
 assert.equal(clock('00:10:00'),'12:10 am');
});

test('guest checkout, gateway verification and status use prices and times from the reservation',async()=>{
 const site='http://localhost:9999';
 const app=createApp({},{...s,demo:true,gateway:demoGateway(db)});
 const call=async (path,body)=>{
  const r=await app(new Request(site+'/api/'+path,{method:'POST',headers:{origin:site,'content-type':'application/json'},body:JSON.stringify(body)}));
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));return data;
 };
 const params={...stay(1),check_out:date(4)};
 const [q]=(await call('availability',params)).rooms;
 const payload=guest({...params,packed_breakfast:true,expected_total:q.total_paise,expected_deposit:q.deposit_paise,...flexible});
 const checkout=await call('checkout',payload);
 assert.equal(checkout.booking.guests,1);assert.equal(checkout.booking.room_type,'group');assert.equal(checkout.booking.total_paise,3408000);
 const auth={id:checkout.booking.id,token:payload.token};
 const {booking}=await call('verify',{...auth,razorpay_order_id:checkout.order_id,razorpay_payment_id:'pay_demo_'+auth.id,razorpay_signature:'demo'});
 assert.equal(booking.guests,1);assert.equal(booking.paid_paise,1704000);assert.equal(booking.balance_paise,1704000);
 assert.equal((await s.financeRpc('website_report')).rows[0].guests,1);
 assert.equal(booking.packed_breakfast,true);assert.equal(booking.status,'confirmed');assert.equal(booking.stay_schedule.departure,'15:30');
 await book(rooms,4,5,{guests:16,group_package:true});
 const status=await call('status',auth);
 assert.equal(status.booking.stay_schedule.departure,'10:00');assert.equal(status.booking.stay_schedule.full_house,true);
 assert.equal(JSON.stringify(status).includes('TEST STAY'),false);
});
test('ordinary bookings keep standard defaults, support flexible times and avoid unnecessary back-to-back rooms',async()=>{
 const b=await book(['D1'],5,6);
 const details=await read(b);
 assert.equal(details.stay_schedule.arrival,'12:00');assert.equal(details.stay_schedule.departure,'10:00');
 const edited=await book(['D1'],5,6,{...flexible,id:b.id,revision:b.owner_revision});
 assert.equal(edited.stay_schedule.departure,'15:30');
 const normal={...stay(2),quantity:1,group_package:false,room_type:'deluxe'};
 const [q]=(await s.rpc('availability',normal)).rooms;
 assert.equal(q.limits.mandatory_checkout,false);
 const held=await s.rpc('hold',guest({...normal,...flexible,expected_total:q.total_paise,expected_deposit:q.deposit_paise}));
 assert.notEqual(held.room_ids[0],'D1');assert.equal(held.stay_schedule.departure,'15:30');
 const turn=await book(['P1'],3,5);
 const next=await book(['P1'],5,7);
 assert.equal((await read(turn)).stay_schedule.mandatory_checkout,true);
 assert.equal((await read(turn)).stay_schedule.full_house,false);
 assert.equal((await read(next)).stay_schedule.early_blocked,true);
 for(const role of ['anon','authenticated']){
  await db.exec('set role '+role);
  await assert.rejects(()=>db.query("select ch_stay_engine('admin_dashboard')"),/permission denied/);
  await assert.rejects(()=>db.query("select ch_stay_rows('[]')"),/permission denied/);
  await db.exec('reset role');
 }
});

test('long packages use the full rupee amount, and timing edits keep existing deposits',async()=>{
 const req=manual(rooms,2,32,{guests:16,group_package:true});
 const b=await s.ownerRpc(validateOwnerBooking(req));
 assert.equal(b.total_paise,136320000);
 assert.equal(b.deposit_paise,68160000);
 await db.exec("update ch_settings set deposit_percent=100 where id=1");
 const amended=await s.ownerRpc(validateOwnerBooking({...req,...flexible,id:b.id,revision:b.owner_revision}));
 assert.equal(amended.deposit_paise,b.deposit_paise);
 assert.equal(amended.stay_schedule.departure,'15:30');
});

test('ordinary website stays accept packed breakfast without changing the rate or forcing flexible times',async()=>{
 const stayInput={...stay(1),quantity:1,group_package:false,room_type:'premium'};
 const option=(await s.rpc('availability',stayInput)).rooms.find(r=>r.id==='premium');
 const payload=guest({...stayInput,expected_total:option.total_paise,expected_deposit:option.deposit_paise,packed_breakfast:true});
 const b=await s.rpc('hold',validateGuest(payload));
 assert.equal(b.packed_breakfast,true);assert.equal(b.flexible_timing,false);
 assert.equal(b.total_paise,option.total_paise);
 assert.equal(b.stay_schedule.arrival,'12:00');assert.equal(b.stay_schedule.departure,'10:00');
 assert.equal((await s.rpc('hold',validateGuest(payload))).id,b.id);
 assert.throws(()=>validateGuest({...payload,packed_breakfast:'true'}),/breakfast/);
 assert.throws(()=>validateOwnerBooking(manual(['P1'],1,2,{packed_breakfast:4})),/breakfast/);
});
test('six departures with six arrivals prompt extra cleaning; a stayover does not',async()=>{
 const out=await book(rooms,1,3,{guests:12,group_package:true,packed_breakfast:true});
 const inc=await book(rooms,3,4,{guests:14,group_package:true,flexible_timing:true,check_in_time:'13:00',check_out_time:'10:00'});
 const reservations=(await s.ownerDashboard(day)).bookings;
 assert.equal(fullChangeover(reservations,date(3)),true);
 assert.equal(fullChangeover([out],date(3),rooms.slice(0,5)),false);
 assert.equal((await read(inc)).stay_schedule.arrival,'13:00');
 assert.match(stayLine(await read(out)),/Packed breakfast requested/);
 const preserved=await book(rooms,1,3,{id:out.id,revision:out.owner_revision,guests:12,group_package:true});
 assert.equal(preserved.packed_breakfast,true);
 const cleared=await book(rooms,1,3,{id:out.id,revision:preserved.owner_revision,guests:12,group_package:true,packed_breakfast:false});
 assert.equal(cleared.packed_breakfast,false);
 assert.equal(cleared.total_paise,out.total_paise);
});
test('same-room time limits are exact; a different free room can still extend checkout',async()=>{
 const arrival=await book(['D1'],3,5);
 const offer=await book(['D2'],1,3,{...flexible,check_out_time:'14:15'});
 assert.equal(offer.stay_schedule.departure,'14:15');
 await assert.rejects(()=>book(['D1'],1,3,{...flexible,check_out_time:'10:01'}),{code:'STAY_LATE_BLOCKED'});
 const first=await book(['D1'],1,3,{...flexible,check_out_time:'10:00'});
 assert.equal(first.stay_schedule.mandatory_checkout,true);
 const edit={id:arrival.id,revision:arrival.owner_revision,...flexible,check_in_time:'11:59'};
 await assert.rejects(()=>book(['D1'],3,5,edit),{code:'STAY_EARLY_BLOCKED'});
 assert.equal((await book(['D1'],3,5,{...edit,check_in_time:'12:00'})).stay_schedule.arrival,'12:00');
});
test('upgrade preserves completed stays, current arrivals, custom times, cancelled stays and receipts',async()=>{
 const past=await book(['D1'],-3,-2);
 const current=await book(['D2'],-1,1);
 const next=await book(['D3'],3,4,{sale_amount_paise:460000,advance_paise:200000});
 const flex=await book(['D4'],3,4,flexible);
 const cancelled=await book(['D5'],3,4);await s.rpc('admin_cancel',{id:cancelled.id});
 await db.exec("update ch_bookings set check_in_time='11:00',check_out_time='08:00' where not flexible_timing");
 await db.exec(await readFile(new URL('../supabase/migrations/20261216133110_owner_breakfast_checkout.sql',import.meta.url),'utf8'));
 const times=async b=>{const saved=await read(b);return [saved.check_in_time,saved.check_out_time]};
 assert.deepEqual(await times(past),['11:00:00','08:00:00']);
 assert.deepEqual(await times(current),['11:00:00','10:00:00']);
 assert.deepEqual(await times(next),['12:00:00','10:00:00']);
 assert.deepEqual(await times(flex),['06:45:00','15:30:00']);
 assert.deepEqual(await times(cancelled),['11:00:00','08:00:00']);
 const f=await s.financeRpc('booking',{id:next.id});
 assert.equal(f.booking.balance_paise,260000);assert.equal(f.receipts[0].amount_paise,200000);
});

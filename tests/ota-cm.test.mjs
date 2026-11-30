import {test,before,beforeEach,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createECDH,randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createLocalDatabase} from '../scripts/dev-support.mjs';
import {createPushService} from '../server/push.mjs';
import {isOtaBookingSource,cmUpdatePending} from '../public/booking-tools.js';

const otaSources=['Booking.com','Agoda','Airbnb','Expedia','MMT/Goibibo','OTA'];
const migration=await readFile(new URL('../supabase/migrations/20261129150357_owner_ota_cm_exemption.sql',import.meta.url),'utf8');
const email='owner@example.com',user={email,email_confirmed_at:'2026-01-01'};
const env={ADMIN_EMAIL:email,SITE_URL:'https://book.example.com',RATE_LIMIT_SECRET:'local-ota-test',CONTEXT:'production'};
let s,db,day;
const date=n=>{const d=new Date(`${day}T12:00:00Z`);d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
const input=(source,extra={})=>({request_key:randomUUID(),guest_name:'SAMPLE OTA GUEST',source,room_ids:['D1'],check_in:date(1),check_out:date(3),sale_amount_paise:100000,advance_paise:20000,meal_plan:'cp',actor:email,...extra});
const raw=async id=>(await db.query('select * from ch_bookings where id=$1',[id])).rows[0];
const task=async id=>(await db.query('select * from ch_push_tasks where booking_id=$1',[id])).rows[0];
const edit=(b,extra={})=>s.ownerRpc({id:b.id,revision:b.owner_revision,guest_name:b.guest_name,source:b.source,room_ids:b.room_ids,check_in:b.check_in,check_out:b.check_out,...extra});
before(async()=>{s=await createLocalDatabase();db=s.db;day=(await db.query("select ((now() at time zone 'Asia/Kolkata')::date)::text as today")).rows[0].today;await db.exec('alter role service_role bypassrls');});
beforeEach(()=>db.exec('truncate ch_bookings,ch_push_subscriptions,ch_push_settings cascade'));
after(()=>db.close());
async function device(push){
 const keys=await push.handle('prepare','POST',{},user),ecdh=createECDH('prime256v1');ecdh.generateKeys();
 return push.handle('subscribe','POST',{public_key:keys.public_key,label:'Sample',subscription:{endpoint:'https://fcm.googleapis.com/fcm/send/sample',keys:{p256dh:ecdh.getPublicKey().toString('base64url'),auth:randomBytes(16).toString('base64url')}}},user);
}

test('every OTA source skips CM tasks on create, change and cancellation while retaining its source and wall task',async()=>{
 for(const source of otaSources){
  let b=await s.ownerRpc(input(source));
  assert.equal(b.synced_to_cm,true);assert.equal(await task(b.id),undefined);assert.equal(b.source,source);
  let wall=await s.wallRpc('booking',{booking_id:b.id});assert.equal(wall.pending,true);
  await s.wallRpc('ack',{...wall,updated:true,owner_email:email});
  b=await edit(b,{check_in:date(2),check_out:date(5),room_ids:['P1']});
  assert.equal(b.synced_to_cm,true);assert.equal(await task(b.id),undefined);assert.equal(b.source,source);
  assert.equal((await s.wallRpc('booking',{booking_id:b.id})).pending,true);
  const finance=await s.financeRpc('booking',{id:b.id});assert.equal(finance.booking.sale_amount_paise,100000);
  await s.rpc('admin_cancel',{id:b.id});assert.equal(await task(b.id),undefined);assert.equal((await raw(b.id)).source,source);
  assert.equal((await db.query('select kind from ch_wall_tasks where booking_id=$1',[b.id])).rows[0].kind,'cancelled');
 }
 assert.equal((await s.pushRpc('status',{owner_email:email})).pending_count,0);
});

test('non-OTA sources still require CM updates and UI badges agree',async()=>{
 for(const source of ['Direct','phone','walk-in','Other']){
  const b=await s.ownerRpc(input(source));assert.equal(b.synced_to_cm,false);assert.equal((await task(b.id)).resolved_at,null);assert.equal(cmUpdatePending(b),true);
  await s.rpc('admin_cancel',{id:b.id});assert.equal((await task(b.id)).kind,'cancelled');
 }
 for(const source of [...otaSources,'Direct','website','phone','walk-in','Other',null]){
  const result=(await db.query('select ch_cm_update_required($1) required',[source])).rows[0].required;
  assert.equal(result,!isOtaBookingSource(source));assert.equal(cmUpdatePending({source,status:'confirmed',synced_to_cm:false}),result);
 }
});

test('correcting a source cancels an in-flight CM task for OTA and reopens it when changed back to direct',async()=>{
 const push=createPushService(env,s.pushRpc,{send:async()=>{}});await device(push);
 let b=await s.ownerRpc(input('Direct'));const [claimed]=await s.pushRpc('claim',{owner_email:email});
 b=await edit(b,{source:'Expedia'});assert.equal(b.synced_to_cm,true);assert.ok((await task(b.id)).resolved_at);
 assert.equal((await s.pushRpc('current',claimed)).current,false);assert.equal((await s.pushRpc('status',{owner_email:email})).pending_count,0);
 await assert.rejects(()=>s.pushRpc('ack',{booking_id:b.id,revision:b.cm_revision,synced:false,owner_email:email}),{code:'PUSH_CM_NOT_REQUIRED'});
 b=await edit(b,{source:'Direct'});assert.equal(b.synced_to_cm,false);assert.equal((await task(b.id)).resolved_at,null);assert.ok(b.cm_revision>claimed.revision);
 assert.equal((await s.pushRpc('status',{owner_email:email})).pending_count,1);
});

test('legacy OTA task cleanup is repeatable and preserves direct tasks, booking details, money, wall and room nights',async()=>{
 await db.exec(await readFile(new URL('../database/migrations/002_owner_push.sql',import.meta.url),'utf8'));
 const ota=await s.ownerRpc(input('MMT/Goibibo')),direct=await s.ownerRpc(input('Direct',{room_ids:['D2']}));
 assert.equal((await task(ota.id)).resolved_at,null);
 const snapshot=async()=>({
  core:(await db.query("select to_jsonb(b)-array['synced_to_cm','cm_revision','cm_updated_at','cm_updated_by','owner_revision'] core from ch_bookings b order by id")).rows,
  wall:(await db.query('select * from ch_wall_tasks order by booking_id')).rows,
  nights:(await db.query('select * from ch_room_nights order by room_id,stay_date')).rows,
  direct:await task(direct.id)
 });
 const before=await snapshot();await db.exec(migration);assert.deepEqual(await snapshot(),before);
 assert.equal((await raw(ota.id)).synced_to_cm,true);assert.ok((await task(ota.id)).resolved_at);
 const once=await raw(ota.id);await db.exec(migration);assert.deepEqual(await raw(ota.id),once);assert.deepEqual(await snapshot(),before);
 assert.equal((await s.pushRpc('status',{owner_email:email})).pending_count,1);
});

test('OTA bookings still deliver wall and arrival payment reminders, but no CM notification',async()=>{
 const sent=[],push=createPushService(env,s.pushRpc,{wallRpc:s.wallRpc,paymentRpc:s.paymentReminderRpc,send:async(_device,payload)=>sent.push(JSON.parse(payload))});
 const b=await s.ownerRpc(input('Booking.com'));await device(push);
 // Make the scheduled payment reminder due independently of test execution time.
 await s.paymentReminderRpc('claim',{owner_email:email});
 await db.exec("update ch_payment_reminders set next_send_at=now()-interval '1 second',lease_until=null,lease_token=null");
 await push.drain();
 assert.equal(sent.filter(p=>p.kind==='wall').length,1);assert.equal(sent.filter(p=>p.kind==='payment').length,1);
 assert.equal(sent.length,2);assert.equal((await s.pushRpc('claim',{owner_email:email})).length,0);
 assert.match(sent.find(p=>p.kind==='payment').body,/SAMPLE OTA GUEST/);
 assert.equal((await raw(b.id)).source,'Booking.com');
});

test('reminder exclusions are enforced by service-role RPCs without exposing helper or push data to public roles',async()=>{
 for(const role of ['anon','authenticated']){
  await db.exec(`set role ${role}`);
  try{await assert.rejects(()=>db.query("select ch_cm_update_required('Direct')"),/permission denied/);await assert.rejects(()=>db.query("select ch_push('status','{}')"),/permission denied/);}
  finally{await db.exec('reset role');}
 }
 await db.exec('set role service_role');
 try{const b=await s.ownerRpc(input('Airbnb'));assert.equal(b.synced_to_cm,true);assert.equal((await s.pushRpc('status',{owner_email:email})).pending_count,0);}
 finally{await db.exec('reset role');}
});

import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {financeFor} from './payments.mjs';
import {schedule} from '../public/stay.js';

const digest=value=>createHash('sha256').update(value).digest('hex');
const bookingId=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const hex64=/^[0-9a-f]{64}$/;
const clean=value=>typeof value==='string'?value.toUpperCase().replace(/[ -]/g,''):'';

// Twelve unambiguous symbols (60 bits). The random per-booking generation
// never leaves the server. It changes when the owner replaces the code.
function pass(key,secret){
 const bytes=createHmac('sha256',secret).update('chakoram:guest:v1:'+key.id+':'+key.generation).digest();
 const alphabet='23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
 return Array.from(bytes.subarray(0,12),n=>alphabet[n&31]).join('');
}
function view({booking:b,expires_at}){
 const {arrival,departure,mandatory_checkout,early_blocked}=schedule(b);
 const {sale_amount_paise,received_paise,balance_paise,net_sale_paise,discount_paise}=financeFor(b);
 // The OTA's settlement amount can differ from what the guest paid.
 const direct=['website','Direct','walk-in','phone'].includes(b.source);
 const online=b.source==='website'&&!b.owner_entry;
 return {expires_at,booking:{
  reference:b.reference,first_name:b.guest_name,check_in:b.check_in,check_out:b.check_out,
  arrival,departure,mandatory_checkout,early_blocked,guests:b.guests,
  deluxe:b.room_ids.filter(id=>id.startsWith('D')).length,premium:b.room_ids.filter(id=>id.startsWith('P')).length,
  group_package:b.group_package,meal_plan:b.meal_plan||(online?'cp':null),
  transfers:b.group_package||(online&&(b.meal_plan||'cp')==='cp'),
  packed_breakfast:b.packed_breakfast&&b.meal_plan!=='ep',policy:online?b.policy:null,
  payment:direct&&sale_amount_paise!==null?{sale_amount_paise,received_paise,balance_paise,net_sale_paise,
   discount_paise,refunded_paise:b.refunded_paise}:null
 }};
}

export function guestAccess(env,services,AppError){
 const {guestRpc,demo}=services;
 const secret=demo?randomBytes(32):env.RATE_LIMIT_SECRET;
 const configured=()=>{
  if(!guestRpc||!secret)throw new AppError('Guest login is not available right now. Please contact Chakoram.',503,'LOGIN_UNAVAILABLE');
 };
 const invalid=()=>new AppError('Check your Chakoram reference and private code, or contact us for help.',401,'GUEST_LOGIN');
 const expired=()=>new AppError('Sign in again to view your stay.',401,'GUEST_EXPIRED');
 const cookie=demo?'ch_guest':'__Host-ch_guest';
 const setSession=(headers,value,seconds)=>headers.append('Set-Cookie',
  cookie+'='+value+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+seconds+(demo?'':'; Secure'));
 const describe=key=>key?{reference:key.reference,code:pass(key,secret).match(/.{4}/g).join('-')}:{code:null};
 return {
  async manage({id,action}){
   configured();
   if(typeof id!=='string'||!bookingId.test(id)||!['show','replace','disable'].includes(action))
    throw new AppError('Choose a confirmed reservation and a valid action.');
   return describe(await guestRpc(action,{id}));
  },
  async route({path,body,cookies,headers,rateLimit}){
   configured();
   const token=cookies[cookie],current=hex64.test(token||'')?digest(token):null;
   if(path==='/api/guest/logout'){
    setSession(headers,'',0);
    if(current)await guestRpc('logout',{digest:current});
    return {ok:true};
   }
   if(path==='/api/guest/session'){
    if(!current)throw expired();
    await rateLimit('guest-session',100,300);
    const result=await guestRpc('session',{digest:current});
    if(!result){setSession(headers,'',0);throw expired();}
    return view(result);
   }
   if(path==='/api/guest/confirmation'){
    await rateLimit('guest-confirm',30,300);
    if(typeof body.id!=='string'||!bookingId.test(body.id)||typeof body.token!=='string'||!hex64.test(body.token))throw invalid();
    return describe(await guestRpc('confirmation',{id:body.id,token_hash:digest(body.token)}));
   }
   if(path==='/api/guest/login'){
    await rateLimit('guest-login',12,900);
    const ref=clean(body.reference).replace(/^CH/,''),code=clean(body.code);
    if(!/^[0-9A-F]{12}$/.test(ref)||!/^[A-Z2-9]{12}$/.test(code))throw invalid();
    const reference='CH-'+ref;
    await rateLimit('guest-reference:'+reference,20,900,'all');
    const key=await guestRpc('lookup',{reference});
    const expected=pass(key||{id:'unknown',generation:'unknown'},secret);
    if(!timingSafeEqual(Buffer.from(code),Buffer.from(expected))||!key)throw invalid();
    const raw=randomBytes(32).toString('hex');
    const result=await guestRpc('login',{id:key.id,generation:key.generation,digest:digest(raw)});
    if(!result)throw invalid();
    if(current)await guestRpc('logout',{digest:current});
    setSession(headers,raw,1200);
    return view(result);
   }
   throw new AppError('Not found.',404);
  }
 };
}

import {guestAccess} from './guest-access.mjs';
import {groupNightly,GROUP_MIN,GROUP_MAX,CHECK_IN,CHECK_OUT} from '../public/stay.js';
import {stayNights} from '../public/booking-tools.js';
import {buildKpiReport,reportRange,validateKpiCapture} from './kpi.mjs';
import {financeFor,validatePaymentInput,MAX_PAISE} from './payments.mjs';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export class AppError extends Error {
  constructor(message, status=400, code='INVALID_REQUEST') { super(message); this.status=status; this.code=code; }
}
export const hash = value => createHash('sha256').update(value).digest('hex');
export const hmac = (value, secret) => createHmac('sha256',secret).update(value).digest('hex');
export function equal(a,b) {
  if (typeof a!=='string'||typeof b!=='string'||a.length!==b.length) return false;
  return timingSafeEqual(Buffer.from(a),Buffer.from(b));
}
export function validateStay(input) {
  for (const key of ['check_in','check_out']) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input[key]||'') || !Number.isFinite(new Date(input[key]).getTime()) || new Date(input[key]).toISOString().slice(0,10)!==input[key])
      throw new AppError('Choose valid arrival and departure dates.');
  }
  for(const k of ['quantity','guests']) if(!Number.isInteger(input[k])||input[k]<1||input[k]>36) throw new AppError('Check the number of rooms and guests.');
  if(input.group_package!==undefined&&typeof input.group_package!=='boolean')throw new AppError('Choose a valid booking type.');
  if((input.group_package||input.room_type==='group')&&(input.quantity!==6||input.guests<GROUP_MIN||input.guests>GROUP_MAX))throw new AppError('The group package reserves all six rooms for 1–16 guests.');
  return input;
}
function timingInput(input) {
  const meal={};
  if(Object.hasOwn(input,'packed_breakfast')){
    if(typeof input.packed_breakfast!=='boolean')throw new AppError('Check the packed breakfast request.');
    meal.packed_breakfast=input.packed_breakfast;
  }
  if(!Object.hasOwn(input,'flexible_timing'))return meal;
  if(input.flexible_timing===false)return {...meal,flexible_timing:false};
  if(input.flexible_timing!==true||![input.check_in_time,input.check_out_time].every(t=>typeof t==='string'&&/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t)))
    throw new AppError('Choose valid check-in and checkout times.');
  return {...meal,flexible_timing:true,check_in_time:input.check_in_time,check_out_time:input.check_out_time};
}
export function validateGuest(input) {
  validateStay(input);
  timingInput(input);
  const group=input.room_type==='group';
  if(input.rate_plan!==undefined&&!(group?input.rate_plan==='package':['ep','cp'].includes(input.rate_plan)))
    throw new AppError('Choose a valid rate plan.');
  if(input.rate_plan==='ep'&&input.packed_breakfast)throw new AppError('Room only does not include breakfast.');
  if(input.group_package!==undefined&&input.group_package!==(input.room_type==='group'))throw new AppError('Choose your package again.');
  if(!['deluxe','premium','group'].includes(input.room_type)||!Number.isInteger(input.expected_total)||!Number.isInteger(input.expected_deposit)) throw new AppError('Search for rooms again.');
  if(typeof input.token!=='string'||typeof input.request_key!=='string'||!/^[0-9a-f-]{36}$/i.test(input.request_key||'')||!/^[0-9a-f]{64}$/.test(input.token||'')) throw new AppError('Refresh and try again.');
  if(typeof input.guest_name!=='string'||input.guest_name.trim().length<2||input.guest_name.length>100) throw new AppError('Enter the guest’s full name.');
  if(typeof input.email!=='string'||input.email.length>180||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) throw new AppError('Enter a valid email address.');
  if(typeof input.phone!=='string'||!/^\+?[0-9 ()-]{7,22}$/.test(input.phone)) throw new AppError('Enter a valid phone number with country code.');
  if(typeof input.accepted_policy!=='string'||input.accepted_policy.length>4000||input.accept_terms!==true) throw new AppError('Please accept the booking and cancellation terms.');
  if((input.guest_note||'').length>500) throw new AppError('Keep special requests within 500 characters.');
  return {...input,guest_name:input.guest_name.trim(),email:input.email.trim().toLowerCase(),token_hash:hash(input.token)};
}
export function publicBooking(b) {
  return {id:b.id,reference:b.reference,room_type:b.group_package?'group':b.room_type||'mixed',quantity:b.room_ids.length,
    meal_plan:b.meal_plan||(!b.owner_entry&&b.source==='website'?'cp':null),
    group_package:!!b.group_package,flexible_timing:!!b.flexible_timing,
    packed_breakfast:!!b.packed_breakfast,check_in_time:b.check_in_time||CHECK_IN,check_out_time:b.check_out_time||CHECK_OUT,stay_schedule:b.stay_schedule,
    check_in:b.check_in,check_out:b.check_out,guest_name:b.guest_name,guests:b.guests,
    total_paise:b.total_paise,deposit_paise:b.deposit_paise,paid_paise:b.paid_paise+(b.offline_received_paise||0),
    discount_paise:b.discount_paise||0,balance_paise:financeFor(b).balance_paise,
    refunded_paise:b.refunded_paise,status:b.status==='held'&&new Date(b.expires_at)<new Date()?'expired':b.status,
    expires_at:b.expires_at,policy:b.policy,nightly_rates:b.nightly_rates};
}
// Owner entry has its own validation. Guest checkout still requires verified
// contact fields, a current quote and acceptance of the cancellation policy.
export function validateOwnerBooking(input) {
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const room_ids=input.room_ids;
  if(!Array.isArray(room_ids)||!room_ids.length||room_ids.length>6||new Set(room_ids).size!==room_ids.length||room_ids.some(id=>typeof id!=='string'||!/^(D[1-5]|P1)$/.test(id))) throw new AppError('Select the rooms for this stay.');
  const guests=input.guests==null||input.guests===''?null:input.guests;
  validateStay({...input,quantity:room_ids.length,guests:guests??room_ids.length});
  if(input.group_package&&guests===null)throw new AppError('Enter the number of guests for the group package.');
  const guest_name=typeof input.guest_name==='string'?input.guest_name.trim().toUpperCase():'';
  if(!guest_name||guest_name.length>100) throw new AppError('Enter the guest name (up to 100 characters).');
  const sources=['Direct','phone','walk-in','Booking.com','Agoda','Airbnb','Expedia','MMT/Goibibo','OTA','Other','website'];
  if(!sources.includes(input.source)) throw new AppError('Choose a booking source.');
  const email=input.email??'',phone=input.phone??'',guest_note=input.guest_note??'';
  if(typeof email!=='string'||email.length>180||(email.trim()&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()))) throw new AppError('Enter a valid email or leave it blank.');
  if(typeof phone!=='string'||(phone.trim()&&!/^\+?[0-9 ()-]{7,22}$/.test(phone.trim()))) throw new AppError('Enter a valid phone number or leave it blank.');
  if(typeof guest_note!=='string'||guest_note.length>500) throw new AppError('Keep the note within 500 characters.');
  const plan={};
  if(Object.hasOwn(input,'meal_plan')){
    if(input.meal_plan!==null&&input.meal_plan!==''&&!['ep','cp','ap','package'].includes(input.meal_plan))throw new AppError('Choose EP, CP, all three meals or Package.');
    plan.meal_plan=input.meal_plan||null;
  }
  if(Object.hasOwn(input,'meal_plan_note')){
    if(typeof input.meal_plan_note!=='string'||input.meal_plan_note.length>200)throw new AppError('Keep package inclusions within 200 characters.');
    plan.meal_plan_note=input.meal_plan_note.trim();
  }
  if(input.id) {
    if(!uuid.test(input.id)||!Number.isInteger(input.revision)||input.revision<0) throw new AppError('Reopen the reservation and try again.');
  } else if(!uuid.test(input.request_key||'')||input.source==='website') throw new AppError('Reopen the booking form and try again.');
  const financial={};
  if(!input.id){
    const sale=input.group_package?groupNightly(guests)*stayNights(input.check_in,input.check_out):input.sale_amount_paise??null;
    const advance=input.advance_paise??0;
    if((sale!==null&&(!Number.isSafeInteger(sale)||sale<0||sale>MAX_PAISE))||!Number.isSafeInteger(advance)||advance<0||advance>MAX_PAISE||(advance>0&&(sale===null||advance>sale))) throw new AppError('Enter a valid sale amount and an advance no greater than the sale.');
    Object.assign(financial,{sale_amount_paise:sale,advance_paise:advance});
  }
  return {...financial,...plan,...timingInput(input),...(Object.hasOwn(input,'group_package')?{group_package:input.group_package}:{}),...(Object.hasOwn(input,'kpi')?{kpi:validateKpiCapture(input.kpi,AppError)}:{}),id:input.id||null,revision:input.revision,request_key:input.request_key,room_ids:[...room_ids].sort(),
    check_in:input.check_in,check_out:input.check_out,guests,guest_name,
    source:input.source,email:email.trim().toLowerCase(),phone:phone.trim(),guest_note:guest_note.trim()};
}
const DB_ERRORS={
  INVALID_ROOM_DISCOUNT:'Choose a room only discount from 1 to 99%.',
  INVALID_RATE_PLAN:'Choose a valid plan. Room only excludes breakfast and transfers.',
  KPI_INVALID:'Check the KPI fields, dates and amounts.',
  GROUP_SIZE:'The group package reserves all six rooms. Enter 1–16 guests.',
  GROUP_LOCKED:'Group price and inclusions are fixed. Change the guest count in the original owner booking. Website bookings must keep the paid guest count and number of nights.',
  BREAKFAST_INVALID:'Check the packed breakfast request.',
  STAY_TIME_INVALID:'Choose valid check-in and checkout times.',
  STAY_EARLY_BLOCKED:'The room has a departure that morning. Choose check-in from 12 noon.',
  STAY_LATE_BLOCKED:'Another guest arrives on checkout day. Choose checkout by 10:00 am.',
  KPI_RANGE:'Choose a valid reporting or availability date range.',
  KPI_BOOKED_DATE:'Original booking date must be on or before check-in and cannot be in the future.',
  KPI_STAY_STATUS:'Check the stay dates. For a no-show, cancel the reservation first to release its rooms, then mark No-show.',
  KPI_REVENUE_SPLIT:'Enter all five revenue and tax amounts. Their total must equal the sale less discounts and recorded refunds. Complimentary rooms must have zero room revenue.',
  KPI_COSTS:'Enter both commission and gateway fees, using zero if none.',
  KPI_ROOM_OUT_OF_ORDER:'A selected room is marked out of order. Reopen it in Availability or choose another room.',
  KPI_STALE:'This entry changed. Refresh before correcting it.',
  KPI_ENTRY_REUSED:'This entry was already saved. Refresh the dashboard before entering another item.',
  OWNER_INVALID_PLAN:'Choose a valid meal plan and keep package inclusions within 200 characters.',
  WALL_STALE:'This reservation changed. Refresh and review the latest details before marking the booking wall updated.',
  PAYMENT_STALE:'Payment details changed. Reopen this reservation before saving.',
  PAYMENT_BOOKING_LOCKED:'Payments can only be recorded for a confirmed reservation.',
  PAYMENT_WEBSITE_PRICE:'The agreed website price cannot be changed here.',
  PAYMENT_INVALID_SALE:'Sale amount must cover payments already received and any discounts. Enter advance only after entering the sale amount.',
  PAYMENT_INVALID_RECEIPT:'Enter the sale amount first, then a payment greater than zero and no higher than the balance.',
  PAYMENT_INVALID_DISCOUNT:'Enter a positive discount. The new payment and discount together cannot exceed the outstanding balance.',
  PAYMENT_REQUEST_REUSED:'This payment was already recorded. Reopen payment details before adding another payment.',
  PAYMENT_CORRECTION_REASON:'Enter a reason for correcting this payment entry.',
  PAYMENT_FILTER_DATES:'The end date must be on or after the start date.',
  OWNER_STALE:'This reservation changed in another window. Close this form and reopen the booking before editing.',
  OWNER_BOOKING_LOCKED:'Only confirmed reservations can be edited. Review this reservation first.',
  OWNER_SOURCE_LOCKED:'Keep the original source for a booking paid through the website.',
  OWNER_INVALID_DATES:'Choose a stay of 1–30 nights, with arrival no more than one year ahead.',
  OWNER_INVALID_GUEST:'Enter a guest name and check the optional guest details.',
  OWNER_MIXED_ROOMS:'Mixed-room booking is being prepared. Please update the booking database and try again.',
  OWNER_REQUEST_REUSED:'This booking was already saved. Refresh Reservations before adding another entry.',
  NO_AVAILABILITY:'Those rooms have just become unavailable. Please search again.',
  QUOTE_CHANGED:'The tariff, advance or cancellation policy changed. Please search again and review the updated price.',
  HOLD_EXPIRED:'Your room hold has expired. Please search again.',
  BOOKING_CLOSED:'Online bookings are currently paused. Please contact Chakoram.',
  RESERVATION_CONFLICT:'A selected room has a reservation or active payment hold in this period. Review that booking first.',
  INVALID_DATES_OR_GUESTS:'Choose dates within the next year, a stay of 1–30 nights, and valid room and guest counts.',
  INVALID_ROOM_OR_GUESTS:'The selected room cannot accommodate that number of guests.',
  INVALID_DATES:'Check the date range. Only current and future nights can be edited.',
  INVALID_ROOMS:'Select at least one room.',
  POLICY_REQUIRED:'Enter your complete cancellation policy (at least 30 characters).',
  PAYMENT_MISMATCH:'The payment could not be matched. Please contact Chakoram.',
  NOT_FOUND:'Booking not found.', INVALID_REQUEST:'This request could not be verified.'
};
export function dbError(message) {
  for(const [code,label] of Object.entries(DB_ERRORS)) if(message.includes(code)) return new AppError(label,code==='NOT_FOUND'?404:409,code);
  return new AppError('The booking service could not complete this request. Please try again.',503,'SERVICE_UNAVAILABLE');
}
export function createProductionServices(env) {
  const supabase=async(path,options={})=>{
    if(!env.SUPABASE_URL||!env.SUPABASE_SERVICE_ROLE_KEY) throw new AppError('Online booking is being prepared. Please contact Chakoram.',503,'NOT_CONFIGURED');
    return fetch(`${env.SUPABASE_URL.replace(/\/$/,'')}${path}`,{...options,signal:AbortSignal.timeout(12000)});
  };
  const rpc=async(action,input={})=>{
    const r=await supabase('/rest/v1/rpc/ch_stay_engine',{method:'POST',headers:{'Content-Type':'application/json',
      apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`},
      body:JSON.stringify({p_action:action,p_input:input})});
    const data=await r.json(); if(!r.ok) throw dbError(data.message||''); return data;
  };
  const auth=async(path,method='GET',body,token)=>{
    if(!env.SUPABASE_ANON_KEY) throw new AppError('Administrator sign-in is not configured.',503,'NOT_CONFIGURED');
    const r=await supabase(`/auth/v1/${path}`,{method,headers:{apikey:env.SUPABASE_ANON_KEY,'Content-Type':'application/json',
      ...(token?{Authorization:`Bearer ${token}`}:{})},...(body?{body:JSON.stringify(body)}:{})});
    const data=await r.json().catch(()=>({}));
    if(!r.ok) throw new AppError('Sign-in failed. Check your details or sign in again.',401,'AUTH_FAILED'); return data;
  };
  const pushRpc=async(action,input={})=>{
    const r=await supabase('/rest/v1/rpc/ch_push',{method:'POST',headers:{'Content-Type':'application/json',
      apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`},
      body:JSON.stringify({p_action:action,p_input:input})});
    const data=await r.json();
    if(!r.ok) throw Object.assign(new Error('Push database request failed'),{pushDatabase:data});
    return data;
  };
  const ownerRpc=async(input)=>{
    const r=await supabase('/rest/v1/rpc/ch_kpi_owner_booking',{method:'POST',headers:{'Content-Type':'application/json',
      apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`},
      body:JSON.stringify({p_input:input})});
    const data=await r.json();if(!r.ok)throw dbError(data.message||'');return data;
  };
  const ownerDashboard=async(month)=>{
    const r=await supabase('/rest/v1/rpc/ch_owner_dashboard',{method:'POST',headers:{'Content-Type':'application/json',
      apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`},
      body:JSON.stringify({p_month:month})});
    const data=await r.json();if(!r.ok)throw dbError(data.message||'');return data;
  };
  const paymentService=name=>async(action,input={})=>{
    const r=await supabase(`/rest/v1/rpc/${name}`,{method:'POST',headers:{'Content-Type':'application/json',
      apikey:env.SUPABASE_SERVICE_ROLE_KEY,Authorization:`Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`},
      body:JSON.stringify({p_action:action,p_input:input})});
    const data=await r.json();if(!r.ok)throw dbError(data.message||'');return data;
  };
  const financeRpc=paymentService('ch_kpi_payments'),kpiRpc=paymentService('ch_kpi'),paymentReminderRpc=paymentService('ch_payment_push'),wallRpc=paymentService('ch_wall');
  const gateway=async(path,body)=>{
    if(!env.RAZORPAY_KEY_ID||!env.RAZORPAY_KEY_SECRET) throw new AppError('Online payment is not available yet.',503,'NOT_CONFIGURED');
    const r=await fetch(`https://api.razorpay.com/v1/${path}`,{method:body?'POST':'GET',
      headers:{Authorization:`Basic ${Buffer.from(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
      'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000)});
    const data=await r.json();
    if(!r.ok) throw new AppError('The payment service is temporarily unavailable. Please try again.',502,'PAYMENT_SERVICE');
    return data;
  };
  return {rpc,auth,gateway,guestRpc:paymentService('ch_guest_access'),pushRpc,ownerRpc,ownerDashboard,financeRpc,paymentReminderRpc,wallRpc,kpiRpc};
}

export function createApp(env,services) {
  const {rpc,auth,gateway}=services;
  const demo=services.demo===true;
  const guests=guestAccess(env,services,AppError);
  const ready=()=>demo||(env.CHECKOUT_ENABLED==='true'&&!!env.RAZORPAY_WEBHOOK_SECRET&&
    !!env.RATE_LIMIT_SECRET&&!!env.RAZORPAY_KEY_SECRET&&
    (env.PAYMENT_MODE==='live'?env.RAZORPAY_KEY_ID?.startsWith('rzp_live_'):env.RAZORPAY_KEY_ID?.startsWith('rzp_test_')));
  return async(request,context={})=>{
    const url=new URL(request.url), path=url.pathname.replace(/^\/\.netlify\/functions\/api/,'/api');
    const headers=new Headers({'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    const respond=(data,status=200)=>new Response(JSON.stringify(data),{status,headers});
    const cookies=Object.fromEntries((request.headers.get('cookie')||'').split(';').map(p=>p.trim().split(/=(.*)/s).slice(0,2)).filter(p=>p.length===2));
    const setCookie=(name,value,maxAge)=>headers.append('Set-Cookie',`${name}=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${demo?'':'; Secure'}`);
    // The page keeps only a per-tab ID to resume an interrupted checkout.
    // The matching proof lives in an HttpOnly, host-only cookie.
    const checkoutName=demo?'ch_checkout':'__Host-ch_checkout';
    const checkoutCookie=(raw='',ttl=0)=>headers.append('Set-Cookie',
      checkoutName+'='+raw+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+ttl+(demo?'':'; Secure'));
    const proof=input=>{
      const [id,token]=(cookies[checkoutName]||'').split('.');
      return (input.token===undefined&&id===input.id)?{...input,token}:input;
    };
    const sessionCookies=data=>{setCookie('ch_access',data.access_token,3600);setCookie('ch_refresh',data.refresh_token,86400*7);};
    const requireAdmin=async()=>{
      if(demo&&cookies.ch_access==='local-demo') return {email:'owner@local-demo'};
      if(!cookies.ch_access&&!cookies.ch_refresh) throw new AppError('Please sign in.',401,'AUTH_REQUIRED');
      let user;
      try { user=await auth('user','GET',null,cookies.ch_access); }
      catch(error) {
        if(!cookies.ch_refresh) throw error;
        const data=await auth('token?grant_type=refresh_token','POST',{refresh_token:cookies.ch_refresh});
        user=data.user; sessionCookies(data);
      }
      if(!user?.email_confirmed_at||user.email?.toLowerCase()!==env.ADMIN_EMAIL?.trim().toLowerCase()) throw new AppError('This account cannot manage Chakoram bookings.',403,'FORBIDDEN');
      return user;
    };
    const rateLimit=async(scope,limit,seconds,identity)=>{
      if(demo) return;
      if(!env.RATE_LIMIT_SECRET) throw new AppError('The booking service is being configured.',503,'NOT_CONFIGURED');
      const ip=identity||context.ip||'unknown';
      const result=await rpc('rate_limit',{key:hmac(`${scope}:${ip}`,env.RATE_LIMIT_SECRET),limit,seconds});
      if(!result.allowed) throw new AppError('Too many attempts. Please wait a few minutes before trying again.',429,'RATE_LIMITED');
    };
    const getBooking=async(input)=>{
      const body=proof(input);
      if(typeof body.id!=='string'||typeof body.token!=='string'||!/^[0-9a-f-]{36}$/i.test(body.id)||!/^[0-9a-f]{64}$/.test(body.token)) throw new AppError('Booking link is invalid.',404);
      const b=await rpc('get_booking',{id:body.id});
      if(!equal(b.token_hash,hash(body.token))) throw new AppError('Booking not found.',404);
      return b;
    };
    try {
      if(request.method==='POST'&&path!=='/api/webhook') {
        const expected=demo?url.origin:env.SITE_URL?.replace(/\/$/,'');
        if(!expected||request.headers.get('origin')!==expected) throw new AppError('Open this page from the booking website and try again.',403,'ORIGIN_REJECTED');
        if(!request.headers.get('content-type')?.includes('application/json')) throw new AppError('JSON request required.',415);
      }
      if(path==='/api/webhook'&&request.method==='POST') {
        const raw=await request.text(); if(raw.length>1000000) throw new AppError('Request too large.',413);
        if(!env.RAZORPAY_WEBHOOK_SECRET||!equal(hmac(raw,env.RAZORPAY_WEBHOOK_SECRET),request.headers.get('x-razorpay-signature'))) throw new AppError('Invalid signature.',400,'INVALID_SIGNATURE');
        const event=JSON.parse(raw);
        if(event.event==='payment.captured') {
          const p=event.payload?.payment?.entity;
          if(p?.order_id&&p.status==='captured') {
            try {await rpc('captured',{order_id:p.order_id,payment_id:p.id,amount:p.amount,currency:p.currency});}
            catch(e) {if(e.code!=='NOT_FOUND')throw e;} // Ignore payments for other uses of the merchant account.
          }
        } else if(event.event==='refund.processed') {
          const refund=event.payload?.refund?.entity;
          if(refund?.payment_id) {
            const p=await gateway(`payments/${encodeURIComponent(refund.payment_id)}`);
            if(p.order_id) try {
              // Reconcile capture first if refund notification arrives out of order.
              if(p.captured) await rpc('captured',{order_id:p.order_id,payment_id:p.id,amount:p.amount,currency:p.currency});
              await rpc('refund',{order_id:p.order_id,payment_id:p.id,amount_refunded:p.amount_refunded});
            } catch(e) {if(e.code!=='NOT_FOUND')throw e;}
          }
        }
        return respond({received:true});
      }
      let body={};
      if(request.method==='POST') {
        const raw=await request.text(); if(raw.length>16000) throw new AppError('Request too large.',413);
        try {body=JSON.parse(raw);} catch {throw new AppError('Invalid request.');}
        if(!body||Array.isArray(body)||typeof body!=='object') throw new AppError('Invalid request.');
      }
      if(path.startsWith('/api/guest/')&&request.method==='POST'){
        if(path==='/api/guest/forget-checkout'){
          if(typeof body.id==='string'&&cookies[checkoutName]?.startsWith(body.id+'.'))checkoutCookie();
          return respond({ok:true});
        }
        const result=await guests.route({path,body:path==='/api/guest/confirmation'?proof(body):body,cookies,headers,rateLimit});
        if(path==='/api/guest/login'||path==='/api/guest/logout')checkoutCookie();
        return respond(result);
      }
      if(path==='/api/config'&&request.method==='GET') {
        const cfg=await rpc('config'); return respond({...cfg,checkout_ready:ready(),demo,payment_mode:demo?'demo':env.PAYMENT_MODE||'test'});
      }
      if(path==='/api/availability'&&request.method==='POST') {
        await rateLimit('search',80,60);validateStay(body);
        return respond({...await rpc('availability',body),checkout_ready:ready()});
      }
      if(path==='/api/checkout'&&request.method==='POST') {
        if(!ready()) throw new AppError('Online payment is not enabled. Please contact Chakoram.',503,'PAYMENTS_DISABLED');
        await rateLimit('checkout',6,900);
        const input=validateGuest(body); const id=randomUUID();
        let b=await rpc('hold',{...input,id,reference:`CH-${id.replaceAll('-','').slice(0,12).toUpperCase()}`});
        if(['held','confirmed'].includes(b.status))checkoutCookie(b.id+'.'+input.token,1800);
        if(b.status==='confirmed') return respond({booking:publicBooking(b)});
        if(b.status!=='held') throw new AppError('This booking is no longer open for payment. Search again.',409);
        if(!b.order_id) {
          const order=await gateway('orders',{amount:b.deposit_paise,currency:'INR',receipt:b.reference,
            notes:{booking_id:b.id,property:'Chakoram Homestay'}});
          b=await rpc('attach_order',{id:b.id,order_id:order.id});
        }
        return respond({booking:publicBooking(b),order_id:b.order_id,key_id:demo?'demo':env.RAZORPAY_KEY_ID,demo});
      }
      if(path==='/api/status'&&request.method==='POST') {
        await rateLimit('status',100,60);return respond({booking:publicBooking(await getBooking(body))});
      }
      if(path==='/api/verify'&&request.method==='POST') {
        await rateLimit('verify',60,60);
        let b=await getBooking(body);
        if(!b.order_id||b.order_id!==body.razorpay_order_id) throw new AppError('Payment order does not match this booking.',400);
        if(!demo&&!equal(hmac(`${b.order_id}|${body.razorpay_payment_id}`,env.RAZORPAY_KEY_SECRET),body.razorpay_signature)) throw new AppError('Payment verification failed.',400,'INVALID_SIGNATURE');
        const p=await gateway(`payments/${encodeURIComponent(body.razorpay_payment_id)}`);
        if(p.order_id!==b.order_id||p.amount!==b.deposit_paise||p.currency!=='INR') throw new AppError('Payment does not match this reservation.',409,'PAYMENT_MISMATCH');
        if(p.status==='captured') b=await rpc('captured',{order_id:b.order_id,payment_id:p.id,amount:p.amount,currency:p.currency});
        return respond({booking:publicBooking(b),processing:p.status!=='captured'});
      }
      if(path==='/api/admin/login'&&request.method==='POST') {
        await rateLimit('login',8,900);
        if(demo) {setCookie('ch_access','local-demo',3600);return respond({ok:true,demo:true});}
        if(typeof body.email!=='string'||typeof body.password!=='string'||body.password.length>200) throw new AppError('Enter email and password.',400);
        const data=await auth('token?grant_type=password','POST',{email:body.email,password:body.password});
        if(!data.user?.email_confirmed_at||data.user.email?.toLowerCase()!==env.ADMIN_EMAIL?.trim().toLowerCase()) throw new AppError('Sign-in failed.',401,'AUTH_FAILED');
        sessionCookies(data); return respond({ok:true});
      }
      if(path.startsWith('/api/admin/')) {
        const user=await requireAdmin();
        if(request.method==='POST'&&path==='/api/admin/guest-access')
          return respond(await guests.manage(body));
        if(request.method==='POST'&&path==='/api/admin/room-only-quote'){
          if(!Array.isArray(body.room_ids)||body.room_ids.length<1||body.room_ids.length>6||
            body.room_ids.some(id=>typeof id!=='string'||!/^(D[1-5]|P1)$/.test(id))||
            !(stayNights(body.check_in,body.check_out)>0&&stayNights(body.check_in,body.check_out)<=30))
            throw new AppError('Choose rooms and stay dates to see a rate.');
          return respond(await rpc('owner_ep_quote',{room_ids:body.room_ids,check_in:body.check_in,check_out:body.check_out}));
        }
        if(path==='/api/admin/session'&&request.method==='GET') return respond({email:user.email,demo,checkout_ready:ready(),payment_mode:demo?'demo':env.PAYMENT_MODE});
        if(path==='/api/admin/logout'&&request.method==='POST') {
          if(!demo&&cookies.ch_access) await auth('logout','POST',{},cookies.ch_access).catch(()=>{});
          setCookie('ch_access','',0);setCookie('ch_refresh','',0);return respond({ok:true});
        }
        if(path==='/api/admin/dashboard'&&request.method==='GET') {
          const month=url.searchParams.get('month');
          if(month!==null){
            if(!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(month))throw new AppError('Choose a valid calendar month.');
            return respond(await services.ownerDashboard(month));
          }
          return respond(await rpc('admin_dashboard',{start:url.searchParams.get('start')}));
        }
        if(path==='/api/admin/booking'&&request.method==='GET') {
          const id=url.searchParams.get('id');
          if(!/^[0-9a-f-]{36}$/i.test(id||'')) throw new AppError('Invalid reservation.');
          const b=await rpc('get_booking',{id}); delete b.token_hash;delete b.request_key;return respond({...b,...financeFor(b),...(services.wallRpc?{wall:await services.wallRpc('booking',{booking_id:id})}:{})});
        }
        if(path.startsWith('/api/admin/wall/')) {
          const action=path.slice('/api/admin/wall/'.length);
          if(request.method==='GET'&&action==='status'){
            const offset=url.searchParams.get('offset')||'0';if(!/^\d{1,6}$/.test(offset))throw new AppError('Choose a valid page.');
            return respond(await services.wallRpc('status',{offset:Number(offset)}));
          }
          if(request.method==='POST'&&['ack','snooze','settings'].includes(action)){
            await rateLimit('owner-wall',60,300);let input;
            if(action==='settings'){
              if(![0,15,30,60,120].includes(body.reminder_minutes))throw new AppError('Choose a reminder interval.');
              input={reminder_minutes:body.reminder_minutes};
            }else{
              if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.booking_id||'')||!Number.isInteger(body.revision)||body.revision<1)throw new AppError('Reopen this reservation and try again.');
              if(action==='ack'&&typeof body.updated!=='boolean')throw new AppError('Choose whether the wall is updated.');
              input={booking_id:body.booking_id,revision:body.revision,...(action==='ack'?{updated:body.updated}:{})};
            }
            return respond(await services.wallRpc(action,{...input,owner_email:user.email}));
          }
          throw new AppError('Not found.',404);
        }
        if(path.startsWith('/api/admin/kpi/')) {
          const action=path.slice('/api/admin/kpi/'.length);
          if(request.method==='GET'&&action==='report'){
            const range=reportRange(Object.fromEntries(url.searchParams),AppError);
            return respond(buildKpiReport(await services.kpiRpc('data',{start:range.previous_start,end:range.end}),range));
          }
          if(request.method==='POST'&&['booking','ledger','void','review'].includes(action)){
            await rateLimit('owner-kpi',60,300);
            const input={...body,actor:user.email};
            if(action==='booking'){
              input.kpi=validateKpiCapture(body.kpi,AppError);
              if(!/^[0-9a-f-]{36}$/i.test(body.id||'')||!Number.isInteger(body.revision)||body.revision<0||!(body.guests===null||Number.isInteger(body.guests)&&body.guests>0&&body.guests<=36))throw new AppError('Reopen the reservation and check guest count.');
            }
            if(action==='ledger'){
              if(!/^[0-9a-f-]{36}$/i.test(body.id||'')||!Number.isSafeInteger(body.amount_paise)||body.amount_paise<1||body.amount_paise>MAX_PAISE)throw new AppError('Enter a valid amount.');
              reportRange({start:body.start_date,end:body.end_date},AppError);
            }
            return respond(await services.kpiRpc(action,input));
          }
          throw new AppError('Not found.',404);
        }
        if(path.startsWith('/api/admin/payments/')) {
          const action=path.slice('/api/admin/payments/'.length);
          if(request.method==='GET'&&['list','website_report','booking'].includes(action)){
            const input=Object.fromEntries(url.searchParams);
            if(action==='booking'&&!/^[0-9a-f-]{36}$/i.test(input.id||''))throw new AppError('Choose a reservation.');
            for(const key of ['start','end'])if(input[key]&&(!/^\d{4}-\d{2}-\d{2}$/.test(input[key])||!Number.isFinite(Date.parse(input[key]))||new Date(input[key]).toISOString().slice(0,10)!==input[key]))throw new AppError('Choose valid report dates.');
            for(const key of ['limit','offset'])if(input[key]!==undefined&&(!/^\d{1,8}$/.test(input[key])||Number(input[key])>1000000))throw new AppError('Choose a valid report page.');
            if((input.search||'').length>100)throw new AppError('Keep your search within 100 characters.');
            return respond(await services.financeRpc(action,{...input,actor:user.email}));
          }
          if(request.method==='POST'&&['save_sale','receipt','discount','void','void_discount','settings'].includes(action)){
            await rateLimit('owner-payments',60,300);
            return respond(await services.financeRpc(action,{...validatePaymentInput(action,body,AppError),...(action==='save_sale'&&Object.hasOwn(body,'kpi')?{kpi:validateKpiCapture(body.kpi,AppError)}:{}),actor:user.email}));
          }
          throw new AppError('Not found.',404);
        }
        if(path.startsWith('/api/admin/push/')) {
          if(!services.push) throw new AppError('Phone alerts are not configured.',503,'PUSH_MIGRATION_REQUIRED');
          if(request.method==='POST') await rateLimit(path.endsWith('/test')?'push-test':'push-settings',path.endsWith('/test')?5:60,300);
          return respond(await services.push.handle(path.slice('/api/admin/push/'.length),request.method,body,user));
        }
        if(path==='/api/admin/sync'&&request.method==='POST'&&services.push)
          return respond(await services.push.markSynced(body,user,()=>rpc('admin_sync',body)));
        if(path==='/api/admin/inventory'&&request.method==='POST'&&services.kpiRpc)return respond(await services.kpiRpc('inventory',{...body,actor:user.email}));
        const actions={'/api/admin/inventory':'admin_inventory','/api/admin/rates':'admin_rates','/api/admin/settings':'admin_settings',
          '/api/admin/cancel':'admin_cancel','/api/admin/sync':'admin_sync'};
        if(request.method==='POST'&&actions[path]) return respond(await rpc(actions[path],body));
        if(path==='/api/admin/manual'&&request.method==='POST') {
          const input=validateGuest(body);const id=randomUUID();
          return respond({booking:publicBooking(await rpc('manual',{...input,id,reference:`CH-${id.replaceAll('-','').slice(0,12).toUpperCase()}`}))});
        }
        if(path==='/api/admin/save-booking'&&request.method==='POST') {
          const input=validateOwnerBooking(body);
          const booking=await services.ownerRpc({...input,actor:user.email});
          delete booking.token_hash;delete booking.request_key;
          return respond({booking});
        }
        if(path==='/api/admin/reconcile'&&request.method==='POST') {
          let b=await rpc('get_booking',{id:body.id});
          if(!b.order_id) throw new AppError('This reservation has no gateway order.');
          const payments=await gateway(`orders/${encodeURIComponent(b.order_id)}/payments`);
          for(const p of payments.items||[]) if(p.captured||p.status==='captured') {
            b=await rpc('captured',{order_id:b.order_id,payment_id:p.id,amount:p.amount,currency:p.currency});
            if(p.amount_refunded) b=await rpc('refund',{id:b.id,payment_id:p.id,amount_refunded:p.amount_refunded});
          }
          return respond({booking:publicBooking(b)});
        }
      }
      return respond({error:'Not found.'},404);
    } catch(error) {
      const known=error instanceof AppError;
      if(!known) console.error('Booking API failure:',error.name); // No guest data or credentials in logs.
      return respond({error:known?error.message:'The service is temporarily unavailable. Please try again.',code:known?error.code:'SERVICE_UNAVAILABLE'},known?error.status:503);
    }
  };
}

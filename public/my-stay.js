import {$,api,busy,dateLabel,esc,message,money} from './common.js';
import {stayNights} from './booking-tools.js';
import {clock,MEAL_TIMES} from './stay.js?v=guest-20261218';

let timer,requestNumber=0;
const login=$('guest-login'),code=$('private-code');
const sync=typeof BroadcastChannel==='function'?new BroadcastChannel('ch-guest-session'):null;
function showLogin(text=''){
 clearTimeout(timer);
 $('stay-view').hidden=true;
 $('stay-details').replaceChildren();
 $('portal-state').hidden=true;
 $('entry').hidden=false;
 code.value='';code.type='password';$('reveal').textContent='Show';$('reveal').setAttribute('aria-pressed','false');
 message('login-error',text,'error');
}
function plan(b){
 if(b.group_package)return 'Group package · Breakfast, lunch, dinner, pickup and drop';
 if(b.meal_plan==='ep')return 'Room only · No breakfast, pickup or drop';
 if(b.meal_plan==='cp')return 'Breakfast included'+(b.transfers?' · Airport or Haddo Jetty pickup and drop':'');
 if(b.meal_plan==='ap')return 'Breakfast, lunch and dinner';
 return b.meal_plan==='package'?'Package · Check your agreed inclusions':'Please confirm your meal plan with Chakoram';
}
function payment(p){
 if(!p)return '<p>Please refer to your original confirmation for payment details.</p>';
 const amount=(label,value)=>'<div><dt>'+label+'</dt><dd>'+money(value)+'</dd></div>';
 return '<dl>'+amount('Stay total',p.sale_amount_paise)+
   (p.discount_paise?amount('Discount',p.discount_paise)+amount('Net total',p.net_sale_paise):'')+
   (p.refunded_paise?amount('Refunded',p.refunded_paise):'')+
   amount(p.refunded_paise?'Paid after refunds':'Payment received',p.received_paise)+
   (p.refunded_paise?'<div><dt>Balance</dt><dd>Confirm with Chakoram</dd></div>':amount('Balance due',p.balance_paise))+'</dl>';
}
function showStay({booking:b,expires_at}){
 const nights=stayNights(b.check_in,b.check_out);
 const rooms=[b.deluxe?b.deluxe+' Deluxe':'',b.premium?b.premium+' Premium':''].filter(Boolean).join(' + ');
 const dates=(label,date,time)=>'<div><span>'+label+'</span><strong>'+dateLabel(date)+'</strong>'+clock(time)+' IST</div>';
 const el=$('stay-details');
 el.innerHTML=`
  <p class="eyebrow">CONFIRMED · ${esc(b.reference)}</p>
  <h1>Welcome, ${esc(b.first_name)}.</h1>
  <p>${rooms} · ${nights} night${nights===1?'':'s'}${b.guests?' · '+b.guests+' guest'+(b.guests===1?'':'s'):''}</p>
  <div class="stay-dates">${dates('Check-in',b.check_in,b.arrival)}${dates('Checkout',b.check_out,b.departure)}</div>
  ${b.mandatory_checkout?'<p class="firm-checkout">Please check out by '+clock(b.departure)+' IST. Another guest arrives that day.</p>':''}
  ${b.early_blocked?'<p>Early check-in is unavailable on your arrival date.</p>':''}
  <h2>Your rate plan</h2><p>${plan(b)}</p>
  ${b.group_package||['cp','ap'].includes(b.meal_plan)?'<p class="small muted">'+MEAL_TIMES+' IST</p>':''}
  ${b.packed_breakfast?'<p>Packed breakfast requested. Please confirm collection time with us.</p>':''}
  <h2>Payment</h2>${payment(b.payment)}
  ${b.policy?'<details class="policy-details"><summary>Cancellation terms</summary><p>'+esc(b.policy)+'</p></details>':''}
  <p class="small muted">Chakoram Homestay · Friends Colony, Minnie Bay, Port Blair · +91 76798 77907</p>`;
 $('entry').hidden=true;$('portal-state').hidden=true;$('stay-view').hidden=false;
 login.reset();el.focus({preventScroll:true});
 clearTimeout(timer);
 timer=setTimeout(()=>{requestNumber++;showLogin('Your session ended. Sign in again to see your stay.');},
   Math.max(0,Math.min(1200000,Date.parse(expires_at)-Date.now())));
}
async function access(credentials){
 const seq=++requestNumber;
 try{
  const result=await api(credentials?'/guest/login':'/guest/session',credentials||{});
  if(seq!==requestNumber)return;
  if(credentials){
   try{sessionStorage.removeItem('ch_pending_id');sessionStorage.removeItem('ch_recent');}catch{}
   sync?.postMessage('changed');
  }
  showStay(result);
 }catch(err){
  if(seq!==requestNumber)return;
  showLogin(err.code==='GUEST_EXPIRED'&&$('stay-view').hidden?'':err.status?err.message:'Unable to connect. Try again or call Chakoram.');
 }
}
login.onsubmit=e=>{
 e.preventDefault();
 if($('open-stay').disabled)return;
 const input=Object.fromEntries(new FormData(login));
 message('login-error','');code.value='';
 busy($('open-stay'),()=>access(input));
};
$('reveal').onclick=()=>{
 const show=code.type==='password';
 code.type=show?'text':'password';$('reveal').textContent=show?'Hide':'Show';
 $('reveal').setAttribute('aria-pressed',String(show));
};
$('refresh-stay').onclick=()=>busy($('refresh-stay'),()=>access());
$('print-stay').onclick=()=>window.print();
$('leave').onclick=async()=>{
 requestNumber++;showLogin();login.reset();$('open-stay').disabled=true;
 try{sessionStorage.removeItem('ch_pending_id');sessionStorage.removeItem('ch_recent');}catch{}
 sync?.postMessage('changed');
 try{await api('/guest/logout',{});}
 catch{showLogin('Could not finish signing out. Close this browser or try again when connected.');}
 finally{$('open-stay').disabled=false;}
};
if(sync)sync.onmessage=()=>{requestNumber++;showLogin();login.reset();};
window.addEventListener('pagehide',()=>{requestNumber++;showLogin();login.reset();});
window.addEventListener('pageshow',e=>{if(e.persisted)access();});
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!$('stay-view').hidden)access();});
access();

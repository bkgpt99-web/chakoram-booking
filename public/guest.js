import {$,esc,money,today,plusDays,dateLabel,randomToken,api,message,busy} from './common.js';
import {timingControl,schedule,turnover,clock,MEAL_TIMES,GROUP_MIN,GROUP_MAX,groupBreakdown} from './stay.js?v=guest-20261218';
const timing=timingControl($('guest-timing'));
let groupMode=false,roomCount='1',individualGuests=2,groupGuests=null;
let config,search,results,selected,attempt,active,searchGeneration=0;
const roomDetails={deluxe:{image:'bedroom_side_towels.webp',tag:'COMFORT & CALM',text:'A comfortable room for an easy island stay, with a king bed and a spotless attached washroom.'},premium:{image:'bedroom_golden_bed.webp',tag:'A LITTLE MORE SPACE',text:'A spacious room with extra comfort and privacy. Unwind after a day exploring the islands.'}};
const dialog=$('booking-dialog');
function updateGuests(preferred){
 const q=+$('quantity').value,min=groupMode?GROUP_MIN:q;
 const max=groupMode?GROUP_MAX:Math.max(...(config?.room_types||[{max_guests:2}]).map(t=>t.max_guests))*q;
 const current=typeof preferred==='number'?preferred:(+$('guests').value||2);
 $('guests').innerHTML=Array.from({length:max-min+1},(_,i)=>`<option>${min+i}</option>`).join('');
 $('guests').value=String(Math.max(min,Math.min(current,max)));
}
function inputStay(){return {check_in:$('check-in').value,check_out:$('check-out').value,quantity:+$('quantity').value,guests:+$('guests').value,group_package:groupMode};}
function setMode(group){
 if(groupMode===group)return;
 if(group){
  roomCount=$('quantity').value;
  individualGuests=+$('guests').value;
 }else groupGuests=+$('guests').value;
 groupMode=group;
 $('room-mode').setAttribute('aria-pressed',String(!group));$('group-mode').setAttribute('aria-pressed',String(group));
 $('group-offer').hidden=!group;
 $('quantity').value=group?'6':roomCount;$('quantity').disabled=group;
 document.querySelector('.intro h1').textContent=group?'Stay together.':'Find your room.';
 document.querySelector('.stay-inclusions span').textContent=group?'Three meals included':'Standard or Room only';
 document.querySelector('.stay-inclusions span:nth-child(2)').textContent=group?'Pickup and drop included':'Transfers with Standard';
 updateGuests(group?(groupGuests??individualGuests):individualGuests);searchRooms();
}
$('room-mode').onclick=()=>setMode(false);
$('group-mode').onclick=()=>setMode(true);
function groupCard(r,stay,data){
 const available=r.available===6,bookable=available&&data.booking_open&&data.checkout_ready;
 const nights=data.nights,persons=stay.guests;
 return `<article class="room-card group-card"><div class="room-image"><img src="https://chakoramhomestay.in/assets/bedroom_golden_bed.webp" alt="Premium room at Chakoram Homestay" width="700" height="440"><span class="room-badge">EXCLUSIVE STAY</span></div>
 <div class="room-body"><div class="room-heading"><h3>Group package</h3><span class="availability">${available?'All 6 available':'Unavailable'}</span></div>
 <p class="room-desc">Reserve all five Deluxe rooms and the Premium room for your group. Breakfast, lunch, dinner, pickup and drop are included.</p>
 <div class="amenities"><span>${GROUP_MIN}–${GROUP_MAX} guests</span><span>All 6 rooms</span><span>Three meals</span><span>Pickup &amp; drop</span></div>
 <p>${groupBreakdown(persons,nights)}</p>
 ${available&&turnover(r.limits||{})?`<p class="timing-turn">${turnover(r.limits)}</p>`:''}
 <div class="room-price"><div><strong>${available?money(r.total_paise):'Try other dates'}</strong><small>${available?'Total for the whole stay':'All 6 rooms must be free every night.'}</small></div>
 ${bookable?'<button type="button" class="button" data-select="group">Book group package →</button>':'<a class="button secondary" href="https://wa.me/917679877907">Enquire</a>'}</div></div></article>`;
}
function setDates(){const params=new URLSearchParams(location.search);$('check-in').min=today();$('check-in').max=plusDays(today(),365);$('check-in').value=/^\d{4}-\d{2}-\d{2}$/.test(params.get('checkin')||'')&&params.get('checkin')>=today()?params.get('checkin'):plusDays(today(),1);$('check-out').value=/^\d{4}-\d{2}-\d{2}$/.test(params.get('checkout')||'')?params.get('checkout'):plusDays($('check-in').value,1);updateCheckoutDates();}
function updateCheckoutDates(){$('check-out').min=plusDays($('check-in').value,1);$('check-out').max=plusDays($('check-in').value,30);if($('check-out').value<=$('check-in').value||$('check-out').value>$('check-out').max)$('check-out').value=plusDays($('check-in').value,1);}
function roomRates(r,stay,data,available,bookable){
 if(!available)return '<div class="room-price"><strong class="sold-out">'+(r.fits?'No room for these dates':'More rooms needed')+'</strong><a class="button secondary" href="https://wa.me/917679877907">Enquire</a></div>';
 const variant=(quote,ep)=>`
 <div class="plan-option">
  <div><h4>${ep?'Room only':'Standard'}${ep?'<span>'+quote.percent+'% off</span>':''}</h4>
    <p>${ep?'No breakfast, pickup or drop':'Breakfast + airport or Haddo Jetty pickup and drop'}</p></div>
  <div class="plan-price"><strong>${money(quote.total_paise)}</strong>
  ${bookable?`<button type="button" class="button small${ep?' secondary':''}" data-select="${r.id}" data-plan="${ep?'ep':'cp'}" aria-label="Select ${esc(r.name)} · ${ep?'Room only':'Standard'}">Select →</button>`:''}</div>
 </div>`;
 return `<div class="plan-rates">${variant(r,false)}${r.room_only?variant(r.room_only,true):''}</div>
 <p class="plan-caption">Total for ${data.nights} night${data.nights===1?'':'s'} · ${stay.quantity} room${stay.quantity===1?'':'s'} · Taxes included</p>
 ${bookable?'':'<a class="button secondary" href="https://wa.me/917679877907">Enquire</a>'}`;
}
function planText(plan){
 return plan==='ep'?'Room only · No breakfast, pickup or drop':'Standard · Breakfast, airport or Haddo Jetty pickup and drop';
}
async function searchRooms(e){e?.preventDefault();const generation=++searchGeneration;const stay=inputStay();$('results').innerHTML='<p class="loading">Checking rooms for your stay…</p>';message('service-message','');
 try{const data=await api('/availability',stay);if(generation!==searchGeneration)return;search=stay;results=data;$('public-policy').textContent=data.policy;
 $('stay-label').textContent=`${dateLabel(stay.check_in)} – ${dateLabel(stay.check_out)} · ${data.nights} night${data.nights>1?'s':''}`;
 if(!data.booking_open||!data.checkout_ready)message('service-message','Online booking is currently paused. You can contact us to check rooms and arrange your stay.');
 $('results').innerHTML=data.rooms.map(r=>{if(r.id==='group')return groupCard(r,stay,data);const d=roomDetails[r.id];const available=r.available>=stay.quantity&&r.fits;const bookable=available&&data.booking_open&&data.checkout_ready;
 return `<article class="room-card"><div class="room-image"><img src="https://chakoramhomestay.in/assets/${d.image}" alt="${esc(r.name)} at Chakoram Homestay" width="700" height="440"><span class="room-badge">${d.tag}</span></div><div class="room-body"><div class="room-heading"><h3>${esc(r.name)}</h3><span class="availability">${r.available?`${r.available} available`:'Unavailable'}</span></div><p class="room-desc">${d.text}</p><div class="amenities"><span>Up to ${r.max_guests} guests / room</span><span>AC · Hot water</span></div>${roomRates(r,stay,data,available,bookable)}</div></article>`;}).join('');
 // Keep room selection usable when the existing website's photo host is unavailable.
 $('results').querySelectorAll('img').forEach(img=>{const hide=()=>{img.closest('.room-image').hidden=true;};img.addEventListener('error',hide);if(img.complete&&!img.naturalWidth)hide();});
 }catch(err){if(generation!==searchGeneration)return;$('results').innerHTML=`<div class="error-state"><h3>Let’s help you find a room.</h3><p>${esc(err.message)}</p><a class="button" href="https://wa.me/917679877907">Contact Chakoram</a></div>`;}
}
function showBooking(type,plan='cp'){
 if(JSON.stringify(inputStay())!==JSON.stringify(search)){searchRooms();return;}
 const room=results.rooms.find(r=>r.id===type);
 if(!room||(plan==='ep'&&!room.room_only))return;
 selected={...room,...(plan==='ep'?room.room_only:{}),rate_plan:type==='group'?'package':plan};
 timing.load(null,selected.limits);timing.breakfast(plan!=='ep');
 $('guest-form').elements.guest_note.placeholder=plan==='ep'?'Arrival details…':'Pickup location, transfer details…';
 attempt={request_key:crypto.randomUUID(),token:randomToken()};active=null;$('guest-form').hidden=false;$('confirmation').hidden=true;$('booking-title').textContent='Your stay, reserved directly.';
 $('booking-summary').innerHTML=`<strong>${esc(selected.name)} · ${search.quantity} room${search.quantity>1?'s':''}</strong><br>${dateLabel(search.check_in)} – ${dateLabel(search.check_out)}<br>${type==='group'?`${groupBreakdown(search.guests,results.nights)}<br>Three meals, pickup and drop`:`<strong>${planText(selected.rate_plan)}</strong><br>${search.guests} guest${search.guests>1?'s':''} · ${results.nights} night${results.nights>1?'s':''}`}<div class="price-line">Total ${money(selected.total_paise)}</div><span>Pay now ${money(selected.deposit_paise)}${selected.deposit_paise<selected.total_paise?` · Balance at property ${money(selected.total_paise-selected.deposit_paise)}`:''}</span>`;
 $('checkout-policy').textContent=results.policy;$('pay-button').textContent=`Pay ${money(selected.deposit_paise)}`;message('checkout-message','');dialog.showModal();}
let gatewayPromise;
function loadGateway(){if(window.Razorpay)return Promise.resolve();if(!gatewayPromise)gatewayPromise=new Promise((resolve,reject)=>{const script=document.createElement('script');script.src='https://checkout.razorpay.com/v1/checkout.js';script.onload=resolve;script.onerror=()=>{gatewayPromise=null;reject(new Error('Payment checkout could not load. Check your internet connection and try again.'));};document.head.append(script);});return gatewayPromise;}
function recentId(){
 try{
  sessionStorage.removeItem('ch_recent'); // Discard proof left by older checkout pages.
  return sessionStorage.getItem('ch_pending_id');
 }catch{return null;}
}
function saveActive(id){
 active={id};
 try{sessionStorage.setItem('ch_pending_id',id);}catch{}
 $('resume-banner').hidden=false;
}
let eraseTimer;
function forgetConfirmed(){
 clearTimeout(eraseTimer);
 if(!$('confirmation').hidden&&$('confirmation-pass')){
  if(active)api('/guest/forget-checkout',{id:active.id}).catch(()=>{});
  active=null;attempt=null;
  try{sessionStorage.removeItem('ch_pending_id');}catch{}
  $('resume-banner').hidden=true;
  $('confirmation').replaceChildren();
  $('guest-form').reset();
 }
}
dialog.addEventListener('close',forgetConfirmed);
window.addEventListener('pagehide',()=>{
 forgetConfirmed();dialog.close();$('guest-form').reset();
});
async function pollStatus(){if(!active)return;let data;for(let i=0;i<10;i++){data=await api('/status',active);if(data.booking.status!=='held')break;await new Promise(r=>setTimeout(r,1800));}renderConfirmation(data.booking);}
async function pay(e){e.preventDefault();await busy($('pay-button'),async()=>{try{
 const values=Object.fromEntries(new FormData(e.target));const data=await api('/checkout',{...values,...search,...attempt,...timing.read(),room_type:selected.id,rate_plan:selected.rate_plan,expected_total:selected.total_paise,expected_deposit:selected.deposit_paise,accepted_policy:results.policy,accept_terms:values.accept_terms==='on'});
 saveActive(data.booking.id);if(data.booking.status==='confirmed'){renderConfirmation(data.booking);return;}
 message('checkout-message',`Room held until ${new Date(data.booking.expires_at).toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit'})}. Complete payment to confirm.`);
 if(data.demo){const response=await api('/verify',{...active,razorpay_order_id:data.order_id,razorpay_payment_id:`pay_demo_${data.booking.id}`,razorpay_signature:'demo'});renderConfirmation(response.booking);return;}
 await loadGateway();
 const checkout=new window.Razorpay({key:data.key_id,order_id:data.order_id,amount:data.booking.deposit_paise,currency:'INR',name:'Chakoram Homestay',description:data.booking.reference,
 prefill:{name:values.guest_name,email:values.email,contact:values.phone},theme:{color:'#173f35'},modal:{ondismiss:()=>message('service-message','Payment was closed. Your temporary hold will expire automatically. Use Check booking status if money was debited.')},
 handler:async response=>{try{const verified=await api('/verify',{...active,...response});if(verified.processing){message('service-message','We are verifying your payment. Please keep this page open.');await pollStatus();}else renderConfirmation(verified.booking);}catch(err){message('service-message',`${err.message} If money was debited, check booking status before paying again.`,'error');}}});
 // Native modal dialogs sit above external checkout overlays; close ours first.
 dialog.close();checkout.open();
 checkout.on('payment.failed',()=>{message('service-message','Payment was not completed. Check your booking status before trying again.','error');});
 }catch(err){message('checkout-message',err.message,'error');if(['QUOTE_CHANGED','HOLD_EXPIRED','NO_AVAILABILITY'].includes(err.code)){timing.load(null,selected.limits);attempt={request_key:crypto.randomUUID(),token:randomToken()};}}});}
function renderConfirmation(b){$('guest-form').hidden=true;$('confirmation').hidden=false;$('booking-summary').innerHTML='';if(!dialog.open)dialog.showModal();
 const times=schedule(b);
 const good=b.status==='confirmed',review=b.status==='payment_review',pending=b.status==='held';
 $('booking-title').textContent=good?'Your stay is confirmed.':review?'Your payment needs a review.':pending?'Payment confirmation pending.':b.status==='cancelled'?'Reservation cancelled.':'Your room hold has expired.';
 $('confirmation').innerHTML=`<div class="confirmation-icon">${good?'✓':pending?'…':'!'}</div><p>${good?`We look forward to welcoming you, ${esc(b.guest_name)}.`:review?'Please contact Chakoram with your booking reference. Do not pay again.':pending?'If payment has been debited, please wait and check again. Do not make a second payment.':'Contact us if money was debited or you need help with this reservation.'}</p>${good?'<div class="guest-pass" id="confirmation-pass" role="status">Preparing your guest login…</div>':''}<table class="confirmation-table"><tr><td>Booking reference</td><td>${esc(b.reference)}</td></tr><tr><td>Room</td><td>${b.group_package?'Group package · 5 Deluxe + 1 Premium':`${esc(b.room_type==='mixed'?'Deluxe + Premium':b.room_type)} × ${b.quantity}`}</td></tr><tr><td>Check-in</td><td>${dateLabel(b.check_in)} · ${clock(times.arrival)} IST</td></tr><tr><td>Check-out</td><td>${dateLabel(b.check_out)} · ${clock(times.departure)} IST</td></tr>
 ${turnover(times)?`<tr><td>Room timings</td><td class="timing-turn">${turnover(times)}</td></tr>`:''}
 ${b.flexible_timing?`<tr><td>Flexible request</td><td>${clock(b.check_in_time)} to ${clock(b.check_out_time)} · Subject to availability. Confirm with Chakoram before arrival.</td></tr>`:''}
 ${!b.group_package?`<tr><td>Plan</td><td>${planText(b.meal_plan)}</td></tr>`:''}
 ${b.meal_plan!=='ep'?`<tr><td>Morning service</td><td>${MEAL_TIMES} IST${b.packed_breakfast?'<br><strong>Packed breakfast requested.</strong> Please confirm collection time with Chakoram.':''}</td></tr>`:''}
 ${b.group_package?`<tr><td>Group rate</td><td>${groupBreakdown(b.guests,b.nightly_rates.length)}</td></tr><tr><td>Included</td><td>Breakfast, lunch, dinner, pickup and drop</td></tr>`:''}<tr><td>Guests</td><td>${b.guests}</td></tr><tr><td>Total</td><td>${money(b.total_paise)}</td></tr>${b.discount_paise?`<tr><td>Discount</td><td>${money(b.discount_paise)}</td></tr><tr><td>Net total</td><td>${money(b.total_paise-b.discount_paise)}</td></tr>`:''}<tr><td>Payment received</td><td>${money(b.paid_paise)}</td></tr>${b.refunded_paise?`<tr><td>Refunded</td><td>${money(b.refunded_paise)}</td></tr>`:''}<tr><td>Balance${b.refunded_paise?' (contact property)':''}</td><td>${money(b.balance_paise??Math.max(0,b.total_paise-(b.discount_paise||0)-b.paid_paise+b.refunded_paise))}</td></tr></table><details class="policy-details"><summary>Cancellation terms agreed at booking</summary><p>${esc(b.policy)}</p></details><div class="confirmation-actions"><button class="button" id="print-booking">Print / save</button><a class="button secondary" href="https://wa.me/917679877907?text=${encodeURIComponent(`Hello Chakoram, regarding booking ${b.reference} (${b.check_in} to ${b.check_out}).`)}">Contact Chakoram</a>${pending||good?'<button class="button secondary" id="refresh-booking">Refresh booking</button>':''}</div>`;
 $('print-booking').onclick=()=>window.print();if($('refresh-booking'))$('refresh-booking').onclick=()=>resume();if(good){attempt=null;showPass(b);searchRooms();clearTimeout(eraseTimer);eraseTimer=setTimeout(()=>dialog.close(),600000);}}
async function showPass(b){
 const el=$('confirmation-pass');
 try{
  if(!active||active.id!==b.id)throw new Error();
  const result=await api('/guest/confirmation',active);
  if(!result.code||result.reference!==b.reference)throw new Error();
  el.innerHTML=`<strong>Guest login</strong>
   <p>Save your private code before closing. It works with your booking reference until 7 days after checkout.</p>
   <button type="button" class="button secondary small">Show private code</button>
   <span hidden>Private code: <b></b></span>
   <a href="/guest">Guest login →</a>`;
  const button=el.querySelector('button'),span=el.querySelector('span');
  button.onclick=()=>{
   span.hidden=!span.hidden;
   span.querySelector('b').textContent=span.hidden?'':result.code;
   button.textContent=span.hidden?'Show private code':'Hide private code';
  };
 }catch{el.textContent='Contact Chakoram for your guest login code.';}
}
async function resume(){
 try{
  const id=active?.id||recentId();
  if(!id)return;
  active={id};
  const data=await api('/status',active);renderConfirmation(data.booking);
 }catch(err){
  if(err.status===404){
   $('resume-banner').hidden=true;
   try{sessionStorage.removeItem('ch_pending_id');}catch{}
   message('service-message','This checkout link has ended. Use Guest login or contact Chakoram before paying again.');
  }else message('service-message',err.message,'error');
 }
}
$('search-form').addEventListener('submit',searchRooms);$('check-in').addEventListener('change',updateCheckoutDates);$('quantity').addEventListener('change',updateGuests);
$('search-form').addEventListener('change',()=>{if($('search-form').checkValidity())searchRooms();});
$('results').addEventListener('click',e=>{const button=e.target.closest('[data-select]');if(button)showBooking(button.dataset.select,button.dataset.plan);});$('close-booking').onclick=()=>dialog.close();$('guest-form').addEventListener('submit',pay);$('resume-booking').onclick=resume;
setDates();updateGuests();if(recentId())$('resume-banner').hidden=false;
try{config=await api('/config');$('demo-banner').hidden=!config.demo;if(config.payment_mode==='test'&&!config.demo){$('demo-banner').hidden=false;$('demo-banner').textContent='Test payments only · This is not a live booking service.';}$('public-policy').textContent=config.policy;updateGuests();}catch(err){message('service-message',err.message,'error');}
await searchRooms();

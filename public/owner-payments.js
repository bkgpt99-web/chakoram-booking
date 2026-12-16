import {stayLine,schedule,CHECK_OUT} from './stay.js?v=breakfast-20261216';
import {attachKpiCapture} from './kpi-capture.js?v=discount-20261215';
import {mealPlanLabel,stayNights} from './booking-tools.js';
import {attachSaleCalculator} from './owner-calculator.js';
import {$,esc,money,today,dateLabel,api,message,busy} from './common.js';
export function rupeesToPaise(value,blank=null){
 const s=String(value??'').trim();if(!s)return blank;
 if(!/^\d{1,8}(\.\d{1,2})?$/.test(s))throw new Error('Enter an amount with up to two decimal places.');
 const [whole,fraction='']=s.split('.'),paise=Number(whole)*100+Number(fraction.padEnd(2,'0'));
 if(paise>1000000000)throw new Error('Amount cannot exceed ₹1,00,00,000.');return paise;
}
export function bookingMoney(b){
 const sale=b.sale_amount_paise??(!b.owner_entry&&b.source==='website'?b.total_paise:null);
 const received=Math.max(0,b.paid_paise-b.refunded_paise)+(b.offline_received_paise||0);
 const discount=b.discount_paise||0,net=sale===null?null:sale-discount;
 return {sale,discount,net,received,balance:sale===null?null:Math.max(0,net-received)};
}
export function createOwnerPayments({onError,onChange,openBooking,showTab}){
 const state={payments:{offset:0,version:0},website:{offset:0,version:0}};
 let detail,detailVersion=0,receiptKey,selectedReceipt;
 const kpiCapture=attachKpiCapture($('payment-kpi'),{getBooking:()=>detail,getSale:()=>rupeesToPaise($('payment-sale-form').elements.sale.value)});
 $('payment-sale-form').elements.sale.addEventListener('input',()=>kpiCapture.total());
 const calculator=attachSaleCalculator($('payment-sale-calculator'),$('payment-sale-form').elements.sale,{getStay:()=>({nights:detail?stayNights(detail.check_in,detail.check_out):1,rooms:detail?.room_ids.length||1})});
 const filters=type=>{
  const f=Object.fromEntries(new FormData($(`${type}-filters`)));
  return {...f,limit:50,offset:state[type].offset};
 };
 const endpoint=type=>type==='website'?'website_report':'list';
 const get=(type,params)=>api(`/admin/payments/${endpoint(type)}?${new URLSearchParams(params)}`);
 const error=(id,e)=>{message(id,e.message,'error');if(e.status===401)onError(e);};
 function stats(type,r){
  const s=r.summary;
  $(type+'-summary').innerHTML=(type==='payments'?
   [['Balance to collect',money(s.balance_paise)],['Reservations',r.total],['Sale amount missing',s.unpriced]]:
   [['Website reservations',r.total],['Net booked value',money(s.sale_paise)],['Discounts',money(s.discount_paise)],['Received, net of refunds',money(s.received_paise)],['Confirmed balance due',money(s.balance_paise)]])
   .map(([label,value])=>`<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('');
 }
 function rows(type,r){
  $(`${type}-list`).innerHTML=r.rows.length?r.rows.map(b=>{
   const unpriced=b.sale_amount_paise===null;
   return `<article class="collection-row"><div class="collection-guest"><h3>${esc(b.guest_name)}</h3><p>${dateLabel(b.check_in)} → ${dateLabel(b.check_out)}</p><p>${esc(b.room_ids.join(', '))} · ${esc(b.reference)} · ${esc(b.source)}</p><p>${esc(stayLine(b))}</p><p>${esc(mealPlanLabel(b.meal_plan,b.meal_plan_note))}</p>${type==='website'?`<span class="badge">${esc(b.display_status.replaceAll('_',' '))}</span>`:''}</div><dl class="collection-amounts"><div><dt>Net sale</dt><dd>${unpriced?'Not entered':money(b.net_sale_paise)}</dd>${b.discount_paise?`<small>Discount ${money(b.discount_paise)}</small>`:''}</div><div><dt>Received</dt><dd>${money(b.received_paise)}</dd></div><div><dt>${b.status==='confirmed'?'Balance due':'Unpaid amount'}</dt><dd class="balance-amount">${unpriced?'—':money(b.balance_paise)}</dd></div></dl><button class="button ${type==='website'?'secondary ':''}small" data-payment="${esc(b.id)}">${unpriced?'Enter sale amount':b.balance_paise>0&&b.status==='confirmed'?'Collect payment':'Payment details'}</button></article>`;
  }).join(''):`<div class="empty-state">${type==='payments'?'No pending collections match this view.':'No guest website bookings match these filters.'}</div>`;
  const count=r.rows.length;
  $(`${type}-page`).textContent=r.total?`${r.offset+1}–${r.offset+count} of ${r.total}`:'0 reservations';
  $(`${type}-prev`).disabled=r.offset===0;$(`${type}-next`).disabled=r.offset+count>=r.total;
 }
 async function refresh(type='payments'){
  const version=++state[type].version;$(`${type}-list`).setAttribute('aria-busy','true');message(`${type}-message`,'');
  try{
   const r=await get(type,filters(type));if(version!==state[type].version)return;
   if(!r.rows.length&&r.total&&state[type].offset){state[type].offset=Math.max(0,Math.floor((r.total-1)/50)*50);return refresh(type);}
   stats(type,r);rows(type,r);
   if(type==='payments'){
    $('payment-reminders').checked=r.reminders_enabled;
    $('payment-device-status').textContent=`${r.device_count} alert ${r.device_count===1?'device':'devices'} connected. Reminders show guest names and the current balance. Before check-in, they also show the meal plan. ${r.device_count?'Manage devices in Alerts.':'Enable phone alerts in the Alerts tab to receive reminders.'}`;
   }
  }catch(e){if(version===state[type].version)error(`${type}-message`,e);}
  finally{if(version===state[type].version)$(`${type}-list`).removeAttribute('aria-busy');}
 }
 const form=$('payment-receipt-form'),fields=form.elements,saveButton=$('payment-save');
 let saving=false;
 function preview(){
  const output=$('payment-preview');
  const remaining=detail?.balance_paise||0;
  const automatic=fields.remainder.checked;
  fields.discount.readOnly=automatic;
  if(automatic)fields.discount.value='';
  saveButton.disabled=true;
  saveButton.textContent='Save payment';
  output.classList.remove('invalid');
  try{
   if(fields.amount.validity.badInput||fields.discount.validity.badInput)throw new Error('Enter an amount in rupees.');
   const paid=rupeesToPaise(fields.amount.value,0);
   fields.method.disabled=paid===0;
   if(paid>remaining)throw new Error('Received now exceeds the outstanding balance.');
   if(automatic)fields.discount.value=((remaining-paid)/100).toFixed(2);
   const discount=rupeesToPaise(fields.discount.value,0);
   const due=remaining-paid-discount;
   if(due<0)throw new Error('The payment and discount together exceed the balance by '+money(-due)+'.');
   if(!paid&&!discount){output.textContent='Balance due: '+money(remaining);return;}
   output.innerHTML=`<div>Net sale <b>${money(detail.net_sale_paise-discount)}</b></div><div>Total received <b>${money(detail.received_paise+paid)}</b></div><div>Balance after saving <b>${money(due)}</b></div>`;
   if(discount&&detail.kpi?.revenue_confirmed)output.innerHTML+='<small>Review the income and tax split in KPI details after this discount.</small>';
   saveButton.textContent=discount?(paid?'Save payment & discount':'Save discount'):'Save payment';
   saveButton.disabled=saving;
   return {paid,discount};
  }catch(err){output.textContent=err.message;output.classList.add('invalid');}
 }
 form.oninput=preview;
 fields.remainder.onchange=()=>{
  if(!fields.remainder.checked)fields.discount.value='';
  preview();
 };
 $('payment-full').onclick=()=>{
  fields.discount.value='';fields.remainder.checked=false;
  fields.amount.value=(detail.balance_paise/100).toFixed(2);preview();
 };
 function renderLedger(result){
  const methods={cash:'Cash',upi:'UPI',bank:'Bank transfer',ota:'OTA remittance',other:'Other'};
  const entries=[...result.receipts.map(r=>({...r,kind:'payment',label:methods[r.method]})),
    ...(result.discounts||[]).map(d=>({...d,kind:'discount',label:'Discount'}))];
  entries.sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at));
  $('payment-ledger').innerHTML=entries.length?entries.map(r=>`<article class="receipt-row ${r.voided_at?'receipt-void':''}">
   <div><strong>${esc(r.label)} · ${money(r.amount_paise)}</strong>
   <p>${new Date(r.created_at).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})} IST${r.note?` · ${esc(r.note)}`:''}</p>
   ${r.voided_at?`<p>Corrected: ${esc(r.void_reason)}</p>`:''}</div>
   ${r.voided_at?'<span class="badge">Voided</span>':`<button class="text-button" data-void="${r.id}" data-kind="${r.kind}" data-label="${esc(r.label)} · ${money(r.amount_paise)}">Correct ${r.kind}</button>`}
   </article>`).join(''):'<p class="muted">No manual payments or discounts yet.</p>';
 }
 function renderDetail(result){
  detail=result.booking;receiptKey=crypto.randomUUID();selectedReceipt=null;
  const b=detail,editable=b.status==='confirmed',website=b.source==='website'&&!b.owner_entry;
  $('payment-guest').textContent=b.guest_name;$('payment-stay').textContent=`${b.reference} · ${dateLabel(b.check_in)} – ${dateLabel(b.check_out)} · ${b.room_ids.join(', ')} · ${b.source} · ${stayNights(b.check_in,b.check_out)} nights · ${mealPlanLabel(b.meal_plan,b.meal_plan_note)}`;
  $('payment-stay').textContent+=' · '+stayLine(b);
  $('payment-detail-summary').innerHTML=[['Original sale',b.sale_amount_paise===null?'Not entered':money(b.sale_amount_paise)],
   ...(b.discount_paise?[['Discount',money(b.discount_paise)],['Net sale',money(b.net_sale_paise)]]:[]),['Received',money(b.received_paise)],['Balance',b.balance_paise===null?'Enter sale amount':money(b.balance_paise)]]
   .map(([label,value])=>`<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join('');
  $('payment-account-note').textContent=`Razorpay received (after refunds): ${money(b.gateway_received_paise)}. Recorded separately: ${money(b.offline_received_paise)}.${b.credit_paise?` Credit above the sale amount: ${money(b.credit_paise)}.`:''}${!editable?' This reservation is not confirmed. No new payments can be entered.':''}`;
  const price=$('payment-sale-form');price.hidden=website||!editable||b.group_package;price.elements.sale.value=b.sale_amount_paise===null?'':(b.sale_amount_paise/100).toFixed(2);calculator.reset();kpiCapture.load(b);
  form.hidden=!editable||!b.balance_paise;form.reset();
  fields.amount.max=fields.discount.max=(b.balance_paise/100).toFixed(2);
  preview();renderLedger(result);
  $('payment-correction-form').hidden=true;
 }
 async function open(id){
  const version=++detailVersion;message('payment-detail-message','');
  try{const result=await api(`/admin/payments/booking?id=${encodeURIComponent(id)}`);if(version!==detailVersion)return;renderDetail(result);if(!$('payment-dialog').open)$('payment-dialog').showModal();}
  catch(e){onError(e);}
 }
 async function save(action,payload,button){
  if(saving)return;
  saving=true;
  try{await busy(button,async()=>{
   try{const result=await api(`/admin/payments/${action}`,{id:detail.id,revision:detail.owner_revision,...payload});renderDetail(result);
    const status=action==='discount'?`${payload.amount_paise?'Payment and discount':'Discount'} saved. Balance: ${money(detail.balance_paise)}.`:
      action==='void_discount'?'Discount reversed.':'Payment details saved.';
    message('payment-detail-message',status,'success');$('payment-dialog').scrollTop=0;await onChange();}
   catch(e){error('payment-detail-message',e);if(e.code==='PAYMENT_STALE'){const id=detail.id;await open(id);message('payment-detail-message','Details were updated elsewhere. Review the refreshed amounts before saving.','error');}}
  });}finally{saving=false;if(detail)preview();}
 }
 function refreshVisible(){return Promise.all(['payments','website'].filter(t=>!$(`tab-${t}`).hidden).map(refresh));}
 for(const type of ['payments','website']){
  $(`${type}-filters`).onsubmit=e=>{e.preventDefault();state[type].offset=0;refresh(type);};
  $(`${type}-prev`).onclick=()=>{state[type].offset=Math.max(0,state[type].offset-50);refresh(type);};
  $(`${type}-next`).onclick=()=>{state[type].offset+=50;refresh(type);};
  $(`${type}-list`).onclick=e=>{const b=e.target.closest('[data-payment]');if(b)open(b.dataset.payment);};
 }
 $('payment-reminders').onchange=async e=>{
  const el=e.target;el.disabled=true;
  try{await api('/admin/payments/settings',{enabled:el.checked});message('payments-message',el.checked?'Reminders enabled for 9:00 a.m. IST, one day before check-in and checkout.':'Payment reminders paused.','success');}
  catch(err){el.checked=!el.checked;error('payments-message',err);}finally{el.disabled=false;}
 };
 $('payment-alerts-link').onclick=()=>showTab('overview');
 $('close-payment').onclick=()=>{$('payment-dialog').close();detailVersion++;};
 $('payment-view-booking').onclick=()=>{$('payment-dialog').close();openBooking(detail.id);};
 $('payment-sale-form').onsubmit=e=>{e.preventDefault();try{save('save_sale',{sale_amount_paise:rupeesToPaise(e.target.elements.sale.value),kpi:kpiCapture.read()},e.submitter);}catch(err){error('payment-detail-message',err);}};
 form.onsubmit=e=>{
  e.preventDefault();const values=preview();if(!values||saving)return;
  const {paid,discount}=values;
  save(discount?'discount':'receipt',{request_key:receiptKey,amount_paise:paid,note:fields.note.value,
    ...(paid?{method:fields.method.value}:{}),...(discount?{discount_paise:discount}:{})},saveButton);
 };
 $('payment-ledger').onclick=e=>{
  const button=e.target.closest('[data-void]');if(!button)return;
  selectedReceipt=button.dataset;
  const correction=$('payment-correction-form');
  $('correction-target').textContent='Correct '+selectedReceipt.label;
  correction.hidden=false;correction.elements.reason.value='';correction.elements.reason.focus();
 };
 $('payment-correction-form').onsubmit=e=>{
  e.preventDefault();if(!selectedReceipt)return;
  const isDiscount=selectedReceipt.kind==='discount';
  save(isDiscount?'void_discount':'void',{[isDiscount?'discount_id':'receipt_id']:selectedReceipt.void,reason:e.target.elements.reason.value},e.submitter);
 };
 $('cancel-payment-correction').onclick=()=>{$('payment-correction-form').hidden=true;selectedReceipt=null;};
 $('export-website').onclick=()=>busy($('export-website'),async()=>{
  try{
   const query={...filters('website'),limit:100,offset:0},all=[];let result;
   do{result=await get('website',query);all.push(...result.rows.map(b=>({...b,scheduled_arrival:schedule(b).arrival,scheduled_departure:schedule(b).departure,checkout_by:schedule(b).mandatory_checkout?CHECK_OUT:''})));query.offset+=result.rows.length;}while(result.rows.length&&all.length<result.total);
   const cols=['reference','guest_name','check_in','check_out','group_package','packed_breakfast','scheduled_arrival','scheduled_departure','checkout_by','meal_plan','meal_plan_note','room_ids','display_status','sale_amount_paise','discount_paise','net_sale_paise','received_paise','balance_paise','created_at'];
   const cell=v=>`"${String(v??'').replace(/^[\s]*[=+@-]/,"'$&").replaceAll('"','""')}"`;
   const csv=[cols.map(k=>k.replace('_paise','_INR')), ...all.map(b=>cols.map(k=>k.endsWith('_paise')?(b[k]===null?'':(b[k]/100).toFixed(2)):b[k]))].map(row=>row.map(cell).join(',')).join('\r\n');
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}));a.download=`Chakoram-website-bookings-${today()}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
   message('website-message',`Exported ${all.length} website reservations.`,'success');
  }catch(e){error('website-message',e);}
 });
 document.addEventListener('visibilitychange',()=>{if(!document.hidden&&!$('workspace').hidden)refreshVisible();});
 return {open,refresh,refreshVisible};
}

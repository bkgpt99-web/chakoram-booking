// Port Blair wall-clock times. No browser time-zone conversion.
export const GROUP_RATE=284000;
export const GROUP_MIN=1, GROUP_MAX=16;
export const GROUP_NIGHTLY_MIN=3408000; // paise for the whole property
export function groupNightly(guests){
 return Math.max(GROUP_NIGHTLY_MIN,GROUP_RATE*guests);
}
export function groupBreakdown(guests,nights){
 const people=`${Number(guests)} ${guests===1?'guest':'guests'}`;
 const rate=groupNightly(guests)===GROUP_NIGHTLY_MIN
   ?`${people} · ₹34,080 nightly minimum`:`₹2,840 × ${people}`;
 return `${rate} × ${Number(nights)} ${nights===1?'night':'nights'}`;
}
export const GROUP_MEALS='Group · Breakfast, lunch, dinner, pickup and drop';
export const CHECK_IN='12:00', CHECK_OUT='10:00';
export const MEAL_TIMES='Tea from 6:00 am · Breakfast 7:30–9:00 am';
export const FULL_HANDOVER='All six rooms change guests. Arrange extra housekeeping for noon or agree a 1:00 pm check-in with the arriving guests.';
export function clock(time){
 const [h,m]=String(time).split(':').map(Number);
 if(h===12&&m===0)return '12 noon';
 return `${h%12||12}:${String(m).padStart(2,'0')} ${h>=12?'pm':'am'}`;
}
export const CHECKOUT_NOTICE='Mandatory checkout by '+clock(CHECK_OUT);
export function schedule(b){
 const s=b.stay_schedule||{};
 return {...s,arrival:s.arrival||b.check_in_time||CHECK_IN,departure:s.departure||b.check_out_time||CHECK_OUT};
}
export function turnover(s){
 const notes=[];
 if(s.early_blocked)notes.push('Previous guests depart that morning. Check-in from '+clock(CHECK_IN)+'.');
 if(s.mandatory_checkout)notes.push((s.full_house?'Full house on checkout day. ':'Next guest arriving. ')+CHECKOUT_NOTICE+'.');
 return notes.join(' ');
}
export function stayLine(b){
 const s=schedule(b);
 return `${b.group_package?'Group package · ':''}Check-in ${clock(s.arrival)} · Checkout ${clock(s.departure)}${b.flexible_timing?' · Flexible request':''}${s.mandatory_checkout?' · '+CHECKOUT_NOTICE:''}${b.packed_breakfast?' · Packed breakfast requested':''}`;
}
// Pass only confirmed stays and unexpired payment holds. A stayover is not a room to clean.
export function fullChangeover(stays,date,arrivingRooms=[]){
 const leaving=new Set(),arriving=new Set(arrivingRooms);
 for(const b of stays){
  if(b.check_out===date)for(const id of b.room_ids)leaving.add(id);
  if(b.check_in===date)for(const id of b.room_ids)arriving.add(id);
 }
 return leaving.size===6&&arriving.size===6;
}
export function timingControl(root,{owner=false}={}){
 root.innerHTML=`<div class="timing-top"><strong>Stay times · IST</strong>
   <label><input type="checkbox" data-flex>Flexible check-in / checkout</label></div>
   <div class="timing-fields" hidden><label>Check-in time<input type="time" data-arrival required></label>
    <label>Checkout time<input type="time" data-departure required></label></div>
   <p class="timing-summary"></p><p class="timing-turn" role="status" hidden></p>
   ${owner?`<div class="shift-hint" hidden><p>${FULL_HANDOVER}</p>
     <button type="button" class="text-button" data-later>Set check-in to 1:00 pm</button></div>`:''}
   <div class="meal-service"><p>${MEAL_TIMES}${owner?' · Check the meal plan':''}</p>
    <label><input type="checkbox" data-packed>${owner?'Packed breakfast requested':'Request packed breakfast for an early departure'}</label>
    <p class="packed-hint" hidden>${owner?'Confirm the collection time with the guest.':'Please add your departure time in Special requests. We’ll confirm collection with you.'}</p>
   </div>`;
 const el=selector=>root.querySelector(selector);
 const flex=el('[data-flex]'),arrival=el('[data-arrival]'),departure=el('[data-departure]'),packed=el('[data-packed]');
 let rules={};
 function update(){
  el('.timing-fields').hidden=arrival.disabled=departure.disabled=!flex.checked;
  arrival.min=rules.early_blocked?CHECK_IN:'00:00';
  departure.max=rules.mandatory_checkout?CHECK_OUT:'23:59';
  el('.timing-summary').textContent=flex.checked?
    'Flexible times are subject to availability. For a same-room handover, checkout is by '+clock(CHECK_OUT)+' and check-in starts at '+clock(CHECK_IN)+'.':
    'Check-in '+clock(CHECK_IN)+' · Checkout '+clock(CHECK_OUT);
  const warning=el('.timing-turn');
  warning.textContent=turnover(rules);warning.hidden=!warning.textContent;
  el('.packed-hint').hidden=!packed.checked;
  if(owner){
   el('.shift-hint').hidden=!rules.full_changeover;
   el('[data-later]').hidden=flex.checked&&arrival.value>='13:00';
  }
 }
 flex.addEventListener('change',update);packed.addEventListener('change',update);
 if(owner){
  arrival.addEventListener('change',update);
  el('[data-later]').onclick=()=>{flex.checked=true;arrival.value='13:00';update();arrival.focus();};
 }
 return {
  load(b={},limits={}){
   const s=schedule(b||{});
   flex.checked=!!b?.flexible_timing;packed.checked=!!b?.packed_breakfast;
   arrival.value=s.arrival.slice(0,5);departure.value=s.departure.slice(0,5);
   rules=limits;update();
  },
  breakfast(included){
   el('.meal-service').hidden=!included;
   if(!included){packed.checked=false;update();}
  },
  limits(next){rules=next;update();},
  read(){
   return {flexible_timing:flex.checked,packed_breakfast:packed.checked,
     check_in_time:flex.checked?arrival.value:CHECK_IN,check_out_time:flex.checked?departure.value:CHECK_OUT};
  }
 };
}

// Times are Port Blair wall-clock times, regardless of the viewer's timezone.
export const GROUP_RATE=284000;
export const GROUP_MEALS='Group · Breakfast, lunch, dinner, pickup and drop';
export function clock(time){
 const [h,m]=String(time).split(':').map(Number);
 return `${h%12||12}:${String(m).padStart(2,'0')} ${h>=12?'pm':'am'}`;
}
export function schedule(b){
 const s=b.stay_schedule||{};
 return {arrival:s.arrival||b.check_in_time||'11:00',departure:s.departure||b.check_out_time||'08:00',...s};
}
export function turnover(s){
 const notes=[];
 if(s.early_blocked)notes.push('Previous guests depart that morning. Check-in from 11:00 am.');
 if(s.mandatory_checkout)notes.push((s.full_house?'Full house on checkout day. ':'Next guest arriving. ')+'Mandatory checkout by 8:00 am.');
 return notes.join(' ');
}
export function stayLine(b){
 const s=schedule(b);
 return `${b.group_package?'Group package · ':''}Check-in ${clock(s.arrival)} · Checkout ${clock(s.departure)}${b.flexible_timing?' · Flexible request':''}${s.mandatory_checkout?' · Mandatory checkout by 8:00 am':''}`;
}
export function timingControl(root){
 root.innerHTML=`<div class="timing-top"><strong>Stay times · IST</strong>
   <label><input type="checkbox" data-flex>Flexible check-in / checkout</label></div>
   <div class="timing-fields" hidden><label>Check-in time<input type="time" data-arrival required></label>
    <label>Checkout time<input type="time" data-departure required></label></div>
   <p class="timing-summary"></p><p class="timing-turn" role="status" hidden></p>`;
 const el=selector=>root.querySelector(selector);
 const flex=el('[data-flex]'),arrival=el('[data-arrival]'),departure=el('[data-departure]');
 let rules={};
 function update(){
  el('.timing-fields').hidden=arrival.disabled=departure.disabled=!flex.checked;
  arrival.min=rules.early_blocked?'11:00':'00:00';
  departure.max=rules.mandatory_checkout?'08:00':'23:59';
  el('.timing-summary').textContent=flex.checked?
    'Flexible times depend on availability. If the room changes guests that day, checkout is by 8:00 am and check-in starts at 11:00 am.':
    'Check-in 11:00 am · Checkout 8:00 am';
  const warning=el('.timing-turn');
  warning.textContent=turnover(rules);warning.hidden=!warning.textContent;
 }
 flex.addEventListener('change',update);
 return {
  load(b={},limits={}){
   const s=schedule(b||{});
   flex.checked=!!b?.flexible_timing;arrival.value=s.arrival.slice(0,5);departure.value=s.departure.slice(0,5);
   rules=limits;update();
  },
  limits(next){rules=next;update();},
  read(){
   return {flexible_timing:flex.checked,check_in_time:flex.checked?arrival.value:'11:00',check_out_time:flex.checked?departure.value:'08:00'};
  }
 };
}

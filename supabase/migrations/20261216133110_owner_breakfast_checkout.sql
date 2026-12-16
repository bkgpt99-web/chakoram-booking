-- Timings use the hotel's local clock (Asia/Kolkata). Only upcoming STANDARD
-- boundaries change. Leave completed stays, in-progress arrivals and flexible
-- requests as recorded. No price, guest, date or payment fields are reassigned.
begin;
set local lock_timeout='5s';
-- Acquire the same lock as availability/booking writers before changing defaults.
do $$ begin perform 1 from public.ch_settings where id=1 for update; end $$;
alter table public.ch_bookings
 alter column check_in_time set default time '12:00',
 alter column check_out_time set default time '10:00',
 add column if not exists packed_breakfast boolean not null default false;

do $$
declare today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 update public.ch_bookings
 set check_in_time=case when check_in>today then time '12:00' else check_in_time end,
     check_out_time=time '10:00'
 where not flexible_timing and check_out>today and (status='confirmed' or (status='held' and expires_at>now()))
   and coalesce(kpi->>'stay_status','') not in ('checked_out','no_show')
   and (check_in_time,check_out_time)=(time '11:00',time '08:00');
end $$;

create or replace function public.ch_stay_times(p jsonb)
returns time[] language plpgsql immutable security invoker set search_path=public,pg_temp as $$
begin
 if p?'packed_breakfast' and jsonb_typeof(p->'packed_breakfast') is distinct from 'boolean' then raise exception 'BREAKFAST_INVALID';end if;
 if p?'flexible_timing' and jsonb_typeof(p->'flexible_timing') is distinct from 'boolean' then raise exception 'STAY_TIME_INVALID';end if;
 if not coalesce((p->>'flexible_timing')::boolean,false) then return array[time '12:00',time '10:00'];end if;
 if coalesce(p->>'check_in_time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
 or coalesce(p->>'check_out_time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
 then raise exception 'STAY_TIME_INVALID';end if;
 return array[(p->>'check_in_time')::time,(p->>'check_out_time')::time];
end $$;

create or replace function public.ch_validate_turnover(a date,z date,ids text[],ignore_id uuid,times time[])
returns void language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare rules jsonb;
begin
 if times[1]>=time '12:00' and times[2]<=time '10:00' then return;end if;
 rules:=ch_stay_limits(a,z,ids,ignore_id);
 if times[1]<time '12:00' and (rules->>'early_blocked')::boolean then raise exception 'STAY_EARLY_BLOCKED';end if;
 if times[2]>time '10:00' and (rules->>'mandatory_checkout')::boolean then raise exception 'STAY_LATE_BLOCKED';end if;
end $$;

create or replace function public.ch_schedule(b public.ch_bookings)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 with current_stay as (
  select (now() at time zone 'Asia/Kolkata')::date today,
    (b.status='confirmed' or (b.status='held' and b.expires_at>now()))
    and coalesce(b.kpi->>'stay_status','') not in ('checked_out','no_show') as active
 ), limits as (
  select case when active and b.check_out>=today
    then ch_stay_limits(b.check_in,b.check_out,b.room_ids,b.id)
      || case when b.check_in<today then '{"early_blocked":false}'::jsonb else '{}'::jsonb end
    else '{"mandatory_checkout":false,"full_house":false,"early_blocked":false}'::jsonb end as rules
  from current_stay
 )
 select rules||jsonb_build_object(
  'arrival',to_char(case when (rules->>'early_blocked')::boolean then greatest(b.check_in_time,time '12:00') else b.check_in_time end,'HH24:MI'),
  'departure',to_char(case when (rules->>'mandatory_checkout')::boolean then least(b.check_out_time,time '10:00') else b.check_out_time end,'HH24:MI'))
 from limits;
$$;

create or replace function public.ch_stay_engine(p_action text,p_input jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 s ch_settings%rowtype; b ch_bookings%rowtype; a date; z date; q integer; g integer;
 times time[]; is_group boolean; packed boolean; ids text[]; quote jsonb; result jsonb; total integer; dep integer;
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 if p_action not in ('availability','hold','manual') then
  result:=ch_engine(p_action,p_input);
  if p_action in ('get_booking','captured','attach_order','refund','admin_cancel','admin_sync') then
   select * into b from ch_bookings where id=(result->>'id')::uuid;
   if found then result:=result||jsonb_build_object('stay_schedule',ch_schedule(b));end if;
  elsif p_action='admin_dashboard' then
   result:=jsonb_set(result,'{bookings}',ch_stay_rows(result->'bookings'));
  end if;
  return result;
 end if;
 select * into s from ch_settings where id=1 for update;
 a:=(p_input->>'check_in')::date;z:=(p_input->>'check_out')::date;
 q:=(p_input->>'quantity')::integer;g:=(p_input->>'guests')::integer;
 is_group:=coalesce(p_input->>'room_type'='group',false) or p_input->'group_package' is not distinct from 'true'::jsonb;
 if is_group then
  if q is distinct from 6 or g is null or g not between 1 and 16 then raise exception 'GROUP_SIZE';end if;
  if a is null or z is null or a<today or a>today+365 or z<=a or z>a+30 then raise exception 'INVALID_DATES_OR_GUESTS';end if;
  quote:=ch_group_quote(a,z,g);
  total:=(quote->>'total_paise')::integer;
  dep:=ceil(total::numeric*s.deposit_percent/100)::integer;
  ids:=array(select id from unnest(ch_available_rooms('deluxe',a,z)||ch_available_rooms('premium',a,z)) id order by id);
 end if;
 if p_action='availability' then
  if is_group then
   return jsonb_build_object('rooms',jsonb_build_array(quote||jsonb_build_object('deposit_paise',dep,
     'available',case when cardinality(ids)=6 then 6 else 0 end,'limits',ch_stay_limits(a,z,ids))),
    'nights',z-a,'deposit_percent',s.deposit_percent,'booking_open',s.booking_open and s.policy_reviewed,'policy',s.cancellation_policy);
  end if;
  result:=ch_engine('availability',p_input);
  return jsonb_set(result,'{rooms}',(select jsonb_agg(x||jsonb_build_object('limits',
    ch_stay_limits(a,z,(ch_available_rooms(x->>'id',a,z))[1:q])) order by ord)
    from jsonb_array_elements(result->'rooms') with ordinality t(x,ord)));
 end if;
 times:=ch_stay_times(p_input);packed:=coalesce((p_input->>'packed_breakfast')::boolean,false);
 select * into b from ch_bookings where request_key=(p_input->>'request_key')::uuid;
 if found then
  if (p_input->>'token_hash') is distinct from b.token_hash or b.group_package<>is_group or b.packed_breakfast<>packed or
    (b.check_in_time,b.check_out_time,b.flexible_timing) is distinct from
    (times[1],times[2],coalesce((p_input->>'flexible_timing')::boolean,false)) or
    (is_group and (b.check_in,b.check_out,b.guests) is distinct from (a,z,g)) then raise exception 'INVALID_REQUEST';end if;
  if b.status='held' and b.expires_at<=now() then raise exception 'HOLD_EXPIRED';end if;
 elsif is_group then
  if p_action='hold' and not(s.booking_open and s.policy_reviewed) then raise exception 'BOOKING_CLOSED';end if;
  if cardinality(ids)<>6 then raise exception 'NO_AVAILABILITY';end if;
  if (p_input->>'expected_total')::integer is distinct from total or
     (p_input->>'expected_deposit')::integer is distinct from dep or
     p_input->>'accepted_policy' is distinct from s.cancellation_policy then raise exception 'QUOTE_CHANGED';end if;
  perform ch_validate_turnover(a,z,ids,null,times);
  insert into ch_bookings(id,reference,request_key,token_hash,room_type,room_ids,check_in,check_out,guests,guest_name,email,phone,guest_note,
   total_paise,deposit_paise,nightly_rates,policy,status,source,expires_at,group_package,meal_plan,meal_plan_note,flexible_timing,check_in_time,check_out_time,packed_breakfast)
  values((p_input->>'id')::uuid,p_input->>'reference',(p_input->>'request_key')::uuid,p_input->>'token_hash',null,ids,a,z,g,
   p_input->>'guest_name',p_input->>'email',p_input->>'phone',coalesce(p_input->>'guest_note',''),total,dep,quote->'nightly_rates',s.cancellation_policy,
   case when p_action='manual' then 'confirmed' else 'held' end,
   case when p_action='manual' then coalesce(p_input->>'source','phone') else 'website' end,now()+interval '15 minutes',true,
   'package',quote->>'inclusions',coalesce((p_input->>'flexible_timing')::boolean,false),times[1],times[2],packed) returning * into b;
  insert into ch_audit(action,details) values(p_action,jsonb_build_object('id',b.id,'rooms',ids,'group_package',true));
 else
  result:=ch_engine(p_action,p_input);
  select * into strict b from ch_bookings where id=(result->>'id')::uuid;
  if packed or coalesce((p_input->>'flexible_timing')::boolean,false) then
   perform ch_validate_turnover(a,z,b.room_ids,b.id,times);
   update ch_bookings set flexible_timing=coalesce((p_input->>'flexible_timing')::boolean,false),packed_breakfast=packed,check_in_time=times[1],check_out_time=times[2] where id=b.id returning * into b;
  end if;
 end if;
 return to_jsonb(b)||jsonb_build_object('stay_schedule',ch_schedule(b));
end $$;

create or replace function public.ch_owner_booking(p_input jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 s ch_settings%rowtype; b ch_bookings%rowtype; v_room_type text; capacity integer;
 a date; z date; ids text[]; q integer; g integer; total integer; nightly jsonb;
 v_id uuid; v_name text; v_email text; v_phone text; v_note text; v_source text;
 v_group boolean; packed boolean; quote jsonb; times time[]; flexible boolean; previous ch_bookings%rowtype;
 v_sale integer;v_advance integer;v_plan text;v_plan_note text;
 editing boolean:=coalesce(p_input->>'id','')<>'';
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 -- Same lock used by public checkout, cancellation and bulk inventory changes.
 select * into s from ch_settings where id=1 for update;
 a:=(p_input->>'check_in')::date; z:=(p_input->>'check_out')::date;
 if a is null or z is null or a<today-365 or a>today+365 or z<=a or z>a+30
   then raise exception 'OWNER_INVALID_DATES'; end if;
 if jsonb_typeof(p_input->'room_ids') is distinct from 'array' then raise exception 'INVALID_ROOMS'; end if;
 select array_agg(value order by value) into ids from jsonb_array_elements_text(p_input->'room_ids');
 q:=coalesce(cardinality(ids),0);
 if q<1 or q>6 or q<>(select count(distinct x) from unnest(ids) x) or
   exists(select 1 from unnest(ids) x where not exists(select 1 from ch_rooms where id=x))
   then raise exception 'INVALID_ROOMS'; end if;
 -- Room IDs are authoritative. NULL type explicitly denotes a mixed allocation;
 -- it is never inserted into the sellable room-type catalogue.
 select case when count(distinct r.room_type)=1 then min(r.room_type) else null end,
   sum(t.max_guests)::integer into v_room_type,capacity
 from ch_rooms r join ch_room_types t on t.id=r.room_type where r.id=any(ids);
 g:=nullif(p_input->>'guests','')::integer;
 if editing then
   select * into previous from ch_bookings where id=(p_input->>'id')::uuid for update;
   if not found then raise exception 'NOT_FOUND';end if;
 end if;
 v_group:=coalesce((p_input->>'group_package')::boolean,previous.group_package,false);
 if editing and v_group<>previous.group_package then raise exception 'GROUP_LOCKED';end if;
 if v_group then
   if q<>6 or g is null or g not between 1 and 16 then raise exception 'GROUP_SIZE';end if;
   quote:=ch_group_quote(a,z,g);
   total:=(quote->>'total_paise')::integer;nightly:=quote->'nightly_rates';
   if editing and not previous.owner_entry and
     (g<>previous.guests or z-a<>previous.check_out-previous.check_in) then raise exception 'GROUP_LOCKED';end if;
   if editing and total < previous.offline_received_paise+greatest(0,previous.paid_paise-previous.refunded_paise)+previous.discount_paise
     then raise exception 'PAYMENT_INVALID_SALE';end if;
   p_input:=p_input||jsonb_build_object('meal_plan','package','meal_plan_note',quote->>'inclusions','sale_amount_paise',total);
 elsif g is not null and (g<q or g>capacity) then raise exception 'INVALID_ROOM_OR_GUESTS'; end if;
 if p_input?'packed_breakfast' and jsonb_typeof(p_input->'packed_breakfast') is distinct from 'boolean' then raise exception 'BREAKFAST_INVALID';end if;
 packed:=coalesce((p_input->>'packed_breakfast')::boolean,previous.packed_breakfast,false);
 if editing and not p_input?'flexible_timing' then
   flexible:=previous.flexible_timing;times:=array[previous.check_in_time,previous.check_out_time];
 else
   times:=ch_stay_times(p_input);flexible:=coalesce((p_input->>'flexible_timing')::boolean,false);
 end if;
 -- Preserve past standard timings on unrelated edits.
 if editing and not flexible and not previous.flexible_timing then
   if a=previous.check_in and a<=today then times[1]:=previous.check_in_time;end if;
   if z=previous.check_out and z<today then times[2]:=previous.check_out_time;end if;
 end if;
 v_name:=trim(coalesce(p_input->>'guest_name',''));
 v_email:=trim(coalesce(p_input->>'email',''));v_phone:=trim(coalesce(p_input->>'phone',''));
 v_note:=trim(coalesce(p_input->>'guest_note',''));v_source:=p_input->>'source';
 if length(v_name)<1 or length(v_name)>100 or length(v_email)>180 or length(v_phone)>22 or length(v_note)>500
   then raise exception 'OWNER_INVALID_GUEST'; end if;
 if v_source is null or v_source not in ('Direct','phone','walk-in','Booking.com','Agoda','Airbnb','Expedia','MMT/Goibibo','OTA','Other','website')
   then raise exception 'INVALID_REQUEST'; end if;
 v_plan:=nullif(p_input->>'meal_plan','');v_plan_note:=trim(coalesce(p_input->>'meal_plan_note',''));
 if coalesce(jsonb_typeof(p_input->'meal_plan'),'null') not in ('null','string')
   or coalesce(jsonb_typeof(p_input->'meal_plan_note'),'null') not in ('null','string')
   or (v_plan is not null and v_plan not in ('ep','cp','ap','package')) or length(v_plan_note)>200
   then raise exception 'OWNER_INVALID_PLAN';end if;
 if editing then
   v_id:=(p_input->>'id')::uuid;
   b:=previous;
   if b.owner_revision is distinct from (p_input->>'revision')::integer then raise exception 'OWNER_STALE'; end if;
   if b.status<>'confirmed' then raise exception 'OWNER_BOOKING_LOCKED'; end if;
   -- Older open tabs may omit these fields: preserve saved plans in that case.
   if not (p_input ? 'meal_plan') then v_plan:=b.meal_plan;end if;
   if not (p_input ? 'meal_plan_note') then v_plan_note:=b.meal_plan_note;end if;
   if v_plan is distinct from 'package' then v_plan_note:='';end if;
   if ((b.source='website' or b.order_id is not null or b.payment_id is not null) and v_source<>b.source)
     or (v_source='website' and b.source<>'website') then raise exception 'OWNER_SOURCE_LOCKED'; end if;
 else
   v_id:=(p_input->>'request_key')::uuid;
   v_sale:=(p_input->>'sale_amount_paise')::integer;
   v_advance:=coalesce((p_input->>'advance_paise')::integer,0);
   if v_sale<0 or v_sale>1000000000 or v_advance<0 or v_advance>1000000000 or
     (v_advance>0 and (v_sale is null or v_advance>v_sale)) then raise exception 'PAYMENT_INVALID_SALE'; end if;
   if v_id is null or v_source='website' then raise exception 'INVALID_REQUEST'; end if;
   if v_plan is distinct from 'package' then v_plan_note:='';end if;
   select * into b from ch_bookings where request_key=v_id;
   if found then
     if b.packed_breakfast<>packed or (b.group_package,b.flexible_timing,b.check_in_time,b.check_out_time) is distinct from (v_group,flexible,times[1],times[2])
       then raise exception 'OWNER_REQUEST_REUSED'; end if;
     if not b.owner_entry or (b.guest_name,b.email,b.phone,b.guest_note,b.source,b.room_ids,b.check_in,b.check_out,b.guests,b.meal_plan,b.meal_plan_note)
       is distinct from (v_name,v_email,v_phone,v_note,v_source,ids,a,z,g,v_plan,v_plan_note) then raise exception 'OWNER_REQUEST_REUSED'; end if;
     if b.sale_amount_paise is distinct from v_sale or
       coalesce((select amount_paise from ch_booking_receipts where id=v_id),0)<>v_advance
       then raise exception 'OWNER_REQUEST_REUSED'; end if;
     return to_jsonb(b)-'token_hash'-'request_key';
   end if;
 end if;
 if exists(select 1 from ch_bookings other where other.id<>v_id and other.room_ids && ids
   and other.check_in<z and other.check_out>a and
   (other.status='confirmed' or (other.status='held' and other.expires_at>now())))
   then raise exception 'RESERVATION_CONFLICT'; end if;
 if not editing or (b.check_in,b.check_out,b.room_ids,b.check_in_time,b.check_out_time)
   is distinct from (a,z,ids,times[1],times[2]) then
   perform ch_validate_turnover(a,z,ids,v_id,times);
 end if;
 if editing then
   update ch_bookings set packed_breakfast=packed,check_in_time=times[1],check_out_time=times[2],flexible_timing=flexible,
     total_paise=case when v_group and owner_entry then total else total_paise end,
     deposit_paise=case when v_group and owner_entry and total_paise<>total then ceil(total::numeric*s.deposit_percent/100)::integer else deposit_paise end,
     nightly_rates=case when v_group then nightly else nightly_rates end,
     sale_amount_paise=case when v_group and owner_entry then total else sale_amount_paise end,
     guest_name=v_name,email=v_email,phone=v_phone,guest_note=v_note,
     source=v_source,guests=g,room_type=v_room_type,room_ids=ids,check_in=a,check_out=z,meal_plan=v_plan,meal_plan_note=v_plan_note,
     synced_to_cm=case when (guest_name,source,guests,room_ids,check_in,check_out) is distinct from
       (v_name,v_source,g,ids,a,z) then false else synced_to_cm end
   where id=v_id returning * into b;
 else
   if not v_group then
   -- Each selected physical room uses its own type's rate on each stay night.
   with room_nightly as (
     select ds::date as stay_date,room.id as room_id,room.room_type,
       coalesce(rate.rate_paise,kind.rate_paise) as rate_paise
     from generate_series(a,z-1,interval '1 day') ds cross join ch_rooms room
     join ch_room_types kind on kind.id=room.room_type
     left join ch_rates rate on rate.room_type=room.room_type and rate.stay_date=ds::date
     where room.id=any(ids)
   ), daily as (
     select stay_date,sum(rate_paise)::integer as total_paise,
       case when v_room_type is not null then min(rate_paise) else null end as per_room_paise,
       jsonb_agg(jsonb_build_object('room_id',room_id,'room_type',room_type,'rate_paise',rate_paise)
         order by room_id) as rooms
     from room_nightly group by stay_date
   )
   select sum(total_paise)::integer,
     jsonb_agg(jsonb_build_object('date',stay_date,'rate_paise',per_room_paise,
       'total_paise',total_paise,'rooms',rooms) order by stay_date)
   into total,nightly from daily;
   end if;
   insert into ch_bookings(id,reference,request_key,token_hash,room_type,room_ids,check_in,check_out,
     guests,guest_name,email,phone,guest_note,total_paise,deposit_paise,nightly_rates,policy,status,source,expires_at,owner_entry,sale_amount_paise,offline_received_paise,meal_plan,meal_plan_note,group_package,flexible_timing,check_in_time,check_out_time,packed_breakfast)
   values(v_id,'CH-'||upper(left(replace(v_id::text,'-',''),12)),v_id,
     encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),v_room_type,ids,a,z,
     g,v_name,v_email,v_phone,v_note,total,ceil(total::numeric*s.deposit_percent/100)::integer,
     nightly,s.cancellation_policy,'confirmed',v_source,now(),true,v_sale,v_advance,v_plan,v_plan_note,v_group,flexible,times[1],times[2],packed)
   returning * into b;
   if v_advance>0 then
     insert into ch_booking_receipts(id,booking_id,amount_paise,method,note,created_by)
       values(v_id,v_id,v_advance,'other','Advance received when booking was entered',coalesce(p_input->>'actor','owner'));
     insert into ch_audit(action,details) values('payment_recorded',jsonb_build_object('id',v_id,'receipt_id',v_id,'amount_paise',v_advance,'actor',p_input->>'actor'));
   end if;
 end if;
 insert into ch_audit(action,details) values(case when editing then 'owner_booking_edit' else 'owner_booking_add' end,
   jsonb_build_object('id',b.id,'actor',p_input->>'actor','rooms',ids,'check_in',a,'check_out',z,'revision',b.owner_revision,'meal_plan',v_plan,'meal_plan_note',v_plan_note,'group_package',v_group,'check_in_time',times[1],'check_out_time',times[2],'packed_breakfast',packed));
 return to_jsonb(b)-'token_hash'-'request_key';
end $$;

revoke execute on function public.ch_stay_times(jsonb),
 public.ch_validate_turnover(date,date,text[],uuid,time[]),
 public.ch_schedule(public.ch_bookings),
 public.ch_stay_engine(text,jsonb),
 public.ch_owner_booking(jsonb) from public,anon,authenticated;
grant execute on function public.ch_stay_times(jsonb),
 public.ch_validate_turnover(date,date,text[],uuid,time[]),
 public.ch_schedule(public.ch_bookings),
 public.ch_stay_engine(text,jsonb),
 public.ch_owner_booking(jsonb) to service_role;
commit;

-- Whole-property group bookings and local (Asia/Kolkata) arrival and departure times.
-- Existing reservations keep their prices, rooms and receipts. New fields have standard defaults.
begin;
alter table public.ch_bookings
 add column if not exists group_package boolean not null default false,
 add column if not exists flexible_timing boolean not null default false,
 add column if not exists check_in_time time not null default '11:00',
 add column if not exists check_out_time time not null default '08:00';

create or replace function public.ch_stay_times(p jsonb)
returns time[] language plpgsql immutable security invoker set search_path=public,pg_temp as $$
begin
 if p?'flexible_timing' and jsonb_typeof(p->'flexible_timing') is distinct from 'boolean' then raise exception 'STAY_TIME_INVALID';end if;
 if not coalesce((p->>'flexible_timing')::boolean,false) then return array[time '11:00',time '08:00'];end if;
 if coalesce(p->>'check_in_time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
 or coalesce(p->>'check_out_time','') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'
 then raise exception 'STAY_TIME_INVALID';end if;
 return array[(p->>'check_in_time')::time,(p->>'check_out_time')::time];
end $$;

-- A room is occupied for the night, not for the departure date. On that boundary
-- allow the 08:00–11:00 housekeeping window. A cancelled/expired stay does not block it.
create or replace function public.ch_stay_limits(a date,z date,ids text[],ignore_id uuid default null)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 with adjacent as (
  select check_in,check_out,room_ids from ch_bookings
   where id is distinct from ignore_id and (status='confirmed' or (status='held' and expires_at>now()))
     and (check_out=a or (check_in<=z and check_out>z))
 ), boundaries as (
  select exists(select 1 from adjacent where check_out=a and room_ids && ids) as incoming_blocked,
   exists(select 1 from adjacent where check_in=z and room_ids && ids) as outgoing_blocked,
   exists(select 1 from adjacent where check_in=z) and
   (select count(distinct r) from adjacent x cross join lateral unnest(x.room_ids) r
    where x.check_in<=z and x.check_out>z)=6 as full_house
 )
 select jsonb_build_object('early_blocked',incoming_blocked,'mandatory_checkout',outgoing_blocked or full_house,
    'full_house',full_house) from boundaries;
$$;

create or replace function public.ch_schedule(b public.ch_bookings)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 with limits as (select ch_stay_limits(b.check_in,b.check_out,b.room_ids,b.id) as rules)
 select rules||jsonb_build_object(
  'arrival',to_char(case when (rules->>'early_blocked')::boolean then greatest(b.check_in_time,time '11:00') else b.check_in_time end,'HH24:MI'),
  'departure',to_char(case when (rules->>'mandatory_checkout')::boolean then least(b.check_out_time,time '08:00') else b.check_out_time end,'HH24:MI'))
 from limits;
$$;

create or replace function public.ch_validate_turnover(a date,z date,ids text[],ignore_id uuid,times time[])
returns void language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare rules jsonb;
begin
 if times[1]>=time '11:00' and times[2]<=time '08:00' then return;end if;
 rules:=ch_stay_limits(a,z,ids,ignore_id);
 if times[1]<time '11:00' and (rules->>'early_blocked')::boolean then raise exception 'STAY_EARLY_BLOCKED';end if;
 if times[2]>time '08:00' and (rules->>'mandatory_checkout')::boolean then raise exception 'STAY_LATE_BLOCKED';end if;
end $$;

create or replace function public.ch_group_quote(a date,z date,g integer)
returns jsonb language plpgsql immutable security invoker set search_path=public,pg_temp as $$
declare per_person constant integer:=284000;
begin
 if g is null or g not between 1 and 16 or z-a not between 1 and 30 then raise exception 'GROUP_SIZE';end if;
 return jsonb_build_object('id','group','name','Group package','max_guests',16,'fits',true,
   'inclusions','Group · Breakfast, lunch, dinner, pickup and drop',
   'per_person_paise',per_person,'total_paise',(z-a)*g*per_person,
   'nightly_rates',(select jsonb_agg(jsonb_build_object('date',a+i,'per_person_paise',per_person,
      'guests',g,'total_paise',per_person*g) order by i) from generate_series(0,z-a-1) i));
end $$;


-- When a whole-property Razorpay payment is verified the original engine checks
-- availability with NULL type and the hold's ID. Recheck BOTH room types in that case.
-- Prefer rooms without back-to-back stays, preserving flexibility if other rooms are free.
create or replace function public.ch_available_rooms(t text,a date,z date,exclude_id uuid default null)
returns text[] language sql stable security invoker set search_path=public,pg_temp as $$
 select coalesce(array_agg(r.id order by
  (select count(*) from ch_bookings x where x.id is distinct from exclude_id and r.id=any(x.room_ids)
   and (x.check_out=a or x.check_in=z) and (x.status='confirmed' or (x.status='held' and x.expires_at>now()))), r.id),array[]::text[])
 from ch_rooms r where (r.room_type=t or (t is null and exclude_id is not null))
 and (select count(*) from ch_room_nights n where n.room_id=r.id and n.stay_date>=a
      and n.stay_date<z and n.is_open and not n.out_of_order)=z-a
 and not exists(select 1 from ch_bookings b where r.id=any(b.room_ids) and b.id is distinct from exclude_id
    and b.check_in<z and b.check_out>a and (b.status='confirmed' or (b.status='held' and b.expires_at>now())));
$$;

-- Add current time limits to list results without exposing any neighbouring reservation.
create or replace function public.ch_stay_rows(rows_in jsonb)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
 select coalesce(jsonb_agg((item-'request_key'-'token_hash')||jsonb_build_object('stay_schedule',ch_schedule(b)) order by position_n),'[]'::jsonb)
 from jsonb_array_elements(rows_in) with ordinality t(item,position_n)
 join ch_bookings b on b.id=(item->>'id')::uuid;
$$;

create or replace function public.ch_stay_engine(p_action text,p_input jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 s ch_settings%rowtype; b ch_bookings%rowtype; a date; z date; q integer; g integer;
 times time[]; is_group boolean; ids text[]; quote jsonb; result jsonb; total integer; dep integer;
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
 times:=ch_stay_times(p_input);
 select * into b from ch_bookings where request_key=(p_input->>'request_key')::uuid;
 if found then
  if (p_input->>'token_hash') is distinct from b.token_hash or b.group_package<>is_group or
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
   total_paise,deposit_paise,nightly_rates,policy,status,source,expires_at,group_package,meal_plan,meal_plan_note,flexible_timing,check_in_time,check_out_time)
  values((p_input->>'id')::uuid,p_input->>'reference',(p_input->>'request_key')::uuid,p_input->>'token_hash',null,ids,a,z,g,
   p_input->>'guest_name',p_input->>'email',p_input->>'phone',coalesce(p_input->>'guest_note',''),total,dep,quote->'nightly_rates',s.cancellation_policy,
   case when p_action='manual' then 'confirmed' else 'held' end,
   case when p_action='manual' then coalesce(p_input->>'source','phone') else 'website' end,now()+interval '15 minutes',true,
   'package',quote->>'inclusions',coalesce((p_input->>'flexible_timing')::boolean,false),times[1],times[2]) returning * into b;
  insert into ch_audit(action,details) values(p_action,jsonb_build_object('id',b.id,'rooms',ids,'group_package',true));
 else
  result:=ch_engine(p_action,p_input);
  select * into strict b from ch_bookings where id=(result->>'id')::uuid;
  if coalesce((p_input->>'flexible_timing')::boolean,false) then
   perform ch_validate_turnover(a,z,b.room_ids,b.id,times);
   update ch_bookings set flexible_timing=true,check_in_time=times[1],check_out_time=times[2] where id=b.id returning * into b;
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
 v_group boolean; quote jsonb; times time[]; flexible boolean; previous ch_bookings%rowtype;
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
 if editing and not p_input?'flexible_timing' then
   flexible:=previous.flexible_timing;times:=array[previous.check_in_time,previous.check_out_time];
 else
   times:=ch_stay_times(p_input);flexible:=coalesce((p_input->>'flexible_timing')::boolean,false);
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
     if (b.group_package,b.flexible_timing,b.check_in_time,b.check_out_time) is distinct from (v_group,flexible,times[1],times[2])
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
   update ch_bookings set check_in_time=times[1],check_out_time=times[2],flexible_timing=flexible,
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
     guests,guest_name,email,phone,guest_note,total_paise,deposit_paise,nightly_rates,policy,status,source,expires_at,owner_entry,sale_amount_paise,offline_received_paise,meal_plan,meal_plan_note,group_package,flexible_timing,check_in_time,check_out_time)
   values(v_id,'CH-'||upper(left(replace(v_id::text,'-',''),12)),v_id,
     encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex'),v_room_type,ids,a,z,
     g,v_name,v_email,v_phone,v_note,total,ceil(total::numeric*s.deposit_percent/100)::integer,
     nightly,s.cancellation_policy,'confirmed',v_source,now(),true,v_sale,v_advance,v_plan,v_plan_note,v_group,flexible,times[1],times[2])
   returning * into b;
   if v_advance>0 then
     insert into ch_booking_receipts(id,booking_id,amount_paise,method,note,created_by)
       values(v_id,v_id,v_advance,'other','Advance received when booking was entered',coalesce(p_input->>'actor','owner'));
     insert into ch_audit(action,details) values('payment_recorded',jsonb_build_object('id',v_id,'receipt_id',v_id,'amount_paise',v_advance,'actor',p_input->>'actor'));
   end if;
 end if;
 insert into ch_audit(action,details) values(case when editing then 'owner_booking_edit' else 'owner_booking_add' end,
   jsonb_build_object('id',b.id,'actor',p_input->>'actor','rooms',ids,'check_in',a,'check_out',z,'revision',b.owner_revision,'meal_plan',v_plan,'meal_plan_note',v_plan_note,'group_package',v_group,'check_in_time',times[1],'check_out_time',times[2]));
 return to_jsonb(b)-'token_hash'-'request_key';
end $$;

create or replace function public.ch_kpi_owner_booking(p_input jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare result jsonb;b ch_bookings%rowtype;existing ch_bookings%rowtype;k jsonb;
begin
 perform 1 from ch_settings where id=1 for update;
 if nullif(p_input->>'id','') is null then select * into existing from ch_bookings where request_key=(p_input->>'request_key')::uuid;end if;
 if existing.id is null and exists(select 1 from ch_room_nights n where n.out_of_order
  and n.room_id in (select jsonb_array_elements_text(p_input->'room_ids'))
  and n.stay_date>=(p_input->>'check_in')::date and n.stay_date<(p_input->>'check_out')::date) then raise exception 'KPI_ROOM_OUT_OF_ORDER';end if;
 result:=ch_owner_booking(p_input);
 select * into b from ch_bookings where id=(result->>'id')::uuid for update;
 if p_input?'kpi' then
  k:=ch_kpi_validate(p_input->'kpi',b);
  if existing.id is not null and existing.kpi is distinct from k then raise exception 'OWNER_REQUEST_REUSED';end if;
  if b.kpi is distinct from k then update ch_bookings set kpi=k where id=b.id returning * into b;end if;
 end if;
 return (to_jsonb(b)-'token_hash'-'request_key')||jsonb_build_object('stay_schedule',ch_schedule(b));
end $$;

create or replace function public.ch_owner_dashboard(p_month date)
returns jsonb language sql stable security invoker set search_path=public,pg_temp as $$
with bounds as (
 select date_trunc('month',coalesce(p_month,(now() at time zone 'Asia/Kolkata')::date))::date as a,
   (date_trunc('month',coalesce(p_month,(now() at time zone 'Asia/Kolkata')::date))+interval '1 month')::date as z
)
select jsonb_build_object('month_start',a,'month_end',z-1,
 'settings',(select to_jsonb(s) from ch_settings s where id=1),
 'room_types',(select jsonb_agg(to_jsonb(t) order by id) from ch_room_types t),
 'rooms',(select jsonb_agg(to_jsonb(r) order by id) from ch_rooms r),
 'calendar',(select jsonb_agg(jsonb_build_object('room_id',r.id,'date',ds::date,
   'is_open',coalesce(n.is_open,false),'out_of_order',coalesce(n.out_of_order,false),'note',coalesce(n.note,''),
   'booking',(select jsonb_build_object('id',bk.id,'reference',bk.reference,'guest_name',bk.guest_name,'status',bk.status)
     from ch_bookings bk where r.id=any(bk.room_ids) and bk.check_in<=ds::date and bk.check_out>ds::date
     and (bk.status='confirmed' or (bk.status='held' and bk.expires_at>now())) order by bk.created_at limit 1)) order by r.id,ds)
   from ch_rooms r cross join generate_series(a,z-1,interval '1 day') ds
   left join ch_room_nights n on n.room_id=r.id and n.stay_date=ds::date),
 'bookings',(select coalesce(jsonb_agg((to_jsonb(bk)-'token_hash'-'request_key')||jsonb_build_object('stay_schedule',ch_schedule(bk)) order by bk.created_at desc),'[]'::jsonb)
   from (select * from ch_bookings order by created_at desc limit 500) bk),
 'rates',(select coalesce(jsonb_agg(to_jsonb(r) order by stay_date,room_type),'[]'::jsonb) from ch_rates r
   where stay_date>=a and stay_date<z)) from bounds;
$$;

create or replace function public.ch_kpi(p_action text,p_input jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare a date;z date;b ch_bookings%rowtype;k jsonb;v_id uuid;v_revision integer;g integer;cap integer;
 e ch_kpi_ledger%rowtype;v_kind text;v_category text;v_amount integer;v_note text;ids text[];v_open boolean;ooo boolean;
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 if p_action='data' then
  a:=(p_input->>'start')::date;z:=(p_input->>'end')::date;
  if a is null or z is null or z<a or z>a+731 then raise exception 'KPI_RANGE';end if;
  return jsonb_build_object(
   'rooms',(select coalesce(jsonb_agg(to_jsonb(r) order by id),'[]') from ch_rooms r),
   'bookings',(select coalesce(jsonb_agg(to_jsonb(x)-'token_hash'-'request_key'-'email'-'phone'-'guest_note'-'policy'-'nightly_rates' order by check_in),'[]') from ch_bookings x where x.check_in<=z and x.check_out>a and x.status in ('confirmed','cancelled')),
   'outages',(select coalesce(jsonb_agg(jsonb_build_object('room_id',room_id,'stay_date',stay_date)),'[]') from ch_room_nights where out_of_order and stay_date between a and z),
   'ledger',(select coalesce(jsonb_agg(to_jsonb(l) order by start_date desc,created_at desc),'[]') from ch_kpi_ledger l where start_date<=z and end_date>=a),
   'periods',(select coalesce(jsonb_agg(to_jsonb(p) order by month),'[]') from ch_kpi_periods p where month between date_trunc('month',a)::date and date_trunc('month',z)::date));
 end if;
 if p_action='booking' then
  perform 1 from ch_settings where id=1 for update;
  select * into b from ch_bookings where id=(p_input->>'id')::uuid for update;
  if not found then raise exception 'NOT_FOUND';end if;
  if b.owner_revision is distinct from (p_input->>'revision')::integer then raise exception 'OWNER_STALE';end if;
  if b.status not in ('confirmed','cancelled') then raise exception 'KPI_STAY_STATUS';end if;
  k:=ch_kpi_validate(p_input->'kpi',b);
  g:=nullif(p_input->>'guests','')::integer;
  select sum(t.max_guests) into cap from ch_rooms r join ch_room_types t on t.id=r.room_type where r.id=any(b.room_ids);
  if b.group_package and (g is distinct from b.guests or p_input->>'meal_plan' is distinct from 'package'
    or trim(coalesce(p_input->>'meal_plan_note',''))<>b.meal_plan_note) then raise exception 'GROUP_LOCKED';end if;
  if not b.group_package and g is not null and (g<cardinality(b.room_ids) or g>cap) then raise exception 'INVALID_ROOM_OR_GUESTS';end if;
  if nullif(p_input->>'meal_plan','') is not null and p_input->>'meal_plan' not in ('ep','cp','ap','package') then raise exception 'OWNER_INVALID_PLAN';end if;
  if length(coalesce(p_input->>'meal_plan_note',''))>200 then raise exception 'OWNER_INVALID_PLAN';end if;
  update ch_bookings set kpi=k,guests=g,meal_plan=nullif(p_input->>'meal_plan',''),meal_plan_note=trim(coalesce(p_input->>'meal_plan_note','')),
   synced_to_cm=case when guests is distinct from g or meal_plan is distinct from nullif(p_input->>'meal_plan','') or meal_plan_note is distinct from trim(coalesce(p_input->>'meal_plan_note','')) then false else synced_to_cm end
   where id=b.id returning * into b;
  insert into ch_audit(action,details) values('owner_kpi_booking',jsonb_build_object('id',b.id,'actor',p_input->>'actor','revision',b.owner_revision));
  return to_jsonb(b)-'token_hash'-'request_key';
 end if;
 if p_action in ('ledger','void') then
  v_id:=(p_input->>'id')::uuid;if v_id is null then raise exception 'KPI_INVALID';end if;
  -- Settings lock serializes idempotent inserts, including retries on a new id.
  perform 1 from ch_settings where id=1 for update;
  select * into e from ch_kpi_ledger where id=v_id for update;
  if p_action='void' then
   if e.id is null then raise exception 'NOT_FOUND';end if;
   if e.voided_at is not null then return to_jsonb(e);end if;
   if e.revision is distinct from (p_input->>'revision')::integer then raise exception 'KPI_STALE';end if;
   if length(trim(coalesce(p_input->>'reason','')))<3 or length(p_input->>'reason')>300 then raise exception 'PAYMENT_CORRECTION_REASON';end if;
   update ch_kpi_ledger set voided_at=now(),voided_by=p_input->>'actor',void_reason=trim(p_input->>'reason'),revision=revision+1 where id=v_id returning * into e;
  else
   a:=(p_input->>'start_date')::date;z:=(p_input->>'end_date')::date;
   v_kind:=p_input->>'kind';v_category:=p_input->>'category';v_note:=trim(coalesce(p_input->>'note',''));v_amount:=(p_input->>'amount_paise')::integer;
   if a is null or z is null or z<a or z>a+365 or v_amount is null or v_amount<1 or v_amount>1000000000 or length(v_note)>300 then raise exception 'KPI_INVALID';end if;
   if v_kind is null or v_kind not in ('expense','income') or v_category is null or
    (v_kind='expense' and v_category not in ('salary','food','housekeeping','laundry','utilities','internet','repairs','marketing','other')) or
    (v_kind='income' and v_category not in ('food','transfer','other')) then raise exception 'KPI_INVALID';end if;
   if e.id is not null then
    if e.voided_at is null and (e.kind,e.category,e.amount_paise,e.start_date,e.end_date,e.note) is not distinct from (v_kind,v_category,v_amount,a,z,v_note) then return to_jsonb(e);end if;
    raise exception 'KPI_ENTRY_REUSED';
   end if;
   insert into ch_kpi_ledger(id,kind,category,amount_paise,start_date,end_date,note,created_by)
    values(v_id,v_kind,v_category,v_amount,a,z,v_note,p_input->>'actor') returning * into e;
  end if;
  -- New cost or income changes require a fresh month review.
  update ch_kpi_periods set costs_complete=false where month between date_trunc('month',e.start_date)::date and date_trunc('month',e.end_date)::date;
  insert into ch_audit(action,details) values('owner_kpi_'||p_action,jsonb_build_object('id',e.id,'actor',p_input->>'actor'));
  return to_jsonb(e);
 end if;
 if p_action='review' then
  a:=(p_input->>'month')::date;
  if a is null or extract(day from a)<>1 or jsonb_typeof(p_input->'bookings_complete') is distinct from 'boolean' or jsonb_typeof(p_input->'costs_complete') is distinct from 'boolean' then raise exception 'KPI_INVALID';end if;
  insert into ch_kpi_periods(month,bookings_complete,costs_complete,reviewed_by) values(a,(p_input->>'bookings_complete')::boolean,(p_input->>'costs_complete')::boolean,p_input->>'actor')
   on conflict(month) do update set bookings_complete=excluded.bookings_complete,costs_complete=excluded.costs_complete,reviewed_at=now(),reviewed_by=excluded.reviewed_by;
  insert into ch_audit(action,details) values('owner_kpi_review',p_input||jsonb_build_object('month',a));return jsonb_build_object('ok',true);
 end if;
 if p_action='inventory' then
  perform 1 from ch_settings where id=1 for update;
  a:=(p_input->>'start')::date;z:=(p_input->>'end')::date;
  if a is null or z is null or a<today-730 or z>today+365 or z<a or z>a+365 then raise exception 'KPI_RANGE';end if;
  if jsonb_typeof(p_input->'room_ids') is distinct from 'array' or jsonb_typeof(p_input->'is_open') is distinct from 'boolean' then raise exception 'KPI_INVALID';end if;
  select array_agg(distinct value) into ids from jsonb_array_elements_text(p_input->'room_ids');
  if coalesce(cardinality(ids),0)=0 or exists(select 1 from unnest(ids) x where not exists(select 1 from ch_rooms where id=x)) then raise exception 'INVALID_ROOMS';end if;
  v_open:=(p_input->>'is_open')::boolean;ooo:=coalesce((p_input->>'out_of_order')::boolean,false);v_note:=trim(coalesce(p_input->>'note',''));
  if length(v_note)>200 or (v_open and ooo) then raise exception 'KPI_INVALID';end if;
  if not v_open and exists(select 1 from ch_bookings where room_ids&&ids and check_in<=z and check_out>a and (status='confirmed' or (status='held' and expires_at>now()))) then raise exception 'RESERVATION_CONFLICT';end if;
  insert into ch_room_nights(room_id,stay_date,is_open,note,out_of_order)
   select id,ds::date,v_open,v_note,ooo from unnest(ids) id cross join generate_series(a,z,interval '1 day') ds
   on conflict(room_id,stay_date) do update set is_open=excluded.is_open,note=excluded.note,out_of_order=excluded.out_of_order;
  insert into ch_audit(action,details) values('owner_kpi_inventory',p_input);return jsonb_build_object('ok',true);
 end if;
 raise exception 'INVALID_REQUEST';
end $$;

create or replace function public.ch_kpi_payments(p_action text,p_input jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare result jsonb;b ch_bookings%rowtype;k jsonb;
begin
 if p_action='save_sale' and exists(select 1 from ch_bookings where id=(p_input->>'id')::uuid and group_package)
   then raise exception 'GROUP_LOCKED';end if;
 result:=ch_payments(p_action,p_input);
 if p_action='save_sale' and p_input?'kpi' then
  select * into b from ch_bookings where id=(p_input->>'id')::uuid for update;
  k:=ch_kpi_validate(p_input->'kpi',b);
  if b.kpi is distinct from k then update ch_bookings set kpi=k where id=b.id;end if;
  result:=ch_payments('booking',p_input);
 end if;
 if result?'booking' then
  select * into b from ch_bookings where id=(result->'booking'->>'id')::uuid;
  result:=jsonb_set(result,'{booking,stay_schedule}',ch_schedule(b));
 elsif result?'rows' then
  result:=jsonb_set(result,'{rows}',ch_stay_rows(result->'rows'));
 end if;
 return result;
end $$;

-- Protect package pricing and headcount even when an older owner page posts an edit.
create or replace function public.ch_package_guard() returns trigger
language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if new.group_package and (new.guests is null or new.guests not between 1 and 16 or
   cardinality(new.room_ids)<>6 or not (new.room_ids @> array['D1','D2','D3','D4','D5','P1']) or
   new.meal_plan is distinct from 'package' or new.total_paise<>284000*new.guests*(new.check_out-new.check_in) or
   (new.owner_entry and new.sale_amount_paise is distinct from new.total_paise))
 then raise exception 'GROUP_LOCKED';end if;
 return new;
end $$;
drop trigger if exists ch_package_guard on public.ch_bookings;
create trigger ch_package_guard before insert or update on public.ch_bookings for each row execute function public.ch_package_guard();
revoke execute on function public.ch_package_guard() from public,anon,authenticated;

revoke execute on function public.ch_stay_times(jsonb),
 public.ch_stay_limits(date,date,text[],uuid),
 public.ch_schedule(public.ch_bookings),
 public.ch_validate_turnover(date,date,text[],uuid,time[]),
 public.ch_group_quote(date,date,integer),
 public.ch_available_rooms(text,date,date,uuid),
 public.ch_stay_rows(jsonb),
 public.ch_stay_engine(text,jsonb),
 public.ch_owner_booking(jsonb),
 public.ch_kpi_owner_booking(jsonb),
 public.ch_owner_dashboard(date),
 public.ch_kpi(text,jsonb),
 public.ch_kpi_payments(text,jsonb) from public,anon,authenticated;
grant execute on function public.ch_stay_times(jsonb),
 public.ch_stay_limits(date,date,text[],uuid),
 public.ch_schedule(public.ch_bookings),
 public.ch_validate_turnover(date,date,text[],uuid,time[]),
 public.ch_group_quote(date,date,integer),
 public.ch_available_rooms(text,date,date,uuid),
 public.ch_stay_rows(jsonb),
 public.ch_stay_engine(text,jsonb),
 public.ch_owner_booking(jsonb),
 public.ch_kpi_owner_booking(jsonb),
 public.ch_owner_dashboard(date),
 public.ch_kpi(text,jsonb),
 public.ch_kpi_payments(text,jsonb) to service_role;
commit;

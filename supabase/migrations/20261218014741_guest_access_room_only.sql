-- Only new website quotes use the derived room-only price. Existing bookings
-- and separate payment concessions are never repriced.
begin;
set local lock_timeout='5s';
alter table public.ch_settings add column if not exists room_only_percent integer
 not null default 15 check (room_only_percent between 1 and 99);

-- Round for one room on each night to the nearest paise, then multiply.
create or replace function public.ch_ep_price(base integer,pct integer)
returns integer language sql immutable strict security invoker set search_path=pg_catalog as $$
 select round(base::numeric*(100-pct)/100)::integer
$$;

create or replace function public.ch_ep_offer(nights jsonb,q integer,pct integer,advance integer)
returns jsonb language sql immutable strict security invoker set search_path=public,pg_temp as $$
 with rates as (
  select item->>'date' d,(item->>'rate_paise')::integer base,
    ch_ep_price((item->>'rate_paise')::integer,pct) rate from jsonb_array_elements(nights) item
 )
 select jsonb_build_object('meal_plan','ep','percent',pct,'total_paise',sum(rate)*q,
  'deposit_paise',ceil(sum(rate)::numeric*q*advance/100)::integer,
  'nightly_rates',jsonb_agg(jsonb_build_object('date',d,'rate_paise',rate,
    'standard_paise',base,'percent',pct) order by d))
 from rates
$$;

-- The authenticated desk can price mixed stays even when these rooms are
-- closed for online sales. A negotiated or OTA sale remains editable.
create or replace function public.ch_owner_ep_quote(p jsonb)
returns jsonb language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare a date:=(p->>'check_in')::date;z date:=(p->>'check_out')::date;
 ids text[];pct integer;total bigint;
begin
 if a is null or z is null or z-a not between 1 and 30 then raise exception 'OWNER_INVALID_DATES';end if;
 ids:=array(select jsonb_array_elements_text(p->'room_ids'));
 if cardinality(ids) not between 1 and 6 or cardinality(ids)<>(select count(*) from ch_rooms where id=any(ids))
 then raise exception 'INVALID_ROOMS';end if;
 select room_only_percent into pct from ch_settings where id=1;
 select sum(ch_ep_price(coalesce(r.rate_paise,t.rate_paise),pct)) into total
 from ch_rooms room join ch_room_types t on t.id=room.room_type
 cross join generate_series(0,z-a-1) n
 left join ch_rates r on r.room_type=t.id and r.stay_date=a+n
 where room.id=any(ids);
 return jsonb_build_object('total_paise',total,'percent',pct);
end $$;

-- The existing engine serialises inventory and rate changes on ch_settings.
-- Reuse its date, capacity, occupancy and seasonal availability calculation.
create or replace function public.ch_stay_engine(p_action text,p_input jsonb default '{}')
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 s ch_settings%rowtype; b ch_bookings%rowtype; a date; z date; q integer; g integer;
 times time[]; is_group boolean; plan text; packed boolean; ids text[]; quote jsonb; result jsonb; total integer; dep integer;
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 if p_action='owner_ep_quote' then return ch_owner_ep_quote(p_input);end if;
 if p_action='admin_settings' and p_input?'room_only_percent' then
  if jsonb_typeof(p_input->'room_only_percent')<>'number' or (p_input->>'room_only_percent') !~ '^[1-9][0-9]?$'
  then raise exception 'INVALID_ROOM_DISCOUNT';end if;
  update ch_settings set room_only_percent=(p_input->>'room_only_percent')::integer where id=1;
 end if;
 if p_action not in ('availability','hold','manual') then
  result:=ch_engine(p_action,p_input);
  if p_action in ('get_booking','captured','attach_order','refund','admin_cancel','admin_sync') then
   select * into b from ch_bookings where id=(result->>'id')::uuid;
   if found then
    result:=result||jsonb_build_object('stay_schedule',ch_schedule(b));
    -- A recovery token cannot outlive checkout or bypass an owner reset.
    if p_action='get_booking' and (b.created_at<=now()-interval '30 minutes' or
        exists(select 1 from ch_guest_passes k where k.booking_id=b.id and k.owner_managed))
    then result:=result-'token_hash';end if;
   end if;
  elsif p_action='admin_dashboard' then
   result:=jsonb_set(result,'{bookings}',ch_stay_rows(result->'bookings'));
  end if;
  return result;
 end if;
 select * into s from ch_settings where id=1 for update;
 a:=(p_input->>'check_in')::date;z:=(p_input->>'check_out')::date;
 q:=(p_input->>'quantity')::integer;g:=(p_input->>'guests')::integer;
 is_group:=coalesce(p_input->>'room_type'='group',false) or p_input->'group_package' is not distinct from 'true'::jsonb;
 plan:=coalesce(p_input->>'rate_plan',case when is_group then 'package' else 'cp' end);
 if (is_group and plan<>'package') or (not is_group and plan not in ('cp','ep')) or
    (plan='ep' and (p_input->'packed_breakfast'='true'::jsonb or p_action='manual'))
 then raise exception 'INVALID_RATE_PLAN';end if;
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
  return jsonb_set(result,'{rooms}',(select jsonb_agg(x||jsonb_build_object('room_only',
    ch_ep_offer(x->'nightly_rates',q,s.room_only_percent,s.deposit_percent),'limits',
    ch_stay_limits(a,z,(ch_available_rooms(x->>'id',a,z))[1:q])) order by ord)
    from jsonb_array_elements(result->'rooms') with ordinality t(x,ord)));
 end if;
 times:=ch_stay_times(p_input);packed:=coalesce((p_input->>'packed_breakfast')::boolean,false);
 select * into b from ch_bookings where request_key=(p_input->>'request_key')::uuid;
 if found then
  if b.created_at<=now()-interval '30 minutes' or
     exists(select 1 from ch_guest_passes k where k.booking_id=b.id and k.owner_managed) or
     (p_input->>'token_hash') is distinct from b.token_hash or b.group_package<>is_group or b.packed_breakfast<>packed or
    (b.check_in_time,b.check_out_time,b.flexible_timing) is distinct from
    (times[1],times[2],coalesce((p_input->>'flexible_timing')::boolean,false)) or
    (not is_group and (coalesce(b.meal_plan,'cp')<>plan or b.room_type is distinct from p_input->>'room_type' or cardinality(b.room_ids)<>q))
    or (b.check_in,b.check_out,b.guests) is distinct from (a,z,g) then raise exception 'INVALID_REQUEST';end if;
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
 elsif p_action='hold' then
  if not (s.booking_open and s.policy_reviewed) then raise exception 'BOOKING_CLOSED';end if;
  -- Never trust posted prices, discount percentages, rate breakdowns or capacity.
  result:=ch_engine('availability',p_input);
  select x into quote from jsonb_array_elements(result->'rooms') x where x->>'id'=p_input->>'room_type';
  if not found or not (quote->>'fits')::boolean then raise exception 'INVALID_ROOM_OR_GUESTS';end if;
  ids:=(ch_available_rooms(p_input->>'room_type',a,z))[1:q];
  if cardinality(ids)<>q then raise exception 'NO_AVAILABILITY';end if;
  if plan='ep' then quote:=ch_ep_offer(quote->'nightly_rates',q,s.room_only_percent,s.deposit_percent);end if;
  total:=(quote->>'total_paise')::integer;dep:=(quote->>'deposit_paise')::integer;
  if (p_input->>'expected_total')::integer is distinct from total or
     (p_input->>'expected_deposit')::integer is distinct from dep or
     p_input->>'accepted_policy' is distinct from s.cancellation_policy then raise exception 'QUOTE_CHANGED';end if;
  perform ch_validate_turnover(a,z,ids,null,times);
  insert into ch_bookings(id,reference,request_key,token_hash,room_type,room_ids,check_in,check_out,guests,guest_name,email,phone,guest_note,
   total_paise,deposit_paise,nightly_rates,policy,status,source,expires_at,meal_plan,flexible_timing,check_in_time,check_out_time,packed_breakfast)
  values((p_input->>'id')::uuid,p_input->>'reference',(p_input->>'request_key')::uuid,p_input->>'token_hash',p_input->>'room_type',ids,a,z,g,
   p_input->>'guest_name',p_input->>'email',p_input->>'phone',coalesce(p_input->>'guest_note',''),total,dep,quote->'nightly_rates',s.cancellation_policy,
   'held','website',now()+interval '15 minutes',plan,coalesce((p_input->>'flexible_timing')::boolean,false),times[1],times[2],packed) returning * into b;
  insert into ch_audit(action,details) values('hold',jsonb_build_object('id',b.id,'rooms',ids,'meal_plan',plan));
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

-- Guest access is scoped to one confirmed reservation. Only the server can
-- use these tables. We store a random generation, never a reusable passcode.
create table if not exists public.ch_guest_passes(
 booking_id uuid primary key references public.ch_bookings(id) on delete cascade,
 generation uuid not null default gen_random_uuid(), owner_managed boolean not null default false,
 enabled boolean not null default true
);
create table if not exists public.ch_guest_sessions(
 digest text primary key check(digest ~ '^[0-9a-f]{64}$'),
 booking_id uuid not null references public.ch_guest_passes(booking_id) on delete cascade,
 generation uuid not null, expires_at timestamptz not null
);
create index if not exists ch_guest_session_booking on public.ch_guest_sessions(booking_id);
alter table public.ch_guest_passes enable row level security;
alter table public.ch_guest_sessions enable row level security;
-- Explicit browser denial even if default table grants change later.
drop policy if exists ch_guest_passes_private on public.ch_guest_passes;
create policy ch_guest_passes_private on public.ch_guest_passes as restrictive for all to anon, authenticated
 using (false) with check (false);
drop policy if exists ch_guest_sessions_private on public.ch_guest_sessions;
create policy ch_guest_sessions_private on public.ch_guest_sessions as restrictive for all to anon, authenticated
 using (false) with check (false);
revoke all on public.ch_guest_passes,public.ch_guest_sessions from public,anon,authenticated;
grant select,insert,update,delete on public.ch_guest_passes,public.ch_guest_sessions to service_role;

-- Invalidate the old code when the primary guest changes or a stay is cancelled.
create or replace function public.ch_guest_change() returns trigger
language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if old.status='confirmed' and (new.status<>'confirmed' or
    (upper(trim(old.guest_name)),old.phone,old.email) is distinct from (upper(trim(new.guest_name)),new.phone,new.email))
 then
  insert into ch_guest_passes(booking_id,owner_managed,enabled) values(old.id,true,false)
    on conflict(booking_id) do update set generation=gen_random_uuid(),enabled=false,owner_managed=true;
  delete from ch_guest_sessions where booking_id=old.id;
 end if;
 return new;
end $$;
drop trigger if exists ch_guest_change on public.ch_bookings;
create trigger ch_guest_change after update of status,guest_name,phone,email on public.ch_bookings
 for each row execute function public.ch_guest_change();

create or replace function public.ch_guest_access(p_action text,p_input jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 b ch_bookings%rowtype;k ch_guest_passes%rowtype;ss ch_guest_sessions%rowtype;
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 if p_action='logout' then
  delete from ch_guest_sessions where digest=p_input->>'digest';
  return '{"ok":true}'::jsonb;
 elsif p_action='session' then
  select * into ss from ch_guest_sessions where digest=p_input->>'digest' and expires_at>now();
  if not found then return null;end if;
  select * into b from ch_bookings where id=ss.booking_id;
 elsif p_action='lookup' then
  select * into b from ch_bookings where reference=p_input->>'reference';
 elsif p_action in ('confirmation','show','replace','disable','login') then
  select * into b from ch_bookings where id=(p_input->>'id')::uuid for update;
 else raise exception 'UNKNOWN_ACTION';end if;
 if b.id is null or b.status<>'confirmed' or b.check_out<today-7 then return null;end if;

 if p_action in ('confirmation','show','replace','disable') then
  if p_action='confirmation' and (b.created_at<=now()-interval '30 minutes' or b.owner_entry or b.source<>'website' or
     b.token_hash is distinct from p_input->>'token_hash') then return null;end if;
  insert into ch_guest_passes(booking_id) values(b.id) on conflict do nothing;
  if p_action in ('replace','disable') then
   update ch_guest_passes set generation=gen_random_uuid(),owner_managed=true,enabled=(p_action='replace') where booking_id=b.id;
   delete from ch_guest_sessions where booking_id=b.id;
   insert into ch_audit(action,details) values('guest_access_'||p_action,jsonb_build_object('id',b.id));
  end if;
 end if;
 select * into k from ch_guest_passes where booking_id=b.id;
 if not found or not k.enabled or (p_action='confirmation' and k.owner_managed) then return null;end if;
 if p_action='login' then
  if k.generation is distinct from (p_input->>'generation')::uuid then return null;end if;
  delete from ch_guest_sessions where expires_at<=now();
  insert into ch_guest_sessions(digest,booking_id,generation,expires_at)
   values(p_input->>'digest',b.id,k.generation,now()+interval '20 minutes') returning * into ss;
 elsif p_action='session' then
  if ss.generation<>k.generation then return null;end if;
 else
  return jsonb_build_object('id',b.id,'reference',b.reference,'generation',k.generation);
 end if;
 -- No private notes, contact information, payment identifiers or internal ledger.
 return jsonb_build_object('expires_at',ss.expires_at,'booking',jsonb_build_object(
  'reference',b.reference,'check_in',b.check_in,'check_out',b.check_out,'stay_schedule',ch_schedule(b),
  'guest_name',split_part(trim(b.guest_name),' ',1),'guests',b.guests,'group_package',b.group_package,
  'room_ids',b.room_ids,'meal_plan',b.meal_plan,'packed_breakfast',b.packed_breakfast,
  'source',b.source,'owner_entry',b.owner_entry,'sale_amount_paise',b.sale_amount_paise,
  'total_paise',b.total_paise,'discount_paise',b.discount_paise,'paid_paise',b.paid_paise,
  'offline_received_paise',b.offline_received_paise,'refunded_paise',b.refunded_paise,
  'policy',case when b.source='website' and not b.owner_entry then b.policy end));
end $$;

revoke execute on function public.ch_ep_price(integer,integer),public.ch_ep_offer(jsonb,integer,integer,integer),
 public.ch_owner_ep_quote(jsonb),public.ch_stay_engine(text,jsonb),public.ch_guest_change(),public.ch_guest_access(text,jsonb)
 from public,anon,authenticated;
grant execute on function public.ch_ep_price(integer,integer),public.ch_ep_offer(jsonb,integer,integer,integer),
 public.ch_owner_ep_quote(jsonb),public.ch_stay_engine(text,jsonb),public.ch_guest_change(),public.ch_guest_access(text,jsonb)
 to service_role;
commit;

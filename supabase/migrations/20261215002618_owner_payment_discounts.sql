-- Owner payment discounts are reductions to the bill, never receipts or Razorpay refunds.
begin;
alter table public.ch_bookings add column if not exists discount_paise integer not null default 0
 check(discount_paise between 0 and 1000000000);

-- A payment and discount saved together share their request UUID across the two ledgers.
create table if not exists public.ch_booking_discounts (
 id uuid primary key, booking_id uuid not null references public.ch_bookings(id),
 amount_paise integer not null check(amount_paise between 1 and 1000000000),
 note text not null default '' check(length(note)<=300),
 created_at timestamptz not null default now(),created_by text not null,
 voided_at timestamptz,voided_by text,void_reason text
);
create index if not exists ch_discounts_booking on public.ch_booking_discounts(booking_id,created_at);
alter table public.ch_booking_discounts enable row level security;
revoke all on public.ch_booking_discounts from public,anon,authenticated,service_role;
grant select,insert,update on public.ch_booking_discounts to service_role;
drop policy if exists ch_owner_discounts on public.ch_booking_discounts;
create policy ch_owner_discounts on public.ch_booking_discounts for all to service_role
 using (true) with check (true);

create or replace function public.ch_booking_finance(b public.ch_bookings)
returns jsonb language sql immutable security invoker set search_path=public,pg_temp as $$
 with amounts as (select coalesce(b.sale_amount_paise,case when b.source='website' and not b.owner_entry then b.total_paise end) sale,
   greatest(0,b.paid_paise::bigint-b.refunded_paise) gateway,b.offline_received_paise::bigint offline)
 select jsonb_build_object('sale_amount_paise',sale,'discount_paise',b.discount_paise,
   'net_sale_paise',sale-b.discount_paise,'gateway_received_paise',gateway,
   'offline_received_paise',offline,'received_paise',gateway+offline,
   'balance_paise',case when sale is null then null else greatest(0,sale-b.discount_paise-gateway-offline) end,
   'credit_paise',case when sale is null then 0 else greatest(0,gateway+offline-sale+b.discount_paise) end) from amounts;
$$;

create or replace function public.ch_payments(p_action text,p_input jsonb default '{}'::jsonb)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare
 b ch_bookings%rowtype;r ch_booking_receipts%rowtype;f jsonb;result jsonb;
 d ch_booking_discounts%rowtype;v_discount integer:=0;
 actor text:=coalesce(p_input->>'actor','owner');v_amount integer;v_id uuid;
 page_size integer:=least(100,greatest(1,coalesce((p_input->>'limit')::integer,50)));
 page_offset integer:=greatest(0,coalesce((p_input->>'offset')::integer,0));
 a date:=nullif(p_input->>'start','')::date;z date:=nullif(p_input->>'end','')::date;
 scope text:=coalesce(p_input->>'scope','all');term text:=lower(coalesce(p_input->>'search',''));
 today date:=(now() at time zone 'Asia/Kolkata')::date;
begin
 if a is not null and z is not null and z<a then raise exception 'PAYMENT_FILTER_DATES'; end if;
 if p_action in ('list','website_report') then
   with rows as (
     select bk.*,ch_booking_finance(bk) finance,
       case when bk.status='held' and bk.expires_at<=now() then 'expired' else bk.status end display_status
     from ch_bookings bk
   ), filtered as (
     select * from rows where
       (a is null or check_in>=a) and (z is null or check_in<=z) and
       (term='' or position(term in lower(guest_name||' '||reference||' '||source))>0) and
       case when p_action='website_report' then source='website' and not owner_entry
         and (coalesce(p_input->>'status','all')='all' or display_status=p_input->>'status')
       else status='confirmed' and ((finance->>'balance_paise')::integer>0 or finance->>'sale_amount_paise' is null)
         and case scope when 'arrival' then check_in=today+1 when 'departure' then check_out=today+1
           when 'inhouse' then check_in<=today and check_out>today when 'overdue' then check_out<=today
           when 'unpriced' then finance->>'sale_amount_paise' is null else true end end
   ), page as (
     select * from filtered order by case when check_out<=today then 0 when check_in<=today then 1 else 2 end,check_in,id
     limit page_size offset page_offset
   )
   select jsonb_build_object('total',(select count(*) from filtered),'offset',page_offset,'limit',page_size,
     'summary',(select jsonb_build_object('sale_paise',coalesce(sum((finance->>'net_sale_paise')::bigint),0),
       'discount_paise',coalesce(sum((finance->>'discount_paise')::bigint),0),
       'received_paise',coalesce(sum((finance->>'received_paise')::bigint),0),
       'balance_paise',coalesce(sum((finance->>'balance_paise')::bigint) filter(where status='confirmed'),0),
       'unpriced',count(*) filter(where finance->>'sale_amount_paise' is null),
       'confirmed',count(*) filter(where status='confirmed')) from filtered),
     'reminders_enabled',(select reminders_enabled from ch_payment_settings where id=1),
     'device_count',(select count(*) from ch_push_subscriptions where owner_email=lower(actor)),
     'rows',(select coalesce(jsonb_agg((to_jsonb(page)-'token_hash'-'request_key'-'finance')||finance),'[]'::jsonb) from page)) into result;
   return result;
 elsif p_action='booking' then
   select * into b from ch_bookings where id=(p_input->>'id')::uuid;
   if not found then raise exception 'NOT_FOUND'; end if;
   return jsonb_build_object('booking',(to_jsonb(b)-'token_hash'-'request_key')||ch_booking_finance(b),
     'discounts',(select coalesce(jsonb_agg(to_jsonb(x) order by created_at desc),'[]'::jsonb) from ch_booking_discounts x where booking_id=b.id),
     'receipts',(select coalesce(jsonb_agg(to_jsonb(x) order by created_at desc),'[]'::jsonb) from ch_booking_receipts x where booking_id=b.id));
 elsif p_action='settings' then
   if jsonb_typeof(p_input->'enabled') is distinct from 'boolean' then raise exception 'INVALID_REQUEST'; end if;
   update ch_payment_settings set reminders_enabled=(p_input->>'enabled')::boolean where id=1;
   insert into ch_audit(action,details) values('payment_reminders_setting',jsonb_build_object('actor',actor,'enabled',p_input->'enabled'));
   return jsonb_build_object('ok',true);
 end if;
 if p_action not in ('save_sale','receipt','discount','void','void_discount') then raise exception 'INVALID_REQUEST'; end if;
 perform 1 from ch_settings where id=1 for update;
 select * into b from ch_bookings where id=(p_input->>'id')::uuid for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if p_action in ('receipt','discount') then
   v_id:=(p_input->>'request_key')::uuid;
   v_amount:=(p_input->>'amount_paise')::integer;
   if p_action='discount' then
     v_discount:=(p_input->>'discount_paise')::integer;
     if v_discount is null or v_discount not between 1 and 1000000000 then raise exception 'PAYMENT_INVALID_DISCOUNT'; end if;
   elsif p_input?'discount_paise' then raise exception 'INVALID_REQUEST';
   end if;
   if v_id is null or v_amount is null or v_amount not between 0 and 1000000000
     or (v_amount=0 and v_discount=0) then raise exception 'PAYMENT_INVALID_RECEIPT'; end if;
   if v_amount>0 and coalesce(p_input->>'method','') not in ('cash','upi','bank','ota','other') then raise exception 'INVALID_REQUEST'; end if;
   -- Idempotency covers both ledgers, even after a correction or a stale retry.
   select * into r from ch_booking_receipts where id=v_id;
   select * into d from ch_booking_discounts where id=v_id;
   if r.id is not null or d.id is not null then
     if coalesce(r.amount_paise,0)<>v_amount or coalesce(d.amount_paise,0)<>v_discount
       or (r.id is not null and (r.booking_id,r.method,r.note) is distinct from (b.id,p_input->>'method',coalesce(p_input->>'note','')))
       or (d.id is not null and (d.booking_id,d.note) is distinct from (b.id,coalesce(p_input->>'note','')))
       then raise exception 'PAYMENT_REQUEST_REUSED'; end if;
     return ch_payments('booking',jsonb_build_object('id',b.id));
   end if;
 elsif p_action='void_discount' then
   select * into d from ch_booking_discounts where id=(p_input->>'discount_id')::uuid and booking_id=b.id;
   if not found then raise exception 'NOT_FOUND'; end if;
   if d.voided_at is not null then return ch_payments('booking',jsonb_build_object('id',b.id)); end if;
 elsif p_action='void' then
   select * into r from ch_booking_receipts where id=(p_input->>'receipt_id')::uuid and booking_id=b.id;
   if not found then raise exception 'NOT_FOUND'; end if;
   if r.voided_at is not null then return ch_payments('booking',jsonb_build_object('id',b.id)); end if;
 end if;
 if b.owner_revision is distinct from (p_input->>'revision')::integer then raise exception 'PAYMENT_STALE'; end if;
 if b.status<>'confirmed' and p_action not in ('void','void_discount') then raise exception 'PAYMENT_BOOKING_LOCKED'; end if;
 f:=ch_booking_finance(b);
 if p_action='save_sale' then
   if b.source='website' and not b.owner_entry then raise exception 'PAYMENT_WEBSITE_PRICE'; end if;
   v_amount:=(p_input->>'sale_amount_paise')::integer;
   if v_amount is null or v_amount<0 or v_amount>1000000000 or v_amount<(f->>'received_paise')::bigint+b.discount_paise then raise exception 'PAYMENT_INVALID_SALE'; end if;
   update ch_bookings set sale_amount_paise=v_amount where id=b.id;
   insert into ch_audit(action,details) values('sale_amount_updated',jsonb_build_object('id',b.id,'actor',actor,'old',b.sale_amount_paise,'new',v_amount));
 elsif p_action in ('receipt','discount') then
   if f->>'balance_paise' is null or v_amount>(f->>'balance_paise')::bigint then raise exception 'PAYMENT_INVALID_RECEIPT'; end if;
   if v_amount::bigint+v_discount>(f->>'balance_paise')::bigint then raise exception 'PAYMENT_INVALID_DISCOUNT'; end if;
   if v_amount>0 then
     insert into ch_booking_receipts(id,booking_id,amount_paise,method,note,created_by)
       values(v_id,b.id,v_amount,p_input->>'method',coalesce(p_input->>'note',''),actor);
     insert into ch_audit(action,details) values('payment_recorded',jsonb_build_object('id',b.id,'receipt_id',v_id,'actor',actor,'amount_paise',v_amount));
   end if;
   if v_discount>0 then
     insert into ch_booking_discounts(id,booking_id,amount_paise,note,created_by)
       values(v_id,b.id,v_discount,coalesce(p_input->>'note',''),actor);
     insert into ch_audit(action,details) values('booking_discount_recorded',jsonb_build_object('id',b.id,'discount_id',v_id,'actor',actor,'amount_paise',v_discount));
   end if;
   update ch_bookings set offline_received_paise=offline_received_paise+v_amount,
     discount_paise=discount_paise+v_discount where id=b.id;
 else
   if length(trim(coalesce(p_input->>'reason','')))<3 or length(p_input->>'reason')>300 then raise exception 'PAYMENT_CORRECTION_REASON'; end if;
   if p_action='void_discount' then
     update ch_booking_discounts set voided_at=now(),voided_by=actor,void_reason=trim(p_input->>'reason') where id=d.id;
     update ch_bookings set discount_paise=discount_paise-d.amount_paise where id=b.id;
     insert into ch_audit(action,details) values('booking_discount_voided',jsonb_build_object('id',b.id,'discount_id',d.id,'actor',actor,'amount_paise',d.amount_paise,'reason',p_input->>'reason'));
   else
     update ch_booking_receipts set voided_at=now(),voided_by=actor,void_reason=trim(p_input->>'reason') where id=r.id;
     update ch_bookings set offline_received_paise=offline_received_paise-r.amount_paise where id=b.id;
     insert into ch_audit(action,details) values('payment_entry_voided',jsonb_build_object('id',b.id,'receipt_id',r.id,'actor',actor,'amount_paise',r.amount_paise,'reason',p_input->>'reason'));
   end if;
 end if;
 return ch_payments('booking',jsonb_build_object('id',b.id));
end $$;

-- Recheck the income/tax split when the net price changes.

create or replace function public.ch_kpi_validate(v jsonb,b public.ch_bookings)
returns jsonb language plpgsql security invoker set search_path=public,pg_temp as $$
declare k jsonb:='{}';f text;n bigint;total bigint:=0;booked date;st text;kind text;
 today date:=(now() at time zone 'Asia/Kolkata')::date;sale bigint;
begin
 if jsonb_typeof(v) is distinct from 'object' then raise exception 'KPI_INVALID';end if;
 booked:=nullif(v->>'booked_on','')::date;
 if booked is not null and (booked>b.check_in or booked>today or booked<'2000-01-01') then raise exception 'KPI_BOOKED_DATE';end if;
 st:=coalesce(v->>'stay_status','unverified');kind:=coalesce(v->>'stay_kind','paid');
 if st not in ('unverified','in_house','checked_out','no_show') or kind not in ('paid','complimentary') then raise exception 'KPI_INVALID';end if;
 if (st='in_house' and (b.status<>'confirmed' or b.check_in>today or b.check_out<=today)) or
    (st='checked_out' and (b.status<>'confirmed' or b.check_out>today)) or
    (st='no_show' and (b.status<>'cancelled' or b.check_in>today)) then raise exception 'KPI_STAY_STATUS';end if;
 k:=jsonb_build_object('booked_on',booked,'stay_status',st,'stay_kind',kind);
 foreach f in array array['room_revenue_paise','food_revenue_paise','transfer_revenue_paise','other_revenue_paise','tax_paise','commission_paise','gateway_fee_paise'] loop
  if v->>f is null then n:=null;
  elsif jsonb_typeof(v->f)<>'number' or (v->>f)!~'^[0-9]+$' then raise exception 'KPI_INVALID';
  else n:=(v->>f)::bigint;if n<0 or n>1000000000 then raise exception 'KPI_INVALID';end if;end if;
  k:=k||jsonb_build_object(f,n);
 end loop;
 foreach f in array array['revenue_confirmed','costs_confirmed'] loop
  if v?f and jsonb_typeof(v->f)<>'boolean' then raise exception 'KPI_INVALID';end if;
  k:=k||jsonb_build_object(f,coalesce((v->>f)::boolean,false));
 end loop;
 if (k->>'revenue_confirmed')::boolean then
  foreach f in array array['room_revenue_paise','food_revenue_paise','transfer_revenue_paise','other_revenue_paise','tax_paise'] loop
   if k->>f is null then raise exception 'KPI_REVENUE_SPLIT';end if;total:=total+(k->>f)::bigint;
  end loop;
  sale:=coalesce(b.sale_amount_paise,case when not b.owner_entry and b.source='website' then b.total_paise end);
  if sale is null or total<>greatest(0,sale-b.discount_paise-b.refunded_paise) or (kind='complimentary' and (k->>'room_revenue_paise')::bigint<>0) then raise exception 'KPI_REVENUE_SPLIT';end if;
 end if;
 if (k->>'costs_confirmed')::boolean and (k->>'commission_paise' is null or k->>'gateway_fee_paise' is null) then raise exception 'KPI_COSTS';end if;
 return k;
end $$;

create or replace function public.ch_kpi_changed() returns trigger
language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if (new.sale_amount_paise,new.total_paise,new.refunded_paise,new.discount_paise) is distinct from (old.sale_amount_paise,old.total_paise,old.refunded_paise,old.discount_paise) then
  new.kpi:=new.kpi||jsonb_build_object('revenue_confirmed',false);
 end if;
 if (new.check_in,new.check_out,new.status) is distinct from (old.check_in,old.check_out,old.status) then
  new.kpi:=new.kpi||jsonb_build_object('stay_status','unverified');
  if nullif(new.kpi->>'booked_on','')::date>new.check_in then new.kpi:=new.kpi||jsonb_build_object('booked_on',null);end if;
 end if;
 return new;
end $$;

create or replace function public.ch_kpi_review_changed() returns trigger
language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if tg_table_name='ch_bookings' then
  if tg_op='INSERT' then
   update ch_kpi_periods set bookings_complete=false,costs_complete=false where month between date_trunc('month',new.check_in)::date and date_trunc('month',new.check_out-1)::date;
  elsif (new.check_in,new.check_out,new.room_ids,new.guests,new.meal_plan,new.status,new.kpi,new.sale_amount_paise,new.refunded_paise,new.discount_paise) is distinct from (old.check_in,old.check_out,old.room_ids,old.guests,old.meal_plan,old.status,old.kpi,old.sale_amount_paise,old.refunded_paise,old.discount_paise) then
   update ch_kpi_periods set bookings_complete=false,costs_complete=false where month between date_trunc('month',least(old.check_in,new.check_in))::date and date_trunc('month',greatest(old.check_out,new.check_out)-1)::date;
  end if;
 else
  if tg_op='INSERT' then
   if new.out_of_order then update ch_kpi_periods set bookings_complete=false where month=date_trunc('month',new.stay_date)::date;end if;
  elsif new.out_of_order is distinct from old.out_of_order then
   update ch_kpi_periods set bookings_complete=false where month=date_trunc('month',new.stay_date)::date;
  end if;
 end if;
 return new;
end $$;

revoke execute on function public.ch_booking_finance(public.ch_bookings),public.ch_payments(text,jsonb),
 public.ch_kpi_validate(jsonb,public.ch_bookings),public.ch_kpi_changed(),public.ch_kpi_review_changed() from public,anon,authenticated;
grant execute on function public.ch_booking_finance(public.ch_bookings),public.ch_payments(text,jsonb),
 public.ch_kpi_validate(jsonb,public.ch_bookings) to service_role;
commit;

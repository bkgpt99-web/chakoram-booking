-- Reserve all six rooms with the actual party size. Only the nightly room
-- charge has a minimum; never pad guest counts for meals, reports or payment.
begin;
create or replace function public.ch_group_quote(a date,z date,g integer)
returns jsonb language plpgsql immutable security invoker set search_path=public,pg_temp as $$
declare
 per_person constant integer:=284000;
 minimum_nightly constant integer:=3408000;
 nightly integer;
begin
 if g is null or g not between 1 and 16 or a is null or z is null or z-a not between 1 and 30 then raise exception 'GROUP_SIZE';end if;
 nightly:=greatest(minimum_nightly,per_person*g);
 return jsonb_build_object('id','group','name','Group package','min_guests',1,'max_guests',16,'fits',true,
   'inclusions','Group · Breakfast, lunch, dinner, pickup and drop',
   'per_person_paise',per_person,'minimum_nightly_paise',minimum_nightly,
   'nightly_paise',nightly,'total_paise',(z-a)*nightly,
   'nightly_rates',(select jsonb_agg(jsonb_build_object('date',a+i,'per_person_paise',per_person,
      'guests',g,'minimum_nightly_paise',minimum_nightly,'total_paise',nightly) order by i) from generate_series(0,z-a-1) i));
end $$;

create or replace function public.ch_package_guard() returns trigger
language plpgsql security invoker set search_path=public,pg_temp as $$
begin
 if new.group_package and (new.guests is null or new.guests not between 1 and 16 or
   cardinality(new.room_ids)<>6 or not (new.room_ids @> array['D1','D2','D3','D4','D5','P1']) or
   new.meal_plan is distinct from 'package' or new.total_paise<>greatest(3408000,284000*new.guests)*(new.check_out-new.check_in) or
   (new.owner_entry and new.sale_amount_paise is distinct from new.total_paise))
 then raise exception 'GROUP_LOCKED';end if;
 return new;
end $$;

revoke execute on function public.ch_group_quote(date,date,integer),public.ch_package_guard()
 from public,anon,authenticated;
grant execute on function public.ch_group_quote(date,date,integer) to service_role;
commit;

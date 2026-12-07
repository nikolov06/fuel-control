-- =====================================================================
-- Карти за гориво, отбелязване на редове извън сметката, upsert при импорт
-- Пусни в SQL Editor след 20261129000008_vehicle_brand_model.sql (може и повторно)
-- =====================================================================

-- ---------- Карти ----------
-- Картата има предимство пред рег. номера от файла: в Лукойл номерът понякога е сгрешен
-- (напр. "В 0773 АЕ" вместо "СВ 0773 АЕ").
create table if not exists public.fuel_cards (
  card_no              text primary key,
  plate                text not null references public.vehicles(plate) on update cascade,
  valid_from           date not null,
  valid_to             date,                         -- null = без край
  count_in_allocation  boolean not null default true, -- false: редовете се пазят, но не влизат в "Заредено"
  note                 text,
  created_at           timestamptz not null default now(),
  check (valid_to is null or valid_to >= valid_from)
);

alter table public.fuel_cards enable row level security;
drop policy if exists "auth_all" on public.fuel_cards;
create policy "auth_all" on public.fuel_cards for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.fuel_cards to authenticated;
grant all on public.fuel_cards to service_role;

-- ---------- Редове, които не се броят ----------
-- Не се трият, за да остане следа. В сметката влизат само редовете с excluded_reason is null.
alter table public.refuels add column if not exists excluded_reason text;

-- ---------- Уникален ключ на зарежданията с карта и бон ----------
-- Ръчните редове и тези от пътни листове нямат карта и бон: за тях остава row_hash.
do $$
declare v_dups text;
begin
  select string_agg(format('%s / бон %s / %s (%s реда)', card, receipt_no, product, n), '; ')
    into v_dups
    from (select card, receipt_no, product, count(*) n from public.refuels
          where card is not null and receipt_no is not null
          group by 1, 2, 3 having count(*) > 1) d;
  if v_dups is not null then
    raise exception 'Има повтарящи се зареждания по (карта, бон, стока), ключът не може да се добави: %', v_dups;
  end if;
end $$;

create unique index if not exists refuels_card_receipt_product
  on public.refuels (card, receipt_no, product)
  where card is not null and receipt_no is not null;

-- ---------- Колата и причината за изключване по картата ----------
create or replace function public.card_plate(p_card text, p_ts timestamp)
returns text language sql stable set search_path = public as $$
  select plate from public.fuel_cards
   where card_no = p_card and p_ts::date >= valid_from and (valid_to is null or p_ts::date <= valid_to)
$$;

create or replace function public.card_excluded_reason(p_card text, p_ts timestamp)
returns text language sql stable set search_path = public as $$
  select 'картата не се брои в разпределението' from public.fuel_cards
   where card_no = p_card and not count_in_allocation
     and p_ts::date >= valid_from and (valid_to is null or p_ts::date <= valid_to)
$$;

-- ---------- Карти ----------
insert into public.fuel_cards (card_no, plate, valid_from, count_in_allocation, note)
values
  ('7825631300001279805', 'CB0773AE', '2026-10-01', true,
   'В Лукойл номерът е "В 0773 АЕ"'),
  ('102506527',           'TX3107AK', '2026-10-01', false,
   'Колата зарежда и другаде; в разпределението се брои само картата на КОРН СТАР 7825631300001339682')
on conflict (card_no) do update set
  plate = excluded.plate, valid_from = excluded.valid_from,
  count_in_allocation = excluded.count_in_allocation, note = excluded.note;

-- Вече записаните редове: кола по картата и изключване
update public.refuels r
   set plate = public.card_plate(r.card, r.ts)
 where public.card_plate(r.card, r.ts) is not null
   and r.plate is distinct from public.card_plate(r.card, r.ts);

update public.refuels r
   set excluded_reason = public.card_excluded_reason(r.card, r.ts)
 where r.excluded_reason is null
   and public.card_excluded_reason(r.card, r.ts) is not null;

-- ---------- Импорт ----------
-- Колата: първо по картата (fuel_cards към датата), после по нормализирания рег. номер.
-- Редовете с карта и бон са upsert по (карта, бон, стока): повторен импорт обновява, не дублира.
-- Повтарящ се ключ в един файл: количеството и стойността се събират (и се връщат в merged).
create or replace function public.import_refuels(p_rows jsonb, p_file text default null, p_source text default 'lukoil')
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_total int; v_inserted int := 0; v_updated int := 0; v_n int; v_matched int;
  v_unmatched_plates jsonb; v_merged jsonb;
begin
  create temp table _raw on commit drop as
  select nullif(r->>'card', '')                            as card,
         (r->>'ts')::timestamp                             as ts,
         nullif(r->>'receipt_no', '')                      as receipt_no,
         r->>'product'                                     as product,
         r->>'fuel_category'                               as fuel_category,
         (r->>'unit_price')::numeric                       as unit_price,
         (r->>'liters')::numeric                           as liters,
         (r->>'amount')::numeric                           as amount,
         r->>'station'                                     as station,
         r->>'company'                                     as company,
         r->>'invoice_no'                                  as invoice_no,
         nullif(r->>'invoice_date', '')::date              as invoice_date,
         r->>'plate_raw'                                   as plate_raw,
         ord
  from jsonb_array_elements(p_rows) with ordinality as t(r, ord);

  get diagnostics v_total = row_count;

  -- Еднакъв ключ в един файл: събира количество и стойност (без тихо губене на ред)
  select coalesce(jsonb_agg(jsonb_build_object('card', card, 'receipt_no', receipt_no, 'product', product,
                                               'rows', n, 'liters', l)), '[]'::jsonb)
    into v_merged
    from (select card, receipt_no, product, count(*) n, sum(liters) l from _raw
          where card is not null and receipt_no is not null
          group by 1, 2, 3 having count(*) > 1) m;

  create temp table _in on commit drop as
  with g as (
    select card, receipt_no, product,
           min(ts) as ts, sum(liters) as liters, sum(amount) as amount,
           (array_agg(unit_price order by ord))[1] as unit_price,
           (array_agg(fuel_category order by ord))[1] as fuel_category,
           (array_agg(station order by ord))[1] as station,
           (array_agg(company order by ord))[1] as company,
           (array_agg(invoice_no order by ord))[1] as invoice_no,
           (array_agg(invoice_date order by ord))[1] as invoice_date,
           (array_agg(plate_raw order by ord))[1] as plate_raw
    from _raw where card is not null and receipt_no is not null
    group by card, receipt_no, product
    union all
    select card, receipt_no, product, ts, liters, amount, unit_price, fuel_category, station, company,
           invoice_no, invoice_date, plate_raw
    from _raw where card is null or receipt_no is null
  )
  select coalesce(public.card_plate(card, ts), public.normalize_plate(plate_raw)) as plate,
         public.card_excluded_reason(card, ts) as excluded_reason,
         (card is not null and receipt_no is not null) as keyed,
         g.*
  from g;

  -- Попълва празна карта на машината (без карти, които са описани в fuel_cards)
  update public.vehicles v
     set lukoil_card = x.card
    from (select distinct on (plate) plate, card from _in
          where plate is not null and card is not null
            and not exists (select 1 from public.fuel_cards fc where fc.card_no = _in.card)
          order by plate, ts desc) x
   where v.plate = x.plate and v.lukoil_card is null;

  -- С карта и бон: upsert
  with up as (
    insert into public.refuels (ts, plate, plate_raw, card, fuel_type, fuel_category, product, liters,
                                unit_price, amount, station, company, invoice_no, invoice_date,
                                receipt_no, source_file, source, row_hash, excluded_reason)
    select ts, plate, plate_raw, card, fuel_category, fuel_category, product, liters,
           unit_price, amount, station, company, invoice_no, invoice_date, receipt_no, p_file, p_source,
           md5(concat_ws('|', card, receipt_no, product, ts::text, liters::text)), excluded_reason
    from _in where keyed
    on conflict (card, receipt_no, product) where card is not null and receipt_no is not null
    do update set
      ts = excluded.ts, plate = excluded.plate, plate_raw = excluded.plate_raw,
      fuel_type = excluded.fuel_type, fuel_category = excluded.fuel_category,
      liters = excluded.liters, unit_price = excluded.unit_price, amount = excluded.amount,
      station = excluded.station, company = excluded.company,
      invoice_no = excluded.invoice_no, invoice_date = excluded.invoice_date,
      source_file = excluded.source_file, source = excluded.source,
      excluded_reason = excluded.excluded_reason
    returning (xmax = 0) as is_new
  )
  select count(*) filter (where is_new), count(*) filter (where not is_new)
    into v_inserted, v_updated from up;

  -- Без карта или бон (ръчни): както досега, по row_hash
  insert into public.refuels (ts, plate, plate_raw, card, fuel_type, fuel_category, product, liters,
                              unit_price, amount, station, company, invoice_no, invoice_date,
                              receipt_no, source_file, source, row_hash, excluded_reason)
  select ts, plate, plate_raw, card, fuel_category, fuel_category, product, liters,
         unit_price, amount, station, company, invoice_no, invoice_date, receipt_no, p_file, p_source,
         case when card is null and receipt_no is null
              then md5(concat_ws('|', 'manual', plate, station, product, ts::text, liters::text))
              else md5(concat_ws('|', card, receipt_no, product, ts::text, liters::text)) end,
         excluded_reason
  from _in where not keyed
  on conflict (row_hash) do nothing;
  get diagnostics v_n = row_count;
  v_inserted := v_inserted + v_n;

  select count(*) into v_matched from _in i where exists (select 1 from public.vehicles v where v.plate = i.plate);

  select coalesce(jsonb_agg(jsonb_build_object('plate', plate, 'company', company, 'rows', n, 'liters', l)
                            order by company, plate), '[]'::jsonb)
    into v_unmatched_plates
    from (select plate, max(company) as company, count(*) as n, sum(liters) as l
          from _in i where not exists (select 1 from public.vehicles v where v.plate = i.plate)
          group by plate) u;

  return jsonb_build_object('total', v_total, 'rows', (select count(*) from _in),
                            'inserted', v_inserted, 'updated', v_updated,
                            'duplicates', (select count(*) from _in) - v_inserted - v_updated,
                            'matched_rows', v_matched, 'unmatched_rows', (select count(*) from _in) - v_matched,
                            'excluded_rows', (select count(*) from _in where excluded_reason is not null),
                            'merged', v_merged, 'unmatched_plates', v_unmatched_plates);
end $$;

grant execute on function public.import_refuels(jsonb, text, text) to authenticated;
grant execute on function public.card_plate(text, timestamp), public.card_excluded_reason(text, timestamp) to authenticated;

-- ---------- Месечна справка: без изключените редове ----------
create or replace view public.v_monthly_fuel
with (security_invoker = true) as
with month_ends as (
  select distinct snap_date as end_date
  from public.snapshots
  where snap_date = (date_trunc('month', snap_date) + interval '1 month - 1 day')::date
),
months as (
  select to_char(end_date, 'YYYY-MM') as ym,
         (date_trunc('month', end_date) - interval '1 day')::date as start_date,
         end_date
  from month_ends me
  where exists (select 1 from public.snapshots x
                where x.snap_date = (date_trunc('month', me.end_date) - interval '1 day')::date)
),
base as (
  select m.ym, m.start_date, m.end_date, v.*,
         s.can_fuel_level as raw_s, e.can_fuel_level as raw_e,
         coalesce(nullif(s.can_odometer, 0), s.gps_odometer) as odo_s,
         coalesce(nullif(e.can_odometer, 0), e.gps_odometer) as odo_e,
         s.can_total_fuel_used as cfu_s, e.can_total_fuel_used as cfu_e,
         (s.plate is not null) as has_s, (e.plate is not null) as has_e,
         rf.refueled, rf.refuel_amount, rf.categories
  from months m
  cross join public.vehicles v
  left join public.snapshots s on s.plate = v.plate and s.snap_date = m.start_date
  left join public.snapshots e on e.plate = v.plate and e.snap_date = m.end_date
  left join lateral (
    select coalesce(sum(r.liters), 0) as refueled,
           coalesce(sum(r.amount), 0) as refuel_amount,
           array_agg(distinct r.fuel_category) filter (where r.fuel_category is not null) as categories
    from public.refuels r
    where r.plate = v.plate
      and r.ts >  m.start_date + time '23:59:59'
      and r.ts <= m.end_date   + time '23:59:59'
      and coalesce(r.fuel_category, r.fuel_type, 'Дизел') not in ('AdBlue', 'Друго')
      and coalesce(r.fuel_type, '') not ilike '%adblue%'
      and r.excluded_reason is null
  ) rf on true
  where v.active
),
calc as (
  select b.*,
         b.odo_e - b.odo_s as km,
         public.fuel_liters(b.raw_s, b.fuel_level_unit, b.tank_liters) as fuel_s,
         public.fuel_liters(b.raw_e, b.fuel_level_unit, b.tank_liters) as fuel_e,
         case when b.cfu_s > 0 and b.cfu_e > 0 then b.cfu_e - b.cfu_s end as can_used
  from base b
),
calc2 as (
  select c.*,
         c.fuel_s + c.refueled - c.fuel_e as used,
         case when c.km > 0 then round((c.fuel_s + c.refueled - c.fuel_e) / c.km * 100, 2) end as l_100km
  from calc c
)
select
  ym                       as "Месец",
  plate                    as "Рег. номер",
  name                     as "Име",
  tank_liters              as "Резервоар (л)",
  odo_s                    as "Одометър начало",
  odo_e                    as "Одометър край",
  km                       as "Км",
  fuel_s                   as "Гориво начало (л)",
  refueled                 as "Заредено (л)",
  fuel_e                   as "Гориво край (л)",
  round(used, 2)           as "Изразходвано (л)",
  l_100km                  as "л/100 км",
  norm_l_100km             as "Норма л/100км",
  case when l_100km is not null and norm_l_100km > 0
       then round((l_100km - norm_l_100km) / norm_l_100km * 100, 1) end as "Откл. от норма %",
  round(can_used, 2)       as "CAN разход (л)",
  array_to_string(array_remove(array[
    case when not has_s then 'няма начална снимка' end,
    case when not has_e then 'няма крайна снимка' end,
    case when has_s and has_e and raw_s is null then 'няма ниво на горивото (CAN)' end,
    case when fuel_level_unit = '%' and coalesce(tank_liters, 0) = 0
              and (raw_s is not null or raw_e is not null) then 'ниво в %, но няма въведен резервоар' end,
    case when fuel_level_unit = 'l' and tank_liters > 150 and raw_s between 0 and 100
              and raw_e between 0 and 100 then 'ниво ≤100 при голям резервоар — провери дали не е в %' end,
    case when km < 0 then 'отрицателен пробег' end,
    case when km > 25000 then 'нереален пробег' end,
    case when tank_liters > 0 and (fuel_s > tank_liters * 1.05 or fuel_e > tank_liters * 1.05)
         then 'ниво > резервоар' end,
    case when used < 0 then 'отрицателен разход' end,
    case when refueled > 0 and km = 0 then 'зареждане без пробег' end,
    case when refueled > 0 and not has_e then 'зареждания, но няма GPS данни' end,
    case when fuel_type is not null and categories is not null
              and not (fuel_type = all(categories)) then 'заредено различно гориво от вида на машината' end,
    case when l_100km is not null and norm_l_100km > 0
              and abs(l_100km - norm_l_100km) / norm_l_100km > 0.15
         then case when l_100km > norm_l_100km then 'над нормата' else 'под нормата' end end,
    case when used > 0 and can_used is not null and abs(can_used - used) / used > 0.10
         then 'CAN брояч ≠ баланс' end
  ], null), '; ')          as "Бележки",
  start_date               as "Начална дата",
  end_date                 as "Крайна дата",
  round(refuel_amount, 2)  as "Стойност зареждания",
  company                  as "Фирма"
from calc2;

grant select on public.v_monthly_fuel to authenticated;

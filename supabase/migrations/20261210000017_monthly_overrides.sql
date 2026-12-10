-- =====================================================================
-- Ръчни корекции в месечната справка: начално количество гориво и норма
-- (сверка с отчета на счетоводството). Пази се само последната стойност.
-- Празна стойност = връщане към изчисленото (GPS / нормата на машината).
-- Пусни в SQL Editor след 20261209000016_ins_premium_tax.sql.
-- =====================================================================

create table if not exists public.monthly_overrides (
  month           text not null check (month ~ '^\d{4}-\d{2}$'),
  plate           text not null references public.vehicles(plate) on update cascade on delete cascade,
  opening_liters  numeric check (opening_liters >= 0),
  norm_l_100km    numeric check (norm_l_100km > 0),
  updated_at      timestamptz not null default now(),
  primary key (month, plate)
);

alter table public.monthly_overrides enable row level security;
drop policy if exists "auth_all" on public.monthly_overrides;
create policy "auth_all" on public.monthly_overrides for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.monthly_overrides to authenticated;
grant all on public.monthly_overrides to service_role;

-- Изгледът получава нови колони, затова се създава наново
drop view if exists public.v_monthly_fuel;

create view public.v_monthly_fuel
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
         rf.refueled, rf.refuel_amount, rf.categories,
         o.opening_liters as ovr_opening, o.norm_l_100km as ovr_norm
  from months m
  cross join public.vehicles v
  left join public.snapshots s on s.plate = v.plate and s.snap_date = m.start_date
  left join public.snapshots e on e.plate = v.plate and e.snap_date = m.end_date
  left join public.monthly_overrides o on o.plate = v.plate and o.month = m.ym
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
         coalesce(b.ovr_opening, public.fuel_liters(b.raw_s, b.fuel_level_unit, b.tank_liters)) as fuel_s,
         coalesce(b.ovr_norm, b.norm_l_100km) as norm_m,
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
  norm_m                   as "Норма л/100км",
  case when l_100km is not null and norm_m > 0
       then round(l_100km - norm_m, 2) end as "Откл. от норма л/100км",
  case when l_100km is not null and norm_m > 0
       then round((l_100km - norm_m) / norm_m * 100, 1) end as "Откл. от норма %",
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
    case when l_100km is not null and norm_m > 0
              and abs(l_100km - norm_m) / norm_m > 0.15
         then case when l_100km > norm_m then 'над нормата' else 'под нормата' end end,
    case when used > 0 and can_used is not null and abs(can_used - used) / used > 0.10
         then 'CAN брояч ≠ баланс' end
  ], null), '; ')          as "Бележки",
  start_date               as "Начална дата",
  end_date                 as "Крайна дата",
  round(refuel_amount, 2)  as "Стойност зареждания",
  company                  as "Фирма",
  (ovr_opening is not null) as "_ръчно_начало",
  (ovr_norm is not null)    as "_ръчна_норма"
from calc2;

grant select on public.v_monthly_fuel to authenticated;

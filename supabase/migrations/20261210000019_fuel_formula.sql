-- =====================================================================
-- Месечна справка: остатъкът се смята по формула (вариант 4).
--
--   Гориво начало = краят на предходния месец (или изрично въведено начало)
--   Изразходвано  = 1) въведено на ръка (изключение / сверка)
--                   2) CAN брояч на разхода
--                   3) пътен лист (консумация по нормата на деня)
--                   4) км × норма
--   Гориво край   = начало + заредено − изразходвано  (не се редактира)
--
-- Нивото по GPS остава за контрол: "Гориво край GPS (л)".
-- Ръчният край (closing_liters) отпада: за 10.2026 се превръща в
-- изразходвано = начало + заредено − край, т.е. "За изписване" на счетоводството.
-- Пусни в SQL Editor след 20261210000018_monthly_closing.sql.
-- =====================================================================

alter table public.monthly_overrides add column if not exists used_liters numeric;

drop view if exists public.v_monthly_fuel;

-- Ръчният край става ръчно изразходвано (със заредените литри към момента)
update public.monthly_overrides o
   set used_liters = round(o.opening_liters + coalesce(rf.liters, 0) - o.closing_liters, 3),
       updated_at = now()
  from (
    select x.plate, x.month,
           (select sum(r.liters) from public.refuels r
             where r.plate = x.plate
               and r.ts >  (to_date(x.month || '-01', 'YYYY-MM-DD') - 1) + time '23:59:59'
               and r.ts <= ((to_date(x.month || '-01', 'YYYY-MM-DD') + interval '1 month - 1 day')::date) + time '23:59:59'
               and coalesce(r.fuel_category, r.fuel_type, 'Дизел') not in ('AdBlue', 'Друго')
               and coalesce(r.fuel_type, '') not ilike '%adblue%'
               and r.excluded_reason is null) as liters
      from public.monthly_overrides x
     where x.closing_liters is not null and x.opening_liters is not null
  ) rf
 where o.plate = rf.plate and o.month = rf.month
   and o.closing_liters is not null and o.opening_liters is not null;

alter table public.monthly_overrides drop column if exists closing_liters;

create view public.v_monthly_fuel
with (security_invoker = true) as
with recursive month_ends as (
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
  select m.ym, to_char(m.start_date, 'YYYY-MM') as prev_ym, m.start_date, m.end_date, v.*,
         s.can_fuel_level as raw_s, e.can_fuel_level as raw_e,
         coalesce(nullif(s.can_odometer, 0), s.gps_odometer) as odo_s,
         coalesce(nullif(e.can_odometer, 0), e.gps_odometer) as odo_e,
         s.can_total_fuel_used as cfu_s, e.can_total_fuel_used as cfu_e,
         (s.plate is not null) as has_s, (e.plate is not null) as has_e,
         rf.refueled, rf.refuel_amount, rf.categories,
         o.opening_liters as ovr_opening, o.used_liters as ovr_used, o.norm_l_100km as ovr_norm,
         tm.km_total as trip_km, tm.consumed as trip_consumed
  from months m
  cross join public.vehicles v
  left join public.snapshots s on s.plate = v.plate and s.snap_date = m.start_date
  left join public.snapshots e on e.plate = v.plate and e.snap_date = m.end_date
  left join public.monthly_overrides o on o.plate = v.plate and o.month = m.ym
  left join public.trip_months tm on tm.plate = v.plate and tm.month = m.ym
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
         coalesce(b.odo_e - b.odo_s, b.trip_km) as km,
         (b.odo_e is null or b.odo_s is null) and b.trip_km is not null as km_from_trip,
         public.fuel_liters(b.raw_s, b.fuel_level_unit, b.tank_liters) as gps_s,
         public.fuel_liters(b.raw_e, b.fuel_level_unit, b.tank_liters) as gps_e,
         coalesce(b.ovr_norm, b.norm_l_100km) as norm_m,
         case when b.cfu_s > 0 and b.cfu_e > 0 and b.cfu_e >= b.cfu_s then b.cfu_e - b.cfu_s end as can_used
  from base b
),
calc_used as (
  select c.*,
         case when c.ovr_used is not null then c.ovr_used
              when c.can_used is not null then c.can_used
              when c.trip_consumed is not null then c.trip_consumed
              when c.km is not null and c.norm_m > 0 then round(c.km * c.norm_m / 100, 3)
         end as used,
         case when c.ovr_used is not null then 'ръчно'
              when c.can_used is not null then 'CAN'
              when c.trip_consumed is not null then 'пътен лист'
              when c.km is not null and c.norm_m > 0 then 'км × норма'
         end as used_by
  from calc c
),
-- Веригата по месеци: началото на всеки месец е краят на предходния
chain as (
  select u.plate, u.ym,
         coalesce(u.ovr_opening, u.gps_s) as fuel_s,
         coalesce(u.ovr_opening, u.gps_s) + u.refueled - u.used as fuel_e
  from calc_used u
  where not exists (select 1 from calc_used p where p.plate = u.plate and p.ym = u.prev_ym)
  union all
  select u.plate, u.ym,
         coalesce(u.ovr_opening, p.fuel_e, u.gps_s) as fuel_s,
         coalesce(u.ovr_opening, p.fuel_e, u.gps_s) + u.refueled - u.used as fuel_e
  from chain p
  join calc_used u on u.plate = p.plate and u.prev_ym = p.ym
),
calc2 as (
  select u.*, ch.fuel_s, ch.fuel_e,
         case when u.km > 0 and u.used is not null then round(u.used / u.km * 100, 2) end as l_100km
  from calc_used u
  join chain ch on ch.plate = u.plate and ch.ym = u.ym
)
select
  ym                       as "Месец",
  plate                    as "Рег. номер",
  name                     as "Име",
  tank_liters              as "Резервоар (л)",
  odo_s                    as "Одометър начало",
  odo_e                    as "Одометър край",
  km                       as "Км",
  round(fuel_s, 3)         as "Гориво начало (л)",
  refueled                 as "Заредено (л)",
  round(used, 3)           as "Изразходвано (л)",
  used_by                  as "Изразходвано по",
  round(fuel_e, 3)         as "Гориво край (л)",
  gps_e                    as "Гориво край GPS (л)",
  l_100km                  as "л/100 км",
  norm_m                   as "Норма л/100км",
  case when l_100km is not null and norm_m > 0
       then round(l_100km - norm_m, 2) end as "Откл. от норма л/100км",
  case when l_100km is not null and norm_m > 0
       then round((l_100km - norm_m) / norm_m * 100, 1) end as "Откл. от норма %",
  round(can_used, 2)       as "CAN разход (л)",
  array_to_string(array_remove(array[
    case when not has_s and not km_from_trip then 'няма начална снимка' end,
    case when not has_e and not km_from_trip then 'няма крайна снимка' end,
    case when km_from_trip then 'км от пътния лист' end,
    case when used is null then 'няма CAN, пътен лист или норма: изразходваното не е изчислено' end,
    case when fuel_level_unit = '%' and coalesce(tank_liters, 0) = 0
              and (raw_s is not null or raw_e is not null) then 'ниво в %, но няма въведен резервоар' end,
    case when km < 0 then 'отрицателен пробег' end,
    case when km > 25000 then 'нереален пробег' end,
    case when fuel_e < 0 then 'отрицателен остатък' end,
    case when tank_liters > 0 and fuel_e > tank_liters * 1.05 then 'остатък > резервоар' end,
    case when refueled > 0 and km = 0 then 'зареждане без пробег' end,
    case when fuel_type is not null and categories is not null
              and not (fuel_type = all(categories)) then 'заредено различно гориво от вида на машината' end,
    case when l_100km is not null and norm_m > 0
              and abs(l_100km - norm_m) / norm_m > 0.15
         then case when l_100km > norm_m then 'над нормата' else 'под нормата' end end
  ], null), '; ')          as "Бележки",
  start_date               as "Начална дата",
  end_date                 as "Крайна дата",
  round(refuel_amount, 2)  as "Стойност зареждания",
  company                  as "Фирма",
  (ovr_opening is not null) as "_ръчно_начало",
  (ovr_norm is not null)    as "_ръчна_норма",
  (ovr_used is not null)    as "_ръчно_изразходвано"
from calc2;

grant select on public.v_monthly_fuel to authenticated;

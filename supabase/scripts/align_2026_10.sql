-- Изравняване с отчета на счетоводството за 10.2026
-- Начало на 10.2026 = Кол-во към дата − заредено през октомври (по приложението)
-- Начало на 11.2026 = Остатък към 31.10 по отчета
-- Колите с Кол-во = 0 (продадени, на съхранение) не се пипат.
with acc(plate, kol, ostatak) as (values
    ('B0288TT', 105.325, 2.805),
    ('B0289TT', 272.461, 13.978),
    ('B0290TT', 254.252, 24.652),
    ('B0662TH', 99.151, 3.078),
    ('B0729TH', 136.081, 31.791),
    ('B0754XE', 65.471, 16.005),
    ('B0786TM', 105.407, 3.254),
    ('B0788TM', 178.388, 4.067),
    ('B1021XE', 233.608, 20.749),
    ('B1112BT', 205.181, 26.455),
    ('B1293TA', 294.047, 17.521),
    ('B1660HT', 209.799, 18.799),
    ('B2278XA', 225.092, 40.502),
    ('B2375HM', 374.445, 3.645),
    ('B2377TM', 104.954, 2.006),
    ('B2955BC', 137.255, 33.748),
    ('B3476BT', 136.100, 6.719),
    ('B3612TH', 413.479, 21.837),
    ('B3722HP', 181.876, 0.033),
    ('B3725HP', 9.983, 1.745),
    ('B4913HT', 235.504, 22.205),
    ('B5137TP', 403.666, 5.782),
    ('B5430BA', 93.539, 9.122),
    ('B5431BA', 152.909, 63.611),
    ('B5616XB', 258.035, 0.617),
    ('B5849XB', 515.042, 1.682),
    ('B6011XA', 516.040, 47.180),
    ('B6194HK', 63.205, 5.850),
    ('B6245HK', 52.596, 12.523),
    ('B6293HT', 135.841, 6.791),
    ('B7512TH', 83.053, 1.771),
    ('B7827BX', 72.256, 2.128),
    ('B7829BX', 68.829, 16.960),
    ('B8004TK', 87.976, 13.003),
    ('B8018BT', 37.621, 37.621),
    ('B8046TH', 230.402, 1.142),
    ('B8048TH', 197.045, 11.615),
    ('B8054TK', 83.976, 30.516),
    ('B8381HT', 271.473, 25.478),
    ('B8985TM', 407.893, 17.558),
    ('B9012TT', 392.651, 5.051),
    ('B9013TT', 403.099, 3.436),
    ('B9034TH', 90.379, 10.089),
    ('B9035TH', 87.400, 4.813),
    ('B9040TT', 585.291, 5.221),
    ('B9054BP', 24.027, 1.408),
    ('CB0469OP', 501.452, 2.492),
    ('CB0773AE', 502.376, 25.792),
    ('CB1330TT', 81.777, 3.879),
    ('CB1518KE', 90.206, 9.675),
    ('CB1564HB', 227.970, 59.676),
    ('CB1651PO', 95.991, 6.141),
    ('CB2354XB', 210.574, 21.934),
    ('CB2391HA', 88.882, 2.683),
    ('CB5223MO', 102.042, 9.836),
    ('CB6294BT', 111.920, 11.690),
    ('CB6307BT', 196.684, 59.768),
    ('T2783BT', 61.233, 24.963),
    ('T4947KK', 176.583, 22.968),
    ('T7772TH', 36.352, 3.144),
    ('TX3107AK', 318.252, 24.322),
    ('TX8768AH', 387.867, 62.777)
),
refuel as (
  select r.plate, sum(r.liters) as liters
    from public.refuels r
   where r.ts >  '2026-09-30 23:59:59' and r.ts <= '2026-10-31 23:59:59'
     and r.excluded_reason is null
     and coalesce(r.fuel_category, r.fuel_type, 'Дизел') not in ('AdBlue', 'Друго')
     and coalesce(r.fuel_type, '') not ilike '%adblue%'
   group by r.plate
),
src as (
  select a.plate, a.kol, a.ostatak, coalesce(f.liters, 0) as zaredeno,
         round(a.kol - coalesce(f.liters, 0), 3) as nachalo_10
    from acc a
    join public.vehicles v on v.plate = a.plate
    left join refuel f on f.plate = a.plate
),
ins as (
  insert into public.monthly_overrides (month, plate, opening_liters, updated_at)
  select m.month, s.plate, case m.month when '2026-10' then s.nachalo_10 else s.ostatak end, now()
    from src s
   cross join (values ('2026-10'), ('2026-11')) m(month)
   where (m.month = '2026-10' and s.nachalo_10 >= 0) or m.month = '2026-11'
  on conflict (month, plate) do update
     set opening_liters = excluded.opening_liters, updated_at = now()
  returning month, plate, opening_liters
)
select s.plate as "кола", s.kol as "кол-во", s.zaredeno as "заредено",
       s.nachalo_10 as "начало 10.2026", s.ostatak as "начало 11.2026",
       case when s.nachalo_10 < 0 then 'НЕ Е ЗАПИСАНО: заредено > кол-во' end as "проблем"
  from src s
 order by (s.nachalo_10 < 0) desc, s.nachalo_10 desc;

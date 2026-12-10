-- Краен остатък за 10.2026 по отчета на счетоводството.
-- Пусни след миграция 20261210000018_monthly_closing.sql.
-- 1) "Гориво край" за 10.2026 = Остатък по отчета
-- 2) Изричните начала за 11.2026 от align_2026_10.sql се махат: вече идват
--    автоматично от края на октомври (числата са същите).
with acc(plate, ostatak) as (values
    ('B0288TT', 2.805),
    ('B0289TT', 13.978),
    ('B0290TT', 24.652),
    ('B0662TH', 3.078),
    ('B0729TH', 31.791),
    ('B0754XE', 16.005),
    ('B0786TM', 3.254),
    ('B0788TM', 4.067),
    ('B1021XE', 20.749),
    ('B1112BT', 26.455),
    ('B1293TA', 17.521),
    ('B1660HT', 18.799),
    ('B2278XA', 40.502),
    ('B2375HM', 3.645),
    ('B2377TM', 2.006),
    ('B2955BC', 33.748),
    ('B3476BT', 6.719),
    ('B3612TH', 21.837),
    ('B3722HP', 0.033),
    ('B3725HP', 1.745),
    ('B4913HT', 22.205),
    ('B5137TP', 5.782),
    ('B5430BA', 9.122),
    ('B5431BA', 63.611),
    ('B5616XB', 0.617),
    ('B5849XB', 1.682),
    ('B6011XA', 47.180),
    ('B6194HK', 5.850),
    ('B6245HK', 12.523),
    ('B6293HT', 6.791),
    ('B7512TH', 1.771),
    ('B7827BX', 2.128),
    ('B7829BX', 16.960),
    ('B8004TK', 13.003),
    ('B8018BT', 37.621),
    ('B8046TH', 1.142),
    ('B8048TH', 11.615),
    ('B8054TK', 30.516),
    ('B8381HT', 25.478),
    ('B8985TM', 17.558),
    ('B9012TT', 5.051),
    ('B9013TT', 3.436),
    ('B9034TH', 10.089),
    ('B9035TH', 4.813),
    ('B9040TT', 5.221),
    ('B9054BP', 1.408),
    ('CB0469OP', 2.492),
    ('CB0773AE', 25.792),
    ('CB1330TT', 3.879),
    ('CB1518KE', 9.675),
    ('CB1564HB', 59.676),
    ('CB1651PO', 6.141),
    ('CB2354XB', 21.934),
    ('CB2391HA', 2.683),
    ('CB5223MO', 9.836),
    ('CB6294BT', 11.690),
    ('CB6307BT', 59.768),
    ('T2783BT', 24.963),
    ('T4947KK', 22.968),
    ('T7772TH', 3.144),
    ('TX3107AK', 24.322),
    ('TX8768AH', 62.777)
),
upd as (
  update public.monthly_overrides o
     set closing_liters = a.ostatak, updated_at = now()
    from acc a
   where o.month = '2026-10' and o.plate = a.plate
  returning o.plate
),
clr as (
  update public.monthly_overrides o
     set opening_liters = null, updated_at = now()
    from acc a
   where o.month = '2026-11' and o.plate = a.plate
  returning o.plate
)
select (select count(*) from upd) as "край 10.2026 записан",
       (select count(*) from clr) as "начало 11.2026 вече от октомври";

-- Редовете за 11.2026 без нито една стойност не са нужни
delete from public.monthly_overrides
 where month = '2026-11'
   and opening_liters is null and closing_liters is null and norm_l_100km is null;

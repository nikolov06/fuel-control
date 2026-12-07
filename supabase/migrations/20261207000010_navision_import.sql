-- =====================================================================
-- Импорт на фактури за покупка на гориво от Navision
--  * нови колони в refuels: доставчик, описание, артикул, ред, себестойност, отстъпка, бележка за проверка
--  * navision_items: артикул → кола (артикулът е отделен за всяка кола)
--  * import_navision: upsert по (фактура, ред), замяна на съвпадащи ръчни редове
--  * reconcile_reinvoices: префактури от фирмите в групата срещу Лукойл (по карта)
--  * import_lukoil проверява префактурите и след импорт на Лукойл
-- Пусни в SQL Editor след 20261204000009_fuel_cards.sql (може и повторно)
-- =====================================================================

-- ---------- Колони ----------
alter table public.refuels add column if not exists supplier     text;     -- доставчик по фактурата
alter table public.refuels add column if not exists description  text;     -- "Описание" от реда, както е във файла
alter table public.refuels add column if not exists item_no      text;     -- "No." (артикул)
alter table public.refuels add column if not exists line_no      int;      -- пореден ред във фактурата (от 1)
alter table public.refuels add column if not exists unit_cost    numeric;  -- "Пряка ед. себест. Без ДДС"
alter table public.refuels add column if not exists discount_pct numeric;  -- "Отст. за ред %"
alter table public.refuels add column if not exists review_note  text;     -- за проверка от човек; не влияе на сметката

create unique index if not exists refuels_navision_line
  on public.refuels (invoice_no, line_no)
  where source = 'navision';

-- ---------- Артикул → кола ----------
create table if not exists public.navision_items (
  item_no     text primary key,
  plate       text not null references public.vehicles(plate) on update cascade,
  note        text,
  created_at  timestamptz not null default now()
);

alter table public.navision_items enable row level security;
drop policy if exists "auth_all" on public.navision_items;
create policy "auth_all" on public.navision_items for all to authenticated using (true) with check (true);
grant select, insert, update, delete on public.navision_items to authenticated;
grant all on public.navision_items to service_role;

-- Известните от октомври (само ако колата я има в Машини)
insert into public.navision_items (item_no, plate, note)
select x.item_no, x.plate, 'от фактурите за 10.2026'
  from (values ('302200259', 'B4913HT'), ('302200330', 'B9012TT'), ('302200196', 'CB1564HB')) x(item_no, plate)
 where exists (select 1 from public.vehicles v where v.plate = x.plate)
on conflict (item_no) do nothing;

-- ---------- Помощни ----------
-- Име на фирма за сравнение: без кавички, правна форма и интервали. 'КРИСТЕРА АГРО ЕООД' -> 'КРИСТЕРААГРО'
create or replace function public.norm_company(p text)
returns text language sql immutable as $$
  select nullif(regexp_replace(
           regexp_replace(upper(coalesce(p, '')), '(^|[^А-ЯA-Z])(ЕООД|ООД|ЕАД|АД|ЕТ|ДЗЗД)([^А-ЯA-Z]|$)', '\1\3', 'g'),
           '[^А-ЯA-Z0-9]', '', 'g'), '')
$$;

-- Доставчик от групата: неговата фактура е префактура на гориво, заредено с карта в Лукойл
create or replace function public.is_group_supplier(p text)
returns boolean language sql immutable as $$
  select coalesce(public.norm_company(p) in ('КРИСТЕРААГРО', 'БДАГРИ', 'АГРООЙЛКОНСУЛТ'), false)
$$;

-- ---------- Префактури срещу Лукойл ----------
-- За всяка кола с префактура в месеца:
--  1. всяка префактура поотделно срещу сбора на всяка карта на колата в Лукойл (±0,01 л);
--     една карта покрива най-много една префактура;
--  2. ако нищо не съвпадне и префактурите са няколко: общият им сбор срещу всяка карта;
--  3. съвпадение → excluded_reason; с карта, която не се брои → и review_note;
--     няма съвпадение, но има карта, непокрита от префактура → брои се, review_note "провери";
--     иначе → брои се (собствен склад).
-- Пипа само редове без excluded_reason или с поставена от нея причина: ръчно изключените остават.
create or replace function public.reconcile_reinvoices(p_months date[])
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  k record; c record; r record;
  v_used text[]; v_hit boolean; v_any boolean;
  v_excluded int := 0; v_review int := 0;
  c_prefix constant text := 'вътрешногрупова префактура';
begin
  -- Нулиране на поставеното от предишна проверка
  update public.refuels
     set excluded_reason = case when excluded_reason like c_prefix || '%' then null else excluded_reason end,
         review_note = null
   where source = 'navision' and public.is_group_supplier(supplier)
     and date_trunc('month', ts)::date = any(p_months)
     and (excluded_reason is null or excluded_reason like c_prefix || '%');

  for k in
    select plate, date_trunc('month', ts)::date as m
      from public.refuels
     where source = 'navision' and public.is_group_supplier(supplier) and plate is not null
       and excluded_reason is null
       and date_trunc('month', ts)::date = any(p_months)
     group by 1, 2
  loop
    -- Лукойл по карти за колата и месеца (и картите, които не се броят)
    create temp table if not exists _cards (card text, liters numeric, n int, counts boolean) on commit drop;
    truncate _cards;
    insert into _cards
    select coalesce(card, '—'), sum(liters), count(*),
           bool_and(excluded_reason is null)
      from public.refuels
     where source = 'lukoil' and plate = k.plate and date_trunc('month', ts)::date = k.m
       and coalesce(fuel_category, 'Дизел') in ('Дизел', 'Бензин')
     group by 1;

    v_used := '{}';
    v_any := false;

    -- 1. поотделно
    for r in
      select id, liters from public.refuels
       where source = 'navision' and public.is_group_supplier(supplier) and plate = k.plate
         and date_trunc('month', ts)::date = k.m and excluded_reason is null
       order by ts, invoice_no, line_no
    loop
      select * into c from _cards
       where abs(liters - r.liters) <= 0.01 and not (card = any(v_used))
       order by card limit 1;
      v_hit := found;
      if v_hit then
        v_used := v_used || c.card;
        v_any := true;
        update public.refuels
           set excluded_reason = format('%s: дублира Лукойл, карта %s: %s л (%s зареждания)', c_prefix, c.card, c.liters, c.n),
               review_note = case when c.counts then null
                                  else 'префактура по карта, която не се брои в разпределението — провери' end
         where id = r.id;
        v_excluded := v_excluded + 1;
        if not c.counts then v_review := v_review + 1; end if;
      end if;
    end loop;

    -- 2. общият сбор, ако нищо не е съвпаднало поотделно
    if not v_any then
      select * into c from _cards
       where abs(liters - (select sum(liters) from public.refuels
                            where source = 'navision' and public.is_group_supplier(supplier) and plate = k.plate
                              and date_trunc('month', ts)::date = k.m and excluded_reason is null)) <= 0.01
         and (select count(*) from public.refuels
               where source = 'navision' and public.is_group_supplier(supplier) and plate = k.plate
                 and date_trunc('month', ts)::date = k.m and excluded_reason is null) > 1
       order by card limit 1;
      if found then
        with u as (
          update public.refuels
             set excluded_reason = format('%s (общо с другите за месеца): дублира Лукойл, карта %s: %s л (%s зареждания)',
                                          c_prefix, c.card, c.liters, c.n),
                 review_note = case when c.counts then null
                                    else 'префактура по карта, която не се брои в разпределението — провери' end
           where source = 'navision' and public.is_group_supplier(supplier) and plate = k.plate
             and date_trunc('month', ts)::date = k.m and excluded_reason is null
          returning 1)
        select count(*) + v_excluded into v_excluded from u;
        v_any := true;
      end if;
    end if;

    -- 3. останалите: брои се; ако е останала карта, непокрита от префактура — за проверка
    if exists (select 1 from _cards where not (card = any(v_used))) then
      with u as (
        update public.refuels
           set review_note = format('префактура — провери: Лукойл без съответна префактура %s л (%s)',
                                    (select sum(liters) from _cards where not (card = any(v_used))),
                                    (select string_agg(card || ': ' || liters, ', ' order by card)
                                       from _cards where not (card = any(v_used))))
         where source = 'navision' and public.is_group_supplier(supplier) and plate = k.plate
           and date_trunc('month', ts)::date = k.m and excluded_reason is null
        returning 1)
      select count(*) + v_review into v_review from u;
    end if;
  end loop;

  return jsonb_build_object('reinvoice_excluded', v_excluded, 'reinvoice_review', v_review);
end $$;

-- ---------- Импорт от Navision ----------
-- p_rows: редовете с мярка Л от файла (парсерът на екрана). Колата: от описанието, иначе по артикула.
-- Видът гориво: от описанието (БЕНЗИН/ДИЗЕЛ), иначе от колата.
-- p_replace_ids: ръчни редове, които съвпадат 1:1 с ред от файла (показани в прегледа) — изтриват се.
create or replace function public.import_navision(p_rows jsonb, p_file text, p_company text, p_replace_ids bigint[] default '{}')
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_total int; v_inserted int := 0; v_updated int := 0; v_replaced int := 0; v_matched int;
  v_learned int := 0; v_months date[]; v_rec jsonb;
begin
  if coalesce(trim(p_company), '') = '' then
    raise exception 'Не е избрана фирма-купувач';
  end if;

  create temp table _nv on commit drop as
  select r->>'invoice_no'                                   as invoice_no,
         (r->>'line_no')::int                               as line_no,
         r->>'supplier'                                     as supplier,
         r->>'item_no'                                      as item_no,
         r->>'description'                                  as description,
         nullif(r->>'plate', '')                            as plate_desc,
         (r->>'ts')::timestamp                              as ts,
         (r->>'liters')::numeric                            as liters,
         (r->>'amount')::numeric                            as amount,
         (r->>'unit_cost')::numeric                         as unit_cost,
         (r->>'discount_pct')::numeric                      as discount_pct,
         nullif(r->>'fuel_hint', '')                        as fuel_hint
  from jsonb_array_elements(p_rows) r;

  get diagnostics v_total = row_count;

  if exists (select 1 from _nv where invoice_no is null or line_no is null) then
    raise exception 'Има ред без номер на фактура или пореден номер';
  end if;

  create temp table _in on commit drop as
  select n.*,
         coalesce(n.plate_desc, ni.plate) as plate,
         coalesce(n.fuel_hint, v.fuel_type) as fuel_category,
         case when n.liters <> 0 then round(n.amount / n.liters, 5) end as unit_price
    from _nv n
    left join public.navision_items ni on ni.item_no = n.item_no
    left join public.vehicles v on v.plate = coalesce(n.plate_desc, ni.plate);

  -- Ръчни редове, заменени от файла (само ръчни: друг източник не се пипа)
  delete from public.refuels where id = any(p_replace_ids) and source = 'manual';
  get diagnostics v_replaced = row_count;

  with up as (
    insert into public.refuels (ts, plate, plate_raw, fuel_type, fuel_category, product, liters, unit_price, amount,
                                station, company, invoice_no, invoice_date, supplier, description, item_no, line_no,
                                unit_cost, discount_pct, source, source_file, row_hash)
    select ts, plate, description, fuel_category, fuel_category, description, liters, unit_price, amount,
           supplier, p_company, invoice_no, ts::date, supplier, description, item_no, line_no,
           unit_cost, discount_pct, 'navision', p_file,
           md5(concat_ws('|', 'navision', invoice_no, line_no::text))
    from _in
    on conflict (invoice_no, line_no) where source = 'navision'
    do update set
      ts = excluded.ts, plate = excluded.plate, plate_raw = excluded.plate_raw,
      fuel_type = excluded.fuel_type, fuel_category = excluded.fuel_category, product = excluded.product,
      liters = excluded.liters, unit_price = excluded.unit_price, amount = excluded.amount,
      station = excluded.station, company = excluded.company, invoice_date = excluded.invoice_date,
      supplier = excluded.supplier, description = excluded.description, item_no = excluded.item_no,
      unit_cost = excluded.unit_cost, discount_pct = excluded.discount_pct, source_file = excluded.source_file
    returning (xmax = 0) as is_new
  )
  select count(*) filter (where is_new), count(*) filter (where not is_new)
    into v_inserted, v_updated from up;

  -- Нов артикул, който във файла е само за една наша кола (по описанието): записва се в navision_items
  with x as (
    select item_no, min(plate_desc) as plate
      from _in
     where item_no is not null and plate_desc is not null
     group by item_no
    having count(distinct plate_desc) = 1
  ), ins as (
    insert into public.navision_items (item_no, plate, note)
    select x.item_no, x.plate, 'от импорт ' || coalesce(p_file, '')
      from x
     where exists (select 1 from public.vehicles v where v.plate = x.plate)
    on conflict (item_no) do nothing
    returning 1)
  select count(*) into v_learned from ins;

  select array_agg(distinct date_trunc('month', ts)::date) into v_months from _in;
  v_rec := public.reconcile_reinvoices(coalesce(v_months, '{}'));

  select count(*) into v_matched from _in i where exists (select 1 from public.vehicles v where v.plate = i.plate);

  return jsonb_build_object('total', v_total, 'inserted', v_inserted, 'updated', v_updated,
                            'replaced_manual', v_replaced, 'learned_items', v_learned,
                            'matched_rows', v_matched, 'unmatched_rows', v_total - v_matched,
                            'no_plate_rows', (select count(*) from _in where plate is null)) || v_rec;
end $$;

grant execute on function public.import_navision(jsonb, text, text, bigint[]) to authenticated;
grant execute on function public.reconcile_reinvoices(date[]) to authenticated;
grant execute on function public.norm_company(text), public.is_group_supplier(text) to authenticated;

-- ---------- Лукойл: и обратната проверка ----------
-- Импорт на Лукойл след Navision: префактурите за същите месеци се проверяват отново.
create or replace function public.import_lukoil(p_rows jsonb, p_file text default null)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare v_res jsonb; v_months date[];
begin
  v_res := public.import_refuels(p_rows, p_file, 'lukoil');
  select array_agg(distinct date_trunc('month', (r->>'ts')::timestamp)::date)
    into v_months from jsonb_array_elements(p_rows) r;
  return v_res || public.reconcile_reinvoices(coalesce(v_months, '{}'));
end $$;

grant execute on function public.import_lukoil(jsonb, text) to authenticated;

-- ---------- Неразпознати: и редовете без номер ----------
-- Редовете без рег. номер се групират по описание, за да се вижда какво са.
create or replace view public.v_unmatched_refuels
with (security_invoker = true) as
select r.plate, max(r.plate_raw) as plate_raw, max(r.company) as company,
       to_char(r.ts, 'YYYY-MM') as month, count(*) as rows, sum(r.liters) as liters, sum(r.amount) as amount,
       case when r.plate is null then coalesce(r.description, r.plate_raw) end as description,
       string_agg(distinct r.supplier, ', ') as supplier
from public.refuels r
where r.plate is null or not exists (select 1 from public.vehicles v where v.plate = r.plate)
group by r.plate, to_char(r.ts, 'YYYY-MM'), case when r.plate is null then coalesce(r.description, r.plate_raw) end;

grant select on public.v_unmatched_refuels to authenticated;

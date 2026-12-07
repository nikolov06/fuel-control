-- =====================================================================
-- Модул „Застраховки“: активи, полици, обекти по полица, вноски
-- Пусни в SQL Editor след 20261207000011_vehicle_fuel_from_lukoil.sql (може и повторно)
--
-- Горивният модул не се променя: vehicles остава както е, само получава категория
-- (Автомобили / Камиони). Всяка кола от vehicles автоматично има и запис в assets.
-- =====================================================================

-- ---------- Категории ----------
create table if not exists public.asset_categories (
  code   text primary key,
  label  text not null,
  sort   int  not null
);
insert into public.asset_categories (code, label, sort) values
  ('car',       'Автомобили',          1),
  ('truck',     'Камиони',             2),
  ('machinery', 'Земеделска техника',  3),
  ('building',  'Сгради и съоръжения', 4),
  ('crop',      'Земеделски култури',  5),
  ('other',     'Други',               6)
on conflict (code) do update set label = excluded.label, sort = excluded.sort;

-- ---------- vehicles: Автомобили / Камиони ----------
alter table public.vehicles add column if not exists category text not null default 'car';
do $$ begin
  alter table public.vehicles add constraint vehicles_category_chk check (category in ('car', 'truck'));
exception when duplicate_object then null; end $$;

-- Известните камиони (от Нетера). Останалите се донастройват от екрана или при импорта на застраховките.
update public.vehicles set category = 'truck'
 where plate in ('B4493HH', 'B4495HH', 'B5569BP', 'B5571BP', 'B5572BP', 'B6684HK', 'B9270PB', 'T4291TH', 'T4625MT');

-- ---------- Активи (всичко, което се застрахова) ----------
create table if not exists public.assets (
  id           bigint generated always as identity primary key,
  category     text not null references public.asset_categories(code),
  reg_no       text,      -- нормализиран рег. № (CB1518KE, B08388) или сериен/инв. №; null за сгради и култури
  name         text not null,   -- марка/модел или описание на обекта
  asset_type   text,      -- вид: Колесен трактор, Зърнокомбайн, Склад, Слънчоглед…
  company      text,      -- фирма-собственик
  location     text,      -- за сгради и съоръжения: база / село
  crop         text,      -- за култури
  season       text,      -- за култури: стопанска година, напр. '2025/2026'
  status       text not null default 'active',
  status_date  date,
  note         text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint assets_status_chk check (status in ('active', 'for_sale', 'sold', 'scrapped'))
);
create unique index if not exists assets_reg_no_uq on public.assets (reg_no) where reg_no is not null;
create unique index if not exists assets_crop_uq   on public.assets (company, crop, season) where category = 'crop';
create index if not exists assets_category on public.assets (category);

drop trigger if exists assets_touch on public.assets;
create trigger assets_touch before update on public.assets
  for each row execute function public.touch_updated_at();

-- Колите от vehicles -> assets (при добавяне или промяна в горивния модул)
create or replace function public.sync_vehicle_asset() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.plate is distinct from new.plate then
    update public.assets set reg_no = new.plate where reg_no = old.plate;
  end if;
  insert into public.assets (category, reg_no, name, company, status)
  values (new.category, new.plate,
          coalesce(nullif(trim(concat_ws(' ', new.brand, new.model_name)), ''), new.model, new.name, new.plate),
          new.company,
          case new.status when 'sold' then 'sold' when 'for_sale' then 'for_sale' else 'active' end)
  on conflict (reg_no) where reg_no is not null do update set
    category = excluded.category,
    name     = excluded.name,
    company  = coalesce(excluded.company, public.assets.company),
    status   = excluded.status;
  return new;
end $$;

drop trigger if exists vehicles_sync_asset on public.vehicles;
create trigger vehicles_sync_asset after insert or update of plate, category, brand, model_name, model, name, company, status
  on public.vehicles for each row execute function public.sync_vehicle_asset();

-- Еднократно: съществуващите коли
insert into public.assets (category, reg_no, name, company, status)
select v.category, v.plate,
       coalesce(nullif(trim(concat_ws(' ', v.brand, v.model_name)), ''), v.model, v.name, v.plate),
       v.company,
       case v.status when 'sold' then 'sold' when 'for_sale' then 'for_sale' else 'active' end
  from public.vehicles v
on conflict (reg_no) where reg_no is not null do nothing;

-- ---------- Застрахователи, посредници, ползващи лица ----------
create table if not exists public.ins_parties (
  id       bigint generated always as identity primary key,
  kind     text not null check (kind in ('insurer', 'broker', 'beneficiary')),
  name     text not null,
  aliases  text[] not null default '{}',   -- други изписвания от Excel файла
  unique (kind, name)
);

-- ---------- Полици ----------
create table if not exists public.ins_policies (
  id                  bigint generated always as identity primary key,
  policy_no           text not null,
  company             text not null,          -- застраховащ (фирмата от групата)
  policy_type         text not null,
  type_raw            text,                   -- видът, както е във файла (ИНДУСТРИАЛЕН ПОЖАР И КРАЖБА…)
  insurer_id          bigint references public.ins_parties(id),
  broker_id           bigint references public.ins_parties(id),
  beneficiary_id      bigint references public.ins_parties(id),   -- в полза на: банка / лизинг / ДФЗ
  loan_ref            text,                   -- кредитно дружество / вид кредит / №
  pledge_until        date,                   -- изтича лизинг / залог
  valid_from          date not null,
  valid_to            date not null,
  premium             numeric(14, 2),         -- обща премия по полицата
  currency            text not null default 'EUR',
  installments_count  int not null default 1 check (installments_count between 1 and 12),
  status              text not null default 'active',
  renewal_of          bigint references public.ins_policies(id) on delete set null,
  note                text,
  source              text not null default 'manual',   -- manual / excel
  source_rows         int[],                  -- редове в Excel файла (за проверка след импорта)
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint ins_policies_type_chk   check (policy_type in ('casco', 'mtpl', 'property', 'crop', 'accident', 'other')),
  constraint ins_policies_status_chk check (status in ('active', 'terminated', 'not_renewed')),
  constraint ins_policies_dates_chk  check (valid_to >= valid_from)
);
create index if not exists ins_policies_valid_to on public.ins_policies (valid_to);
create index if not exists ins_policies_no       on public.ins_policies (policy_no);

drop trigger if exists ins_policies_touch on public.ins_policies;
create trigger ins_policies_touch before update on public.ins_policies
  for each row execute function public.touch_updated_at();

-- ---------- Обекти по полица (една полица -> много активи) ----------
create table if not exists public.ins_policy_items (
  id           bigint generated always as identity primary key,
  policy_id    bigint not null references public.ins_policies(id) on delete cascade,
  asset_id     bigint not null references public.assets(id),
  sum_insured  numeric(14, 2),
  premium      numeric(14, 2),   -- по желание, ако полицата разбива премията по обекти
  note         text,
  unique (policy_id, asset_id)
);
create index if not exists ins_policy_items_asset on public.ins_policy_items (asset_id);

-- ---------- Вноски ----------
create table if not exists public.ins_installments (
  id           bigint generated always as identity primary key,
  policy_id    bigint not null references public.ins_policies(id) on delete cascade,
  seq          int not null,               -- 1, 2, 3, 4
  due_date     date not null,
  amount       numeric(14, 2) not null,    -- може да се коригира (добавък, надплатено)
  paid_amount  numeric(14, 2),
  paid_date    date,
  debit_note   text,
  cancelled    boolean not null default false,   -- напр. „4-та вноска няма да се плаща“
  note         text,
  unique (policy_id, seq)
);
create index if not exists ins_installments_due on public.ins_installments (due_date);

-- Равни вноски по броя от полицата; разликата от закръглянето отива в последната.
-- Не пипа полица, която вече има вноски (освен с p_replace = true и без нито едно плащане).
create or replace function public.ins_generate_installments(p_policy_id bigint, p_replace boolean default false)
returns int language plpgsql as $$
declare
  p  public.ins_policies;
  n  int;
  step int;
  base numeric;
begin
  select * into p from public.ins_policies where id = p_policy_id;
  if not found or p.premium is null then return 0; end if;
  if exists (select 1 from public.ins_installments where policy_id = p_policy_id) then
    if not p_replace or exists (select 1 from public.ins_installments
                                 where policy_id = p_policy_id and (paid_amount is not null or paid_date is not null)) then
      return 0;
    end if;
    delete from public.ins_installments where policy_id = p_policy_id;
  end if;
  n    := p.installments_count;
  step := 12 / n;
  base := round(p.premium / n, 2);
  insert into public.ins_installments (policy_id, seq, due_date, amount)
  select p_policy_id, k,
         (p.valid_from + make_interval(months => (k - 1) * step))::date,
         case when k = n then p.premium - base * (n - 1) else base end
    from generate_series(1, n) k;
  return n;
end $$;

-- ---------- Изгледи за интерфейса и Power BI ----------
-- Основна категория на полицата = най-честата категория сред обектите ѝ
create or replace view public.v_ins_policies
with (security_invoker = true) as
select p.*,
       ins.name as insurer, br.name as broker, ben.name as beneficiary,
       (select a.category from public.ins_policy_items i join public.assets a on a.id = i.asset_id
         where i.policy_id = p.id group by a.category order by count(*) desc, a.category limit 1) as category,
       (select count(*) from public.ins_policy_items i where i.policy_id = p.id) as items_count,
       (select sum(i.sum_insured) from public.ins_policy_items i where i.policy_id = p.id) as sum_insured,
       exists (select 1 from public.ins_policies r where r.renewal_of = p.id) as renewed
  from public.ins_policies p
  left join public.ins_parties ins on ins.id = p.insurer_id
  left join public.ins_parties br  on br.id  = p.broker_id
  left join public.ins_parties ben on ben.id = p.beneficiary_id;

create or replace view public.v_ins_installments
with (security_invoker = true) as
select i.id, i.policy_id, i.seq, i.due_date, to_char(i.due_date, 'YYYY-MM') as ym,
       i.amount, i.paid_amount, i.paid_date, i.debit_note, i.cancelled, i.note,
       coalesce(i.amount, 0) - coalesce(i.paid_amount, 0) as remaining,
       case
         when i.cancelled                                     then 'cancelled'
         when coalesce(i.paid_amount, 0) >= i.amount          then 'paid'
         when coalesce(i.paid_amount, 0) > 0                  then 'partial'
         when i.due_date < current_date                       then 'overdue'
         when i.due_date <= current_date + 30                 then 'due_soon'
         else 'planned'
       end as pay_status,
       p.policy_no, p.company, p.policy_type, p.status as policy_status,
       p.insurer, p.broker, p.category, p.valid_from, p.valid_to, p.installments_count
  from public.ins_installments i
  join public.v_ins_policies p on p.id = i.policy_id;

-- Падежи по месеци (основата на справката)
create or replace view public.v_ins_monthly
with (security_invoker = true) as
select ym, company, policy_type, category, insurer,
       count(*)                                              as installments,
       sum(amount)       filter (where not cancelled)        as due_total,
       sum(paid_amount)                                      as paid_total,
       sum(remaining)    filter (where not cancelled)        as remaining_total
  from public.v_ins_installments
 group by ym, company, policy_type, category, insurer;

-- Полици, които изтичат до 60 дни и още нямат подновяване
create or replace view public.v_ins_expiring
with (security_invoker = true) as
select p.*, p.valid_to - current_date as days_left
  from public.v_ins_policies p
 where p.status = 'active'
   and not p.renewed
   and p.valid_to between current_date - 30 and current_date + 60;

-- Контроли
create or replace view public.v_ins_checks
with (security_invoker = true) as
-- активна кола/камион/техника с рег. № без валидна ГО днес
select 'Няма валидна ГО' as problem, a.id as asset_id, a.category, a.reg_no, a.name, a.company,
       null::bigint as policy_id, null::text as policy_no
  from public.assets a
 where a.status = 'active' and a.reg_no is not null
   and a.category in ('car', 'truck', 'machinery')
   and not exists (select 1 from public.ins_policy_items i join public.ins_policies p on p.id = i.policy_id
                    where i.asset_id = a.id and p.policy_type = 'mtpl' and p.status = 'active'
                      and current_date between p.valid_from and p.valid_to)
union all
-- продаден / бракуван актив във валидна полица
select 'Полица за продаден/бракуван актив', a.id, a.category, a.reg_no, a.name, a.company, p.id, p.policy_no
  from public.assets a
  join public.ins_policy_items i on i.asset_id = a.id
  join public.ins_policies p on p.id = i.policy_id
 where a.status in ('sold', 'scrapped') and p.status = 'active'
   and p.valid_to >= current_date
union all
-- полица в полза на банка/лизинг, чийто залог е изтекъл (ползващото лице може да се махне)
select 'Изтекъл залог/лизинг', null, null, null, null, p.company, p.id, p.policy_no
  from public.ins_policies p
 where p.status = 'active' and p.pledge_until is not null and p.pledge_until < current_date
   and p.valid_to >= current_date;

-- ---------- Достъп (RLS), както в останалите таблици ----------
do $$
declare t text;
begin
  foreach t in array array['asset_categories', 'assets', 'ins_parties', 'ins_policies', 'ins_policy_items', 'ins_installments'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists "auth_all" on public.%I', t);
    execute format('create policy "auth_all" on public.%I for all to authenticated using (true) with check (true)', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
    execute format('grant all on public.%I to service_role', t);
  end loop;
end $$;

grant select on public.v_ins_policies, public.v_ins_installments, public.v_ins_monthly,
                public.v_ins_expiring, public.v_ins_checks to authenticated;
grant execute on function public.ins_generate_installments(bigint, boolean) to authenticated;

-- Проверка: колко коли са минали в assets
select category, count(*) from public.assets group by category order by category;

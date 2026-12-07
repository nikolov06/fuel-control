-- =====================================================================
-- Застраховки: импорт на Excel файла
-- Пусни в SQL Editor след 20261207000012_insurance.sql (може и повторно)
--
-- Парсерът в приложението (insuranceParser.ts) подготвя активите и полиците;
-- тази функция ги записва. Повторен импорт заменя всичко, внесено от Excel,
-- освен ако вече има ръчно отбелязани плащания по тези полици.
-- =====================================================================

alter table public.assets           add column if not exists source      text not null default 'manual';  -- manual / excel / vehicles
alter table public.ins_installments add column if not exists paid_source text;  -- manual / import (прието за платено при импорта)

create or replace function public.import_insurance(
  p_assets       jsonb,
  p_policies     jsonb,
  p_file         text default null,
  p_paid_before  date default null     -- вноските с падеж преди тази дата се смятат за платени
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_manual_paid  int;
  v_deleted      int := 0;
  v_assets_new   int := 0;
  v_assets_upd   int := 0;
  v_policies     int := 0;
  v_items        int := 0;
  v_inst         int := 0;
  v_paid         int := 0;
  v_renewals     int := 0;
  a              jsonb;
  p              jsonb;
  v_id           bigint;
  v_pid          bigint;
begin
  -- 1. Защита: ръчно отбелязаните плащания по внесените от Excel полици не се губят
  select count(*) into v_manual_paid
    from public.ins_installments i join public.ins_policies x on x.id = i.policy_id
   where x.source = 'excel' and coalesce(i.paid_source, 'manual') = 'manual'
     and (i.paid_amount is not null or i.paid_date is not null);
  if v_manual_paid > 0 then
    raise exception 'Има % ръчно отбелязани плащания по полици от предишен импорт. Повторният импорт би ги изтрил.', v_manual_paid;
  end if;

  -- 2. Изтриване на предишния импорт (обектите и вноските се трият каскадно)
  delete from public.ins_policies where source = 'excel';
  get diagnostics v_deleted = row_count;
  delete from public.assets s
   where s.source = 'excel'
     and not exists (select 1 from public.ins_policy_items i where i.asset_id = s.id);

  -- 3. Застрахователи, посредници, ползващи лица (+ всички изписвания от файла като псевдоними)
  insert into public.ins_parties (kind, name, aliases)
  select kind, name, coalesce(array_agg(distinct raw) filter (where raw is not null and raw <> name), '{}')
    from (
      select 'insurer' as kind, x->>'insurer' as name, x->>'insurer_raw' as raw from jsonb_array_elements(p_policies) x
      union all
      select 'broker', x->>'broker', x->>'broker_raw' from jsonb_array_elements(p_policies) x
      union all
      select 'beneficiary', x->>'beneficiary', x->>'beneficiary_raw' from jsonb_array_elements(p_policies) x
    ) t
   where name is not null
   group by kind, name
  on conflict (kind, name) do update
    set aliases = (select coalesce(array_agg(distinct e), '{}') from unnest(public.ins_parties.aliases || excluded.aliases) e);

  -- 4. Активи: ключ от парсера -> id
  create temp table _akey (key text primary key, id bigint not null) on commit drop;

  for a in select * from jsonb_array_elements(p_assets) loop
    v_id := null;
    if a->>'reg_no' is not null then
      -- съществуващ актив (вкл. колите от модула за гориво): не се сменят категорията и името;
      -- попълва се само липсващото
      select id into v_id from public.assets where reg_no = a->>'reg_no';
      if v_id is not null then
        update public.assets s set
          asset_type = coalesce(s.asset_type, a->>'asset_type'),
          company    = coalesce(s.company, a->>'company'),
          status     = case when s.category not in ('car', 'truck') and s.status = 'active' and a->>'status' is not null
                            then a->>'status' else s.status end,
          status_date = case when s.category not in ('car', 'truck') and s.status = 'active' and a->>'status' is not null
                            then (a->>'status_date')::date else s.status_date end
         where s.id = v_id;
        v_assets_upd := v_assets_upd + 1;
      end if;
    elsif a->>'category' = 'crop' then
      select id into v_id from public.assets
       where category = 'crop' and company = a->>'company' and crop = a->>'crop' and season = a->>'season';
    else
      select id into v_id from public.assets
       where reg_no is null and category = a->>'category'
         and coalesce(company, '') = coalesce(a->>'company', '') and upper(name) = upper(a->>'name')
       limit 1;
    end if;

    if v_id is null then
      insert into public.assets (category, reg_no, name, asset_type, company, crop, season, status, status_date, source)
      values (a->>'category', a->>'reg_no', a->>'name', a->>'asset_type', a->>'company', a->>'crop', a->>'season',
              coalesce(a->>'status', 'active'), (a->>'status_date')::date, 'excel')
      returning id into v_id;
      v_assets_new := v_assets_new + 1;
    end if;
    insert into _akey values (a->>'key', v_id);
  end loop;

  -- 5. Полици, обекти, вноски
  for p in select * from jsonb_array_elements(p_policies) loop
    insert into public.ins_policies (
      policy_no, company, policy_type, type_raw, insurer_id, broker_id, beneficiary_id,
      loan_ref, pledge_until, valid_from, valid_to, premium, currency, installments_count,
      status, note, source, source_rows)
    values (
      p->>'policy_no', p->>'company', p->>'policy_type', p->>'type_raw',
      (select id from public.ins_parties where kind = 'insurer'     and name = p->>'insurer'),
      (select id from public.ins_parties where kind = 'broker'      and name = p->>'broker'),
      (select id from public.ins_parties where kind = 'beneficiary' and name = p->>'beneficiary'),
      p->>'loan_ref', (p->>'pledge_until')::date, (p->>'valid_from')::date, (p->>'valid_to')::date,
      (p->>'premium')::numeric, coalesce(p->>'currency', 'EUR'), coalesce((p->>'installments_count')::int, 1),
      coalesce(p->>'status', 'active'), p->>'note', 'excel',
      (select array_agg(x::int) from jsonb_array_elements_text(p->'source_rows') x))
    returning id into v_pid;
    v_policies := v_policies + 1;

    insert into public.ins_policy_items (policy_id, asset_id, sum_insured)
    select v_pid, k.id, sum((i->>'sum_insured')::numeric)
      from jsonb_array_elements(p->'items') i
      join _akey k on k.key = i->>'asset_key'
     group by k.id
    on conflict (policy_id, asset_id) do nothing;
    v_items := v_items + (select count(distinct k.id) from jsonb_array_elements(p->'items') i join _akey k on k.key = i->>'asset_key');

    insert into public.ins_installments (policy_id, seq, due_date, amount, cancelled, paid_amount, paid_source, note)
    select v_pid, (i->>'seq')::int, (i->>'due_date')::date, (i->>'amount')::numeric, coalesce((i->>'cancelled')::boolean, false),
           case when p_paid_before is not null and (i->>'due_date')::date < p_paid_before
                     and not coalesce((i->>'cancelled')::boolean, false) then (i->>'amount')::numeric end,
           case when p_paid_before is not null and (i->>'due_date')::date < p_paid_before
                     and not coalesce((i->>'cancelled')::boolean, false) then 'import' end,
           case when p_paid_before is not null and (i->>'due_date')::date < p_paid_before
                     and not coalesce((i->>'cancelled')::boolean, false) then 'прието за платено при импорта' end
      from jsonb_array_elements(p->'installments') i;
  end loop;

  select count(*), count(*) filter (where paid_source = 'import') into v_inst, v_paid
    from public.ins_installments i join public.ins_policies x on x.id = i.policy_id where x.source = 'excel';

  -- 6. Подновявания: същият вид + общ обект + новата започва до 20 дни след края на старата
  with cand as (
    select distinct on (n.id) n.id as new_id, o.id as old_id
      from public.ins_policies n
      join public.ins_policy_items ni on ni.policy_id = n.id
      join public.ins_policy_items oi on oi.asset_id = ni.asset_id and oi.policy_id <> n.id
      join public.ins_policies o on o.id = oi.policy_id
     where n.renewal_of is null
       and o.policy_type = n.policy_type
       and n.valid_from between o.valid_to - 30 and o.valid_to + 20
       and o.valid_from < n.valid_from
     order by n.id, o.valid_to desc, o.id
  )
  update public.ins_policies x set renewal_of = c.old_id from cand c where x.id = c.new_id;
  get diagnostics v_renewals = row_count;

  return jsonb_build_object(
    'file', p_file,
    'replaced_policies', v_deleted,
    'assets_new', v_assets_new,
    'assets_existing', v_assets_upd,
    'policies', v_policies,
    'items', v_items,
    'installments', v_inst,
    'installments_paid_assumed', v_paid,
    'renewals_linked', v_renewals);
end $$;

grant execute on function public.import_insurance(jsonb, jsonb, text, date) to authenticated;

-- Колите, вкарани от тригера, да се различават от внесените от Excel
update public.assets set source = 'vehicles'
 where source = 'manual' and category in ('car', 'truck')
   and reg_no in (select plate from public.vehicles);

create or replace function public.sync_vehicle_asset() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.plate is distinct from new.plate then
    update public.assets set reg_no = new.plate where reg_no = old.plate;
  end if;
  insert into public.assets (category, reg_no, name, company, status, source)
  values (new.category, new.plate,
          coalesce(nullif(trim(concat_ws(' ', new.brand, new.model_name)), ''), new.model, new.name, new.plate),
          new.company,
          case new.status when 'sold' then 'sold' when 'for_sale' then 'for_sale' else 'active' end,
          'vehicles')
  on conflict (reg_no) where reg_no is not null do update set
    category = excluded.category,
    name     = excluded.name,
    company  = coalesce(excluded.company, public.assets.company),
    status   = excluded.status,
    source   = 'vehicles';
  return new;
end $$;

-- ---------- Контроли (по-точна проверка за ГО) ----------
-- „Изтекла ГО“: активът е имал ГО, но сега няма валидна. Прикаченият инвентар без ГО не се показва.
create or replace view public.v_ins_checks
with (security_invoker = true) as
select 'Изтекла ГО, няма нова' as problem, a.id as asset_id, a.category, a.reg_no, a.name, a.company,
       null::bigint as policy_id, null::text as policy_no
  from public.assets a
 where a.status = 'active'
   and exists (select 1 from public.ins_policy_items i join public.ins_policies p on p.id = i.policy_id
                where i.asset_id = a.id and p.policy_type = 'mtpl')
   and not exists (select 1 from public.ins_policy_items i join public.ins_policies p on p.id = i.policy_id
                    where i.asset_id = a.id and p.policy_type = 'mtpl' and p.status = 'active'
                      and current_date between p.valid_from and p.valid_to)
union all
select 'Валидна полица за продаден/бракуван актив', a.id, a.category, a.reg_no, a.name, a.company, p.id, p.policy_no
  from public.assets a
  join public.ins_policy_items i on i.asset_id = a.id
  join public.ins_policies p on p.id = i.policy_id
 where a.status in ('sold', 'scrapped') and p.status = 'active'
   and current_date between p.valid_from and p.valid_to
union all
select 'Изтекъл залог/лизинг, полицата още е в полза на банка', null, null, null, null, p.company, p.id, p.policy_no
  from public.ins_policies p
 where p.status = 'active' and p.beneficiary_id is not null
   and p.pledge_until is not null and p.pledge_until < current_date
   and current_date between p.valid_from and p.valid_to;

grant select on public.v_ins_checks to authenticated;

-- =====================================================================
-- Застраховки: данъкът в премията (09.12.2026)
-- premium     = обща дължима сума С данъка (това се плаща по вноските)
-- premium_tax = в т.ч. данък по ЗДЗП; премия без данък = premium - premium_tax
-- Пусни в SQL Editor (може и повторно)
-- =====================================================================

alter table public.ins_policies add column if not exists premium_tax numeric(12,2);
comment on column public.ins_policies.premium is 'Обща дължима сума с данъка (EUR)';
comment on column public.ins_policies.premium_tax is 'В т.ч. данък по ЗДЗП (EUR); без данък = premium - premium_tax';

create or replace function public.ins_save_policy(p jsonb, p_items jsonb, p_inst jsonb) returns bigint
language plpgsql set search_path = public as $$
declare v_id bigint := nullif(p->>'id', '')::bigint;
begin
  if coalesce(trim(p->>'policy_no'), '') = '' then raise exception 'Липсва номер на полицата'; end if;
  if coalesce(trim(p->>'company'), '') = '' then raise exception 'Липсва фирма'; end if;
  if (p->>'valid_from') is null or (p->>'valid_to') is null then raise exception 'Липсват датите на полицата'; end if;

  if v_id is null then
    insert into public.ins_policies (policy_no, company, policy_type, valid_from, valid_to, source)
    values (trim(p->>'policy_no'), trim(p->>'company'), p->>'policy_type', (p->>'valid_from')::date, (p->>'valid_to')::date, 'manual')
    returning id into v_id;
  end if;

  update public.ins_policies set
    policy_no          = trim(p->>'policy_no'),
    company            = trim(p->>'company'),
    policy_type        = p->>'policy_type',
    type_raw           = nullif(trim(p->>'type_raw'), ''),
    insurer_id         = public.ins_party_id('insurer', p->>'insurer'),
    broker_id          = public.ins_party_id('broker', p->>'broker'),
    beneficiary_id     = public.ins_party_id('beneficiary', p->>'beneficiary'),
    loan_ref           = nullif(trim(p->>'loan_ref'), ''),
    pledge_until       = nullif(p->>'pledge_until', '')::date,
    valid_from         = (p->>'valid_from')::date,
    valid_to           = (p->>'valid_to')::date,
    premium            = nullif(p->>'premium', '')::numeric,
    premium_tax        = nullif(p->>'premium_tax', '')::numeric,
    currency           = coalesce(nullif(p->>'currency', ''), 'EUR'),
    installments_count = greatest(1, jsonb_array_length(coalesce(p_inst, '[]'::jsonb))),
    status             = coalesce(nullif(p->>'status', ''), 'active'),
    renewal_of         = nullif(p->>'renewal_of', '')::bigint,
    note               = nullif(trim(p->>'note'), ''),
    edited_at          = case when source = 'excel' then now() else edited_at end
  where id = v_id;

  delete from public.ins_policy_items where policy_id = v_id;
  insert into public.ins_policy_items (policy_id, asset_id, sum_insured)
  select v_id, (i->>'asset_id')::bigint, max(nullif(i->>'sum_insured', '')::numeric)
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) i
   group by (i->>'asset_id')::bigint;

  delete from public.ins_installments where policy_id = v_id;
  insert into public.ins_installments (policy_id, seq, due_date, amount, paid_amount, paid_date, paid_source, debit_note, cancelled, note)
  select v_id, row_number() over (order by (i->>'due_date')::date, ord),
         (i->>'due_date')::date, (i->>'amount')::numeric,
         nullif(i->>'paid_amount', '')::numeric, nullif(i->>'paid_date', '')::date,
         case when nullif(i->>'paid_amount', '') is null and nullif(i->>'paid_date', '') is null then null
              else coalesce(nullif(i->>'paid_source', ''), 'manual') end,
         nullif(trim(i->>'debit_note'), ''), coalesce((i->>'cancelled')::boolean, false), nullif(trim(i->>'note'), '')
    from jsonb_array_elements(coalesce(p_inst, '[]'::jsonb)) with ordinality as t(i, ord)
   where nullif(i->>'due_date', '') is not null;

  return v_id;
end $$;

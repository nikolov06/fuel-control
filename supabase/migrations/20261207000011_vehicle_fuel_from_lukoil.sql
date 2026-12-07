-- =====================================================================
-- Вид гориво на машините от зарежданията в Лукойл
--  * fill_vehicle_fuel_types: попълва само празния vehicles.fuel_type, ако колата
--    в Лукойл е зареждала само един вид (Дизел или Бензин). С двата вида — не пипа, връща ги за преглед.
--  * после: редовете от Navision без вид гориво го вземат от колата
--  * import_lukoil вика попълването след всеки импорт
-- Пусни в SQL Editor след 20261207000010_navision_import.sql (може и повторно).
-- Последният SELECT показва какво е попълнено и кои коли са с двата вида.
-- =====================================================================

create or replace function public.fill_vehicle_fuel_types()
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare v_filled jsonb; v_mixed jsonb; v_refuels int;
begin
  drop table if exists _fuel;
  create temp table _fuel on commit drop as
  select r.plate,
         array_agg(distinct r.fuel_category order by r.fuel_category) as cats,
         jsonb_object_agg(r.fuel_category, r.liters) as liters_by_cat
    from (select plate, fuel_category, sum(liters) as liters
            from public.refuels
           where source = 'lukoil' and plate is not null and fuel_category in ('Дизел', 'Бензин')
           group by 1, 2) r
    join public.vehicles v on v.plate = r.plate and nullif(trim(v.fuel_type), '') is null
   group by r.plate;

  with u as (
    update public.vehicles v
       set fuel_type = f.cats[1], updated_at = now()
      from _fuel f
     where v.plate = f.plate and array_length(f.cats, 1) = 1
    returning v.plate, v.fuel_type)
  select coalesce(jsonb_agg(jsonb_build_object('plate', plate, 'fuel_type', fuel_type) order by plate), '[]'::jsonb)
    into v_filled from u;

  select coalesce(jsonb_agg(jsonb_build_object('plate', plate, 'liters', liters_by_cat) order by plate), '[]'::jsonb)
    into v_mixed from _fuel where array_length(cats, 1) > 1;

  -- Редовете от Navision без вид гориво: от колата
  update public.refuels r
     set fuel_category = v.fuel_type, fuel_type = v.fuel_type
    from public.vehicles v
   where r.source = 'navision' and v.plate = r.plate
     and nullif(trim(r.fuel_category), '') is null
     and nullif(trim(v.fuel_type), '') is not null;
  get diagnostics v_refuels = row_count;

  return jsonb_build_object('filled', v_filled, 'mixed', v_mixed, 'navision_rows_updated', v_refuels);
end $$;

grant execute on function public.fill_vehicle_fuel_types() to authenticated;

-- Импорт от Лукойл: и попълване на вида гориво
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
  return v_res || public.reconcile_reinvoices(coalesce(v_months, '{}'))
               || jsonb_build_object('fuel_types', public.fill_vehicle_fuel_types());
end $$;

grant execute on function public.import_lukoil(jsonb, text) to authenticated;

-- Еднократно сега: какво е попълнено и кои коли са с двата вида
with x as (select public.fill_vehicle_fuel_types() as j)
select 'попълнено' as какво, e->>'plate' as рег_номер, e->>'fuel_type' as гориво, null::text as литри_в_лукойл
  from x, jsonb_array_elements(j->'filled') e
union all
select 'и двата вида — попълни ръчно', e->>'plate', null, (e->'liters')::text
  from x, jsonb_array_elements(j->'mixed') e
union all
select 'редове от Navision с попълнен вид', null, (j->>'navision_rows_updated'), null
  from x
order by 1, 2;

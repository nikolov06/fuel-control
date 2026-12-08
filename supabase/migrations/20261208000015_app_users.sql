-- =====================================================================
-- Потребители и роли: admin / user
-- Пусни в SQL Editor след 20261208000014_insurance_edit.sql (може и повторно)
--
-- Новите потребители се канят от екрана „Номенклатури → Потребители“ (само за админ)
-- през Edge Function admin-users. Тук е само таблицата с ролите.
-- =====================================================================

create table if not exists public.app_users (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  email       text not null,
  full_name   text,
  role        text not null default 'user' check (role in ('admin', 'user')),
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

drop trigger if exists app_users_touch on public.app_users;
create trigger app_users_touch before update on public.app_users
  for each row execute function public.touch_updated_at();

-- Админ ли е текущият потребител (security definer, за да не зависи от RLS)
create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.app_users where user_id = auth.uid() and role = 'admin' and active);
$$;
grant execute on function public.is_admin() to authenticated;

-- Всеки нов потребител в Supabase Auth получава ред тук (роля user)
create or replace function public.on_auth_user_created() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.app_users (user_id, email, full_name)
  values (new.id, new.email, nullif(new.raw_user_meta_data->>'full_name', ''))
  on conflict (user_id) do nothing;
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.on_auth_user_created();

-- Съществуващите потребители
insert into public.app_users (user_id, email)
select id, email from auth.users
on conflict (user_id) do nothing;

-- Първият админ
update public.app_users set role = 'admin' where lower(email) = 'v.nikolov@agriabg.com';

-- RLS: всеки вижда себе си; админът вижда и променя всички
alter table public.app_users enable row level security;
drop policy if exists "self_or_admin_read" on public.app_users;
create policy "self_or_admin_read" on public.app_users for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
drop policy if exists "admin_write" on public.app_users;
create policy "admin_write" on public.app_users for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
grant select, update on public.app_users to authenticated;
grant all on public.app_users to service_role;

-- Списък за екрана (с последен вход и дали е приел поканата) — само за админ
create or replace function public.admin_list_users()
returns table (user_id uuid, email text, full_name text, role text, active boolean,
               created_at timestamptz, last_sign_in_at timestamptz, confirmed boolean)
language sql stable security definer set search_path = public as $$
  select a.user_id, a.email, a.full_name, a.role, a.active, a.created_at,
         u.last_sign_in_at, (u.email_confirmed_at is not null) as confirmed
    from public.app_users a
    join auth.users u on u.id = a.user_id
   where public.is_admin()
   order by a.active desc, a.role, a.email;
$$;
grant execute on function public.admin_list_users() to authenticated;

-- Проверка: кой е админ
select email, role from public.app_users order by role, email;

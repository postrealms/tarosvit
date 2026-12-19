-- Гостьові спроби: людина без акаунта отримує кілька безкоштовних спроб на день.
-- Зберігаються лише хеші ідентифікатора пристрою та мережевої адреси, без самих значень.
-- Запустити один раз: Supabase → SQL Editor → встав цей файл → Run.
-- Поки цей файл не запущено, сервер рахує гостьові спроби в пам'яті (слабше, але витрати теж обмежені).

create table if not exists public.guest_usage (
  key   text not null,          -- "d:" + хеш пристрою або "i:" + хеш мережевої адреси
  day   date not null,
  count int  not null default 0,
  primary key (key, day)
);
alter table public.guest_usage enable row level security;   -- політик немає: доступ лише через сервер
revoke all on public.guest_usage from anon, authenticated;

-- +1 спроба для пристрою й адреси, якщо обидва ліміти не вичерпано. Повертає лічильник пристрою або NULL.
create or replace function public.use_guest(p_device text, p_ip text, p_limit int, p_ip_limit int)
returns int language plpgsql security definer set search_path = public as $$
declare d date := (now() at time zone 'Europe/Kyiv')::date; dc int; ic int;
begin
  perform pg_advisory_xact_lock(hashtext(p_ip));
  select count into dc from public.guest_usage where key = p_device and day = d;
  select count into ic from public.guest_usage where key = p_ip and day = d;
  if coalesce(dc, 0) >= p_limit or coalesce(ic, 0) >= p_ip_limit then return null; end if;
  insert into public.guest_usage as g (key, day, count) values (p_device, d, 1)
    on conflict (key, day) do update set count = g.count + 1 returning g.count into dc;
  insert into public.guest_usage as g (key, day, count) values (p_ip, d, 1)
    on conflict (key, day) do update set count = g.count + 1;
  if random() < 0.05 then delete from public.guest_usage where day < d - 2; end if;
  return dc;
end $$;

-- Повертає спробу, якщо Claude не впорався або на фото не те.
create or replace function public.refund_guest(p_device text, p_ip text)
returns void language sql security definer set search_path = public as $$
  update public.guest_usage set count = greatest(count - 1, 0)
  where key in (p_device, p_ip) and day = (now() at time zone 'Europe/Kyiv')::date;
$$;

revoke all on function public.use_guest(text, text, int, int) from public, anon, authenticated;
revoke all on function public.refund_guest(text, text)        from public, anon, authenticated;
grant execute on function public.use_guest(text, text, int, int) to service_role;
grant execute on function public.refund_guest(text, text)        to service_role;

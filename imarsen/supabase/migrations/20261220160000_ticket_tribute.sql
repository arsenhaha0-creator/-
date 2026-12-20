-- «Рейт без очереди» за рубли: 80₽ через Tribute (второй цифровой товар).
--
-- Каждая оплата — строка здесь. Пока used_at пуст, талон по ней ещё не выдан:
-- человек заплатил раньше, чем прислал фото, или у него уже есть активный талон.
create table if not exists public.rate_ticket_payments (
  -- Ключ события Tribute: повтор того же вебхука не засчитает оплату дважды.
  payment_ref text        primary key,
  tg_user_id  bigint      not null,
  amount      integer     not null, -- в копейках
  currency    text        not null,
  ticket_id   bigint      references public.rate_tickets (id) on delete set null,
  created_at  timestamptz not null default now(),
  used_at     timestamptz
);

create index if not exists rate_ticket_payments_unused_idx
  on public.rate_ticket_payments (tg_user_id, created_at) where used_at is null;

-- RLS без политик: доступ только у функций под service-role.
alter table public.rate_ticket_payments enable row level security;
grant select, insert, update, delete on public.rate_ticket_payments to service_role;

-- Сколько заплачено рублями (в копейках). У талонов за звёзды — 0.
alter table public.rate_tickets add column if not exists amount_rub integer not null default 0;

-- Обменять неиспользованную оплату на талон из черновика. Одной транзакцией:
-- фото и вебхук могут прийти одновременно, а талон по оплате должен быть один.
-- Пусто — нет оплаты, нет фото или уже есть активный талон.
create or replace function public.redeem_ticket_payment(p_user_id bigint)
returns setof public.rate_tickets
language plpgsql
set search_path = ''
as $$
declare
  pay   public.rate_ticket_payments;
  draft public.rate_drafts;
  t     public.rate_tickets;
begin
  select * into pay from public.rate_ticket_payments
    where tg_user_id = p_user_id and used_at is null
    order by created_at limit 1 for update;
  if not found then return; end if;

  select * into draft from public.rate_drafts where tg_user_id = p_user_id;
  if not found then return; end if;

  -- Второй активный талон не даст создать индекс rate_tickets_one_active_per_user.
  insert into public.rate_tickets
    (tg_user_id, username, first_name, photo_file_id, comment, is_paid, amount_rub, payment_charge_id)
  values
    (p_user_id, draft.username, draft.first_name, draft.photo_file_id, draft.comment, true, pay.amount, pay.payment_ref)
  on conflict do nothing
  returning * into t;
  if not found then return; end if;

  update public.rate_ticket_payments set used_at = now(), ticket_id = t.id where payment_ref = pay.payment_ref;
  delete from public.rate_drafts where tg_user_id = p_user_id;
  return next t;
end;
$$;

revoke execute on function public.redeem_ticket_payment(bigint) from public, anon, authenticated;
grant execute on function public.redeem_ticket_payment(bigint) to service_role;

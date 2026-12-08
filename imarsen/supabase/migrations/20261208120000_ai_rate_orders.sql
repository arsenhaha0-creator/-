-- Платный ИИ-рейтинг по фото: 100⭐ (Stars) или 120₽ (Tribute).
--
-- Заказ живёт так:
--   new     — человек нажал «ИИ-рейтинг», бот ждёт фото
--   unpaid  — фото есть, ждём оплату
--   paid    — оплачен; если photo_file_id пуст, оплата пришла раньше фото
--             (Tribute без заказа) — следующее фото пойдёт сюда
--   refunded — звёзды вернули
create table if not exists public.ai_rate_orders (
  id            bigint generated always as identity primary key,
  tg_user_id    bigint      not null,
  photo_file_id text,
  status        text        not null default 'new'
                check (status in ('new', 'unpaid', 'paid', 'refunded')),
  paid_via      text        check (paid_via in ('stars', 'tribute', 'admin')),
  amount        integer,
  currency      text,
  -- telegram_payment_charge_id для Stars или ключ события Tribute.
  -- Уникален: повтор того же вебхука или апдейта не засчитает оплату дважды.
  payment_ref   text        unique,
  created_at    timestamptz not null default now(),
  paid_at       timestamptz
);

create index if not exists ai_rate_orders_user_idx on public.ai_rate_orders (tg_user_id, created_at desc);

-- Как и у остальных таблиц бота: RLS без политик, доступ только у функций
-- под service-role.
alter table public.ai_rate_orders enable row level security;

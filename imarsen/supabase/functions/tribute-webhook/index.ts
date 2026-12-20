// IMARSEN — вебхук Tribute: оплата рублями (Supabase Edge Function).
//
// В кабинете Tribute заведён цифровой товар «ИИ-рейтинг» за 100₽. Покупатель
// платит в мини-аппе Tribute, Tribute шлёт сюда POST с событием
// new_digital_product. Мы проверяем подпись, находим заказ этого человека в
// ai_rate_orders и отмечаем его оплаченным, а бот присылает кнопку рейтинга.
//
// Второй товар — «Рейт без очереди» за 100₽: оплата пишется в rate_ticket_payments,
// и человек получает талон в очередь на стрим (сразу, если фото уже прислал).
// Цена у товаров одинаковая, поэтому различаем по ID: он зашит в ссылку на товар.
//
// Деплой: verify_jwt = false (Tribute не знает ключей Supabase, защита — подпись).
// URL функции вписать в Tribute: Настройки -> API Keys -> Webhook URL.
//
// Секреты (Supabase -> Edge Functions -> Secrets):
//   TRIBUTE_API_KEY    — ключ из Tribute (Настройки -> API Keys), им подписаны вебхуки
//   TRIBUTE_PRODUCT_ID — необязательно: числовой ID товара за 100₽. В ссылке
//                        web.tribute.tg/p/NaS его нет — он приходит в вебхуке
//                        и пишется в лог («tribute purchase product_id=…»).
//                        Пока не задан, засчитывается любая покупка цифрового
//                        товара от 100₽. Если у тебя в Tribute несколько
//                        цифровых товаров — обязательно задай.
//   TRIBUTE_TICKET_LINK — ссылка на товар «Рейт без очереди» (тот же секрет читает telegram-bot)
//   BOT_TOKEN          — токен бота, чтобы написать покупателю
// SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY Supabase подставляет сам.
import { createClient } from "jsr:@supabase/supabase-js@2";

const TRIBUTE_API_KEY = Deno.env.get("TRIBUTE_API_KEY") ?? "";
const TRIBUTE_PRODUCT_ID = Number(Deno.env.get("TRIBUTE_PRODUCT_ID") ?? 0) || 0;
// 100₽ в копейках — Tribute присылает сумму в минимальных единицах.
const MIN_AMOUNT_KOPECKS = 100 * 100;
// ID товара «Рейт без очереди». Пусто — ссылка не задана, талоны за рубли не продаются.
const TICKET_PRODUCT_IDS = productIdsFromLink(Deno.env.get("TRIBUTE_TICKET_LINK") ?? "");
const ADMIN_IDS: number[] = [7256107332, 915335079]; // те же, что в telegram-bot
const BOT_TOKEN = Deno.env.get("BOT_TOKEN")!;
const WEBAPP_URL = (Deno.env.get("WEBAPP_URL") ?? "https://imarsen-89-e062.vercel.app").replace(/\/+$/, "");
const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const enc = new TextEncoder();

// Хвост ссылки web.tribute.tg/p/<код> или ?startapp=p<код> — ID товара в base62.
// Примеры в документации Tribute расходятся в порядке букв (f6 = 2548 — сначала
// заглавные, 7m = 456 — сначала строчные), поэтому берём оба варианта.
function productIdsFromLink(link: string): number[] {
  const code = /(?:\/p\/|startapp=p)([0-9A-Za-z]+)/.exec(link)?.[1];
  if (!code) return [];
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const lower = upper.toLowerCase();
  return ["0123456789" + upper + lower, "0123456789" + lower + upper]
    .map((abc) => [...code].reduce((id, ch) => id * 62 + abc.indexOf(ch), 0));
}

async function hmacSha256(key: string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Подпись trbt-signature — HMAC-SHA256 от сырого тела ключом API. В какой
 * кодировке Tribute её отдаёт (hex или base64), документация не говорит,
 * поэтому принимаем обе.
 */
async function signatureOk(raw: string, sig: string | null): Promise<boolean> {
  if (!sig || !TRIBUTE_API_KEY) return false;
  const mac = await hmacSha256(TRIBUTE_API_KEY, raw);
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const b64 = btoa(String.fromCharCode(...mac));
  const s = sig.trim().replace(/^sha256=/i, "");
  return safeEqual(s.toLowerCase(), hex) || safeEqual(s, b64);
}

async function tg(method: string, payload: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!j.ok) console.error("TG error", method, JSON.stringify(j));
  return j;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Ключ оплаты: id покупки, если Tribute его пришлёт, иначе покупатель + время события.
function paymentRef(body: any): string {
  const p = body.payload ?? {};
  return `tribute:${p.purchase_id ?? p.id ?? `${Number(p.telegram_user_id)}:${body.created_at}`}`;
}

// «Рейт без очереди» за 100₽: записать оплату и, если фото уже есть, сразу выдать талон.
async function onTicketPurchase(body: any) {
  const p = body.payload ?? {};
  const userId = Number(p.telegram_user_id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    console.error("tribute: нет telegram_user_id", JSON.stringify(body));
    return;
  }
  const ref = paymentRef(body);
  const { error } = await supabase.from("rate_ticket_payments").insert({
    payment_ref: ref,
    tg_user_id: userId,
    amount: Number(p.amount) || 0,
    currency: String(p.currency ?? "").toUpperCase(),
  });
  if (error) {
    if (error.code !== "23505") throw error;
    // Повтор вебхука. Талон уже выдан — делать нечего; не выдан (в прошлый раз упали) — пробуем ещё.
    const { data: old, error: oldErr } = await supabase.from("rate_ticket_payments")
      .select("used_at").eq("payment_ref", ref).maybeSingle();
    if (oldErr) throw oldErr;
    if (old?.used_at) return;
  }

  const { data: rows, error: redeemErr } = await supabase.rpc("redeem_ticket_payment", { p_user_id: userId });
  if (redeemErr) throw redeemErr;
  const t = rows?.[0];
  if (!t) {
    const { data: active } = await supabase.from("rate_tickets").select("id")
      .eq("tg_user_id", userId).in("status", ["waiting", "serving"]).limit(1);
    if (active?.length) {
      await tg("sendMessage", {
        chat_id: userId,
        parse_mode: "HTML",
        text: `Оплата прошла ✅\n\nУ тебя уже есть активный талон <b>#${active[0].id}</b>, поэтому эта оплата сохранена на следующий рейт: после эфира просто пришли новое фото.`,
      });
      return;
    }
    // Начатый, но не оплаченный ИИ-рейтинг убираем, иначе следующее фото ушло бы туда.
    await supabase.from("ai_rate_orders").delete().eq("tg_user_id", userId).eq("status", "new");
    await tg("sendMessage", {
      chat_id: userId,
      parse_mode: "HTML",
      text: "Оплата прошла ✅\n\nТеперь пришли сюда <b>фото</b>, которое будем рейтить на стриме 📸",
    });
    return;
  }

  const { data: queue } = await supabase.from("rate_tickets").select("id").eq("status", "waiting").order("created_at");
  const pos = (queue ?? []).findIndex((r: any) => r.id === t.id) + 1;
  await tg("sendMessage", {
    chat_id: userId,
    parse_mode: "HTML",
    text: `Оплата прошла ✅\n\n🎫 VIP-талон <b>#${t.id}</b> твой!\nПозиция в очереди: <b>${pos}</b>.\n\nЖди вызова в прямом эфире 🔴`,
  });
  const name = esc(t.first_name || "Гость") + (t.username ? ` (@${esc(t.username)})` : "");
  for (const adminId of ADMIN_IDS) {
    if (adminId === userId) continue;
    await tg("sendPhoto", {
      chat_id: adminId,
      photo: t.photo_file_id,
      parse_mode: "HTML",
      caption: `🔔 <b>Новый в очереди</b>\nТалон #${t.id} · ${name}\nОплачено ${t.amount_rub / 100}₽`,
      reply_markup: { inline_keyboard: [[{ text: "📊 Рейт", web_app: { url: `${WEBAPP_URL}/rate?ticket=${t.id}` } }]] },
    });
  }
}

async function onPurchase(body: any) {
  const p = body.payload ?? {};
  const userId = Number(p.telegram_user_id);
  console.log(`tribute purchase product_id=${p.product_id} amount=${p.amount} ${p.currency}`);
  if (TICKET_PRODUCT_IDS.includes(Number(p.product_id))) return onTicketPurchase(body);
  if (TRIBUTE_PRODUCT_ID) {
    if (Number(p.product_id) !== TRIBUTE_PRODUCT_ID) {
      console.log("tribute: другой товар, пропускаю");
      return;
    }
  } else if (String(p.currency ?? "").toUpperCase() !== "RUB" || Number(p.amount) < MIN_AMOUNT_KOPECKS) {
    // ID не задан — отсекаем хотя бы по цене: сумма в копейках.
    console.log("tribute: не похоже на ИИ-рейтинг (валюта или сумма), пропускаю");
    return;
  }
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    console.error("tribute: нет telegram_user_id", JSON.stringify(body));
    return;
  }

  const ref = paymentRef(body);
  const { data: dup } = await supabase.from("ai_rate_orders").select("id").eq("payment_ref", ref).maybeSingle();
  if (dup) return; // повтор вебхука

  const paid = {
    status: "paid",
    paid_via: "tribute",
    amount: Number(p.amount) || null,
    currency: String(p.currency ?? "").toUpperCase() || null,
    payment_ref: ref,
    paid_at: new Date().toISOString(),
  };

  // Сначала заказ с фото, который ждёт оплату, потом свежий заказ без фото.
  const { data: open } = await supabase.from("ai_rate_orders").select("id, photo_file_id, status")
    .eq("tg_user_id", userId).in("status", ["unpaid", "new"])
    .order("created_at", { ascending: false }).limit(10);
  const target = (open ?? []).find((o: any) => o.status === "unpaid") ?? (open ?? [])[0];

  let orderId: number;
  let hasPhoto: boolean;
  if (target) {
    const { error } = await supabase.from("ai_rate_orders").update(paid).eq("id", target.id);
    if (error) throw error;
    orderId = target.id;
    hasPhoto = Boolean(target.photo_file_id);
  } else {
    // Оплатил, не нажимая кнопку в боте, — заводим оплаченный заказ, фото придёт потом.
    const { data, error } = await supabase.from("ai_rate_orders")
      .insert({ tg_user_id: userId, ...paid }).select("id").single();
    if (error) throw error;
    orderId = data.id;
    hasPhoto = false;
  }

  if (hasPhoto) {
    await tg("sendMessage", {
      chat_id: userId,
      parse_mode: "HTML",
      text: "Оплата прошла ✅\n\nТвой ИИ-рейтинг готов — жми кнопку, разбор лица по 12 параметрам откроется прямо в Telegram 👇",
      reply_markup: { inline_keyboard: [[{ text: "📊 Открыть рейтинг", web_app: { url: `${WEBAPP_URL}/rate?order=${orderId}` } }]] },
    });
  } else {
    await tg("sendMessage", {
      chat_id: userId,
      parse_mode: "HTML",
      text: "Оплата прошла ✅\n\nТеперь пришли сюда <b>фото</b> — анфас, лицо целиком, при хорошем свете 📸",
    });
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const raw = await req.text();
  if (!(await signatureOk(raw, req.headers.get("trbt-signature")))) {
    console.error("tribute: неверная подпись");
    return new Response("bad signature", { status: 401 });
  }

  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }

  try {
    if (body?.name === "new_digital_product") await onPurchase(body);
    // Тело события возврата Tribute не документирует — пока только пишем в лог.
    // Возврат рублёвой оплаты делается через поддержку Tribute.
    else console.log("tribute event", body?.name, JSON.stringify(body?.payload ?? {}));
  } catch (e) {
    // 500 — Tribute повторит вебхук позже.
    console.error("tribute error", e);
    return new Response("error", { status: 500 });
  }
  return new Response("ok");
});

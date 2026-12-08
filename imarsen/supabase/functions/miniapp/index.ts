// IMARSEN — API мини-аппа (Supabase Edge Function).
//
// Авторизация без регистрации: сайт, открытый внутри Telegram, получает от
// клиента строку initData. Здесь она проверяется по HMAC-подписи бота — только
// после этого юзеру верят. initDataUnsafe на клиенте подделывается тривиально,
// поэтому на бэкенде ему не доверяем никогда.
//
// Экшены (POST, JSON):
//   { action: "sync" }                       -> upsert юзера + профиль со статой
//   { action: "save_result", result: {...} } -> сохранить ИИ-рейтинг + профиль
//   { action: "unlock_invoice", resultId }   -> ссылка на открытие скана (openInvoice)
//   { action: "ticket_photo", ticketId }     -> фото из талона очереди (только админам, для /rate)
//   { action: "order_photo", orderId }       -> фото оплаченного ИИ-рейтинга (владельцу; 402 — не оплачен)
//   { action: "rate_access" }                -> { admin } — можно ли грузить своё фото на /rate
// Во всех случаях обязателен initData.
//
// Открытие скана (150⭐, со скидкой за друга 100⭐) показывает тир и закрытые
// метрики именно этого результата. Сами метрики считаются в браузере, поэтому
// сервер прячет только то, что хранит сам: тир и балл закрытых сканов.
//
// Секреты (Supabase -> Edge Functions -> Secrets): BOT_TOKEN (тот же, что у бота).
// SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY Supabase подставляет сам.
import { createClient } from "jsr:@supabase/supabase-js@2";

const BOT_TOKEN = Deno.env.get("BOT_TOKEN")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

// Сколько живёт подпись initData. Telegram не протухает её сам, поэтому окно
// задаём мы: иначе перехваченная строка работала бы вечно.
const MAX_AUTH_AGE_SEC = 24 * 60 * 60;
const HISTORY_LIMIT = 10;

// Цены. Фронт берёт их из профиля, так что менять только здесь.
const UNLOCK_PRICE_STARS = 150;
// Скидка за каждого приглашённого друга, тратится на одно открытие.
const REFERRAL_DISCOUNT_STARS = 50;

// Пейволл. Выключен — история и лучший тир отдаются целиком, без пряток
// неоплаченных сканов. Включать вместе с PAYWALL_ENABLED в src/config.ts.
const PAYWALL_ENABLED = false;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "content-type": "application/json" },
  });

// --- Проверка подписи initData (Telegram WebApp) ---
type TgUser = {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  photo_url?: string;
  language_code?: string;
  is_premium?: boolean;
};

const enc = new TextEncoder();

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey(
    "raw",
    key as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

const toHex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// Сравнение за постоянное время — чтобы по времени ответа нельзя было подбирать хеш.
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyInitData(initData: string): Promise<TgUser | null> {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  // data_check_string: пары key=value, отсортированные по ключу, через \n
  const pairs = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secret = await hmac(enc.encode("WebAppData"), BOT_TOKEN);
  const expected = toHex(await hmac(secret, dataCheckString));
  if (!safeEqual(expected, hash.toLowerCase())) return null;

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > MAX_AUTH_AGE_SEC) return null;

  const rawUser = params.get("user");
  if (!rawUser) return null;
  try {
    const u = JSON.parse(rawUser) as TgUser;
    return u && typeof u.id === "number" ? u : null;
  } catch {
    return null;
  }
}

// Имя бота для реферальной ссылки. Узнаём один раз на инстанс функции.
let botUsername: string | null = null;
async function getBotUsername(): Promise<string | null> {
  if (botUsername) return botUsername;
  try {
    const j = await (await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`)).json();
    botUsername = j.ok ? j.result.username : null;
  } catch {
    botUsername = null;
  }
  return botUsername;
}

async function unusedReferrals(userId: number): Promise<number> {
  const { count } = await supabase
    .from("referrals")
    .select("invitee_id", { count: "exact", head: true })
    .eq("inviter_id", userId)
    .is("used_at", null);
  return count ?? 0;
}

// --- Профиль ---
async function upsertUser(u: TgUser) {
  const now = new Date().toISOString();
  const { data, error } = await supabase
    .from("app_users")
    .upsert(
      {
        tg_user_id: u.id,
        username: u.username ?? null,
        first_name: u.first_name ?? null,
        last_name: u.last_name ?? null,
        photo_url: u.photo_url ?? null,
        language_code: u.language_code ?? null,
        is_premium: u.is_premium ?? false,
        last_seen_at: now,
      },
      { onConflict: "tg_user_id" },
    )
    .select()
    .single();
  if (error) throw error;
  return data;
}

async function buildProfile(u: TgUser) {
  const user = await upsertUser(u);

  const { data: history } = await supabase
    .from("rate_results")
    .select("id, overall, tier_key, tier_label, created_at, unlocked_at")
    .eq("tg_user_id", u.id)
    .order("created_at", { ascending: false })
    .limit(HISTORY_LIMIT);

  const { count } = await supabase
    .from("rate_results")
    .select("id", { count: "exact", head: true })
    .eq("tg_user_id", u.id);

  // Лучший — только среди открытых: закрытый тир не должен утечь через профиль.
  let bestQuery = supabase
    .from("rate_results")
    .select("overall, tier_label, created_at")
    .eq("tg_user_id", u.id);
  if (PAYWALL_ENABLED) bestQuery = bestQuery.not("unlocked_at", "is", null);
  const { data: bestRows } = await bestQuery.order("overall", { ascending: false }).limit(1);

  // Место в очереди на живой рейт — если человек уже брал талон у бота.
  const { data: tickets } = await supabase
    .from("rate_tickets")
    .select("id, status")
    .eq("tg_user_id", u.id)
    .in("status", ["waiting", "serving"])
    .limit(1);

  const { count: invited } = await supabase
    .from("referrals")
    .select("invitee_id", { count: "exact", head: true })
    .eq("inviter_id", u.id);
  const credits = await unusedReferrals(u.id);
  const bot = await getBotUsername();

  return {
    user: {
      tgUserId: Number(user.tg_user_id),
      username: user.username,
      firstName: user.first_name,
      lastName: user.last_name,
      photoUrl: user.photo_url,
      isPremium: user.is_premium,
      createdAt: user.created_at,
    },
    // TODO(после выкатки фронта): убрать. Старый фронт с подпиской читает
    // profile.pro.active и без этого поля падает, пока Vercel пересобирает сайт.
    pro: { active: false, until: null },
    unlock: {
      price: UNLOCK_PRICE_STARS,
      // Цена следующего открытия: со скидкой, если есть неиспользованный друг.
      nextPrice: credits > 0 ? UNLOCK_PRICE_STARS - REFERRAL_DISCOUNT_STARS : UNLOCK_PRICE_STARS,
    },
    referral: {
      link: bot ? `https://t.me/${bot}?start=ref_${u.id}` : null,
      invited: invited ?? 0,
      credits,
      discount: REFERRAL_DISCOUNT_STARS,
    },
    stats: {
      ratings: count ?? 0,
      best: bestRows?.length ? bestRows[0] : null,
      ticket: tickets?.length ? tickets[0] : null,
    },
    history: (history ?? []).map(({ unlocked_at, ...r }) =>
      unlocked_at || !PAYWALL_ENABLED
        ? { ...r, unlocked: true }
        : { ...r, overall: null, tier_key: null, tier_label: null, unlocked: false }
    ),
  };
}

// --- Сохранение результата ---
type IncomingResult = {
  overall?: unknown;
  tierKey?: unknown;
  tierLabel?: unknown;
  scores?: unknown;
  metrics?: unknown;
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function saveResult(userId: number, raw: IncomingResult): Promise<number> {
  const overall = Number(raw?.overall);
  if (!Number.isFinite(overall) || overall < 0 || overall > 1) {
    throw new Error("bad overall");
  }
  const tierKey = String(raw?.tierKey ?? "").slice(0, 32);
  const tierLabel = String(raw?.tierLabel ?? "").slice(0, 64);
  if (!tierKey || !tierLabel) throw new Error("bad tier");

  const { data, error } = await supabase.from("rate_results").insert({
    tg_user_id: userId,
    overall,
    tier_key: tierKey,
    tier_label: tierLabel,
    scores: isPlainObject(raw?.scores) ? raw.scores : {},
    metrics: isPlainObject(raw?.metrics) ? raw.metrics : {},
  }).select("id").single();
  if (error) throw error;
  // id нужен клиенту: открытие оплачивается для конкретного скана.
  return Number(data.id);
}

// --- Открытие скана ---
// Оплату подтверждает только вебхук бота (successful_payment), он же ставит
// unlocked_at. Здесь лишь выписываем счёт. В payload — чей скан, какой и
// со скидкой ли: бот по нему сверяет плательщика и списывает скидку.
async function createUnlockInvoice(userId: number, resultId: number): Promise<string> {
  const { data: row } = await supabase
    .from("rate_results")
    .select("id, unlocked_at")
    .eq("id", resultId)
    .eq("tg_user_id", userId)
    .maybeSingle();
  if (!row) throw new Error("result not found");
  if (row.unlocked_at) throw new Error("already unlocked");

  const discount = (await unusedReferrals(userId)) > 0 ? REFERRAL_DISCOUNT_STARS : 0;
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/createInvoiceLink`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Открыть рейт",
      description: discount
        ? `Тир, симметрия, наклон глаз, челюсть и губы этого скана. Скидка ${discount}⭐ за приглашённого друга.`
        : "Тир, симметрия, наклон глаз, челюсть и губы этого скана.",
      payload: `scan:${userId}:${resultId}:${discount}`,
      currency: "XTR",
      prices: [{ label: "Открыть рейт", amount: UNLOCK_PRICE_STARS - discount }],
    }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`createInvoiceLink: ${JSON.stringify(j)}`);
  return j.result as string;
}

// --- Рейт на стриме: фото из талона для страницы /rate ---
// Только для админов — те же ID, что ADMIN_IDS в telegram-bot/index.ts.
// Меняешь там — поменяй и здесь.
const ADMIN_IDS: number[] = [7256107332, 915335079];
// Больше Telegram для фото и не отдаёт, но ограничим явно.
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function toBase64(bytes: Uint8Array): string {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

async function ticketPhoto(ticketId: number) {
  const { data: t } = await supabase
    .from("rate_tickets")
    .select("id, first_name, username, photo_file_id, comment, status, is_paid, amount_stars")
    .eq("id", ticketId)
    .maybeSingle();
  if (!t || !t.photo_file_id) return null;

  return {
    ticket: {
      id: t.id,
      firstName: t.first_name,
      username: t.username,
      comment: t.comment,
      status: t.status,
      isPaid: t.is_paid,
      amountStars: t.amount_stars,
    },
    // Фото не сохраняем — только отдаём админу в браузер.
    photo: await downloadTgPhoto(t.photo_file_id),
  };
}

/** Фото из Telegram по file_id — data:-URL для браузера. */
async function downloadTgPhoto(fileId: string): Promise<string> {
  const f = await (await fetch(
    `https://api.telegram.org/bot${BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
  )).json();
  if (!f.ok || !f.result?.file_path) throw new Error(`getFile: ${JSON.stringify(f)}`);
  const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.result.file_path}`);
  if (!r.ok) throw new Error(`download: ${r.status}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length > MAX_PHOTO_BYTES) throw new Error("photo too large");
  return `data:image/jpeg;base64,${toBase64(bytes)}`;
}

// --- Платный ИИ-рейтинг: фото заказа владельцу после оплаты (админам — любое) ---
async function orderPhoto(userId: number, orderId: number) {
  const { data: o } = await supabase
    .from("ai_rate_orders")
    .select("id, tg_user_id, photo_file_id, status")
    .eq("id", orderId)
    .maybeSingle();
  if (!o || !o.photo_file_id) return { status: 404 as const };
  if (Number(o.tg_user_id) !== userId && !ADMIN_IDS.includes(userId)) return { status: 403 as const };
  if (o.status !== "paid" && !ADMIN_IDS.includes(userId)) return { status: 402 as const };
  return { status: 200 as const, photo: await downloadTgPhoto(o.photo_file_id) };
}

// --- HTTP entrypoint ---
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  let body: { action?: string; initData?: string; result?: IncomingResult; resultId?: unknown; ticketId?: unknown; orderId?: unknown };
  try {
    body = await req.json();
  } catch {
    return json({ error: "bad_json" }, 400);
  }

  const user = await verifyInitData(body.initData ?? "");
  if (!user) return json({ error: "unauthorized" }, 401);

  try {
    // Ручная загрузка фото на /rate — только админам.
    if (body.action === "rate_access") return json({ admin: ADMIN_IDS.includes(user.id) });
    if (body.action === "ticket_photo") {
      if (!ADMIN_IDS.includes(user.id)) return json({ error: "forbidden" }, 403);
      const ticketId = Number(body.ticketId);
      if (!Number.isSafeInteger(ticketId)) return json({ error: "bad_ticket" }, 400);
      const res = await ticketPhoto(ticketId);
      return res ? json(res) : json({ error: "not_found" }, 404);
    }
    if (body.action === "order_photo") {
      const orderId = Number(body.orderId);
      if (!Number.isSafeInteger(orderId)) return json({ error: "bad_order" }, 400);
      const res = await orderPhoto(user.id, orderId);
      return res.status === 200 ? json({ photo: res.photo }) : json({ error: "order_" + res.status }, res.status);
    }
    if (body.action === "unlock_invoice") {
      const resultId = Number(body.resultId);
      if (!Number.isSafeInteger(resultId)) return json({ error: "bad_result" }, 400);
      return json({ link: await createUnlockInvoice(user.id, resultId) });
    }
    if (body.action === "save_result") {
      const savedId = await saveResult(user.id, body.result ?? {});
      return json({ ...(await buildProfile(user)), savedId });
    }
    if (body.action !== "sync") return json({ error: "unknown_action" }, 400);
    return json(await buildProfile(user));
  } catch (e) {
    console.error("miniapp error", e);
    return json({ error: "server_error" }, 500);
  }
});

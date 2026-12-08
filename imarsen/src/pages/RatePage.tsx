// Страница /rate — ИИ-рейтинг по фото.
//
// - /rate?ticket=<id> — кнопка «📊 Рейт» у админа под заявкой в очереди.
// - /rate?order=<id>  — оплаченный рейтинг зрителя (100⭐ или 120₽ через Tribute).
// Фото отдаёт функция miniapp: талон — только админам, заказ — только владельцу
// после оплаты. Без параметров можно выбрать файл или вставить ссылку
// (для OBS на компьютере). Всё считается в браузере, фото не сохраняется.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { analyzeFace, type Point } from '@/utils/faceAnalyzer';
import { buildRateRows, drawRateOverlay, totalFor, ROW_ORDER, ROW_SWATCH, type RateRow, type RowKey } from '@/utils/liveRate';
import { fetchOrderPhoto, fetchRateAccess, fetchTicketPhoto, type TicketPhoto } from '@/lib/miniapp';
import { getTgInitData } from '@/hooks/useTelegramWebApp';

const WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm';
const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
/** Большие фото ужимаем: точность не растёт, а модель работает дольше. */
const MAX_SIDE = 1280;

let landmarkerPromise: Promise<FaceLandmarker> | null = null;
function getLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
      const make = (delegate: 'GPU' | 'CPU') =>
        FaceLandmarker.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODEL_URL, delegate },
          runningMode: 'IMAGE',
          numFaces: 1,
        });
      // GPU есть не везде (старые Android, некоторые WebView) — тогда CPU.
      return make('GPU').catch(() => make('CPU'));
    })();
    landmarkerPromise.catch(() => (landmarkerPromise = null));
  }
  return landmarkerPromise;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image'));
    img.src = src;
  });
}

const SEVERITY_COLOR = ['#22c55e', '#84cc16', '#eab308', '#f97316', '#ef4444', '#b91c1c'];

type State =
  | { kind: 'idle' }
  | { kind: 'loading'; text: string }
  | { kind: 'error'; text: string }
  | { kind: 'done' };

export default function RatePage() {
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const ticketId = Number(params.get('ticket'));
  const orderId = Number(params.get('order'));
  // Ручной выбор фото — только на «голой» странице, не в заказе и не в талоне.
  const manualPage = !params.has('ticket') && !params.has('order');
  // Своё фото на «голой» странице — только админам бота, иначе платный рейтинг
  // доставался бы бесплатно. Сервер сверяет Telegram ID по подписи initData.
  const [access, setAccess] = useState<'checking' | 'admin' | 'denied'>(manualPage ? 'checking' : 'denied');
  const manual = manualPage && access === 'admin';
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [ticket, setTicket] = useState<TicketPhoto['ticket'] | null>(null);
  const [rows, setRows] = useState<RateRow[] | null>(null);
  const [enabled, setEnabled] = useState<Set<RowKey>>(() => new Set(ROW_ORDER));
  const [showTotal, setShowTotal] = useState(true);
  const [url, setUrl] = useState('');
  const originalRef = useRef<HTMLCanvasElement>(null);
  const markedRef = useRef<HTMLCanvasElement>(null);

  const analyze = useCallback(async (src: string) => {
    setRows(null);
    setState({ kind: 'loading', text: 'Загружаю фото…' });
    let img: HTMLImageElement;
    try {
      img = await loadImage(src);
    } catch {
      setState({ kind: 'error', text: 'Не удалось открыть картинку. Если это ссылка — сайт мог запретить загрузку, скачай файл и выбери его.' });
      return;
    }
    setState({ kind: 'loading', text: 'Ищу лицо…' });
    try {
      const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * k);
      const h = Math.round(img.naturalHeight * k);
      const off = document.createElement('canvas');
      off.width = w;
      off.height = h;
      const octx = off.getContext('2d', { willReadFrequently: true });
      if (!octx) throw new Error('canvas');
      octx.drawImage(img, 0, 0, w, h);

      const landmarker = await getLandmarker();
      const res = landmarker.detect(off);
      if (!res.faceLandmarks.length) {
        setState({ kind: 'error', text: 'Лицо не найдено. Нужно фото анфас, лицо целиком и без сильного поворота.' });
        return;
      }
      const lm = res.faceLandmarks[0] as Point[];
      const m = analyzeFace(lm, w / h);
      let pixels: ImageData | null = null;
      try {
        pixels = octx.getImageData(0, 0, w, h);
      } catch {
        // Картинка с чужого сайта без CORS — цвет глаз определить не выйдет.
      }
      const r = buildRateRows(m, lm, w / h, pixels);

      for (const [ref, marked] of [
        [originalRef, false],
        [markedRef, true],
      ] as const) {
        const c = ref.current;
        if (!c) continue;
        c.width = w;
        c.height = h;
        const ctx = c.getContext('2d');
        if (!ctx) continue;
        ctx.drawImage(off, 0, 0);
        if (marked) drawRateOverlay(ctx, lm, w, h, r.hairlineY);
      }
      setRows(r.rows);
      setState({ kind: 'done' });
    } catch (e) {
      console.error(e);
      setState({ kind: 'error', text: 'Не получилось проанализировать фото. Проверь интернет: модель грузится из сети.' });
    }
  }, []);

  // Фото из талона, если страницу открыли из бота.
  useEffect(() => {
    if (!Number.isSafeInteger(ticketId) || ticketId <= 0) return;
    if (!getTgInitData()) {
      setState({ kind: 'error', text: 'Фото из талона открывается только из Telegram (кнопка «Рейт» в боте).' });
      return;
    }
    let alive = true;
    setState({ kind: 'loading', text: `Загружаю талон #${ticketId}…` });
    fetchTicketPhoto(ticketId)
      .then((t) => {
        if (!alive) return;
        setTicket(t.ticket);
        return analyze(t.photo);
      })
      .catch((e: { status?: number }) => {
        if (!alive) return;
        const text =
          e?.status === 403
            ? 'Рейт доступен только админам бота.'
            : e?.status === 404
              ? `Талон #${ticketId} не найден.`
              : 'Не удалось загрузить фото из талона.';
        setState({ kind: 'error', text });
      });
    return () => {
      alive = false;
    };
  }, [ticketId, analyze]);

  // Оплаченный рейтинг зрителя.
  useEffect(() => {
    if (!Number.isSafeInteger(orderId) || orderId <= 0) return;
    if (!getTgInitData()) {
      setState({ kind: 'error', text: 'Рейтинг открывается только из Telegram — кнопкой «Открыть рейтинг» в боте.' });
      return;
    }
    let alive = true;
    setState({ kind: 'loading', text: 'Загружаю твоё фото…' });
    fetchOrderPhoto(orderId)
      .then((o) => {
        if (alive) return analyze(o.photo);
      })
      .catch((e: { status?: number }) => {
        if (!alive) return;
        const text =
          e?.status === 402
            ? 'Рейтинг ещё не оплачен. Вернись в бота и оплати — 100⭐ или 120₽.'
            : e?.status === 404 || e?.status === 403
              ? 'Заказ не найден.'
              : 'Не удалось загрузить фото. Попробуй открыть рейтинг ещё раз.';
        setState({ kind: 'error', text });
      });
    return () => {
      alive = false;
    };
  }, [orderId, analyze]);

  // Проверка: админ ли открыл «голую» страницу.
  useEffect(() => {
    if (!manualPage) return;
    if (!getTgInitData()) {
      setAccess('denied');
      return;
    }
    let alive = true;
    fetchRateAccess()
      .then((r) => alive && setAccess(r.admin ? 'admin' : 'denied'))
      .catch(() => alive && setAccess('denied'));
    return () => {
      alive = false;
    };
  }, [manualPage]);

  // ?src=<ссылка> — сразу проанализировать картинку по ссылке (только админу).
  useEffect(() => {
    const src = params.get('src');
    if (src && manual) {
      setUrl(src);
      void analyze(src);
    }
  }, [params, analyze, manual]);

  const onFile = (f: File | undefined) => {
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' && analyze(reader.result);
    reader.readAsDataURL(f);
  };

  const toggle = (k: RowKey) =>
    setEnabled((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  const allOn = enabled.size === ROW_ORDER.length;
  const total = rows ? totalFor(rows, enabled) : null;
  const visible = rows ? rows.filter((r) => enabled.has(r.key)) : [];

  return (
    <div className="min-h-screen bg-[#141416] text-neutral-100 p-3 sm:p-5 font-sans">
      <div className="mx-auto max-w-5xl space-y-4">
        <header className="flex flex-wrap items-baseline justify-between gap-2">
          <h1 className="text-xl font-semibold text-neutral-100">📊 ИИ-рейтинг внешности</h1>
          {ticket && (
            <div className="text-sm text-neutral-400">
              Талон #{ticket.id} · {ticket.firstName || 'Гость'}
              {ticket.username ? ` (@${ticket.username})` : ''}
            </div>
          )}
        </header>
        {ticket?.comment && <div className="text-sm text-neutral-300">💬 {ticket.comment}</div>}

        <div className={`grid gap-3 sm:grid-cols-2 ${manual ? '' : 'hidden'}`}>
          <label className="block">
            <span className="mb-1 block text-xs text-neutral-400">Выбери фото</span>
            <input
              type="file"
              accept="image/*"
              onChange={(e) => onFile(e.target.files?.[0])}
              className="block w-full rounded border border-neutral-700 bg-neutral-900 text-sm file:mr-3 file:border-0 file:bg-neutral-700 file:px-3 file:py-2 file:text-neutral-100"
            />
          </label>
          <form
            className="block"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) void analyze(url.trim());
            }}
          >
            <span className="mb-1 block text-xs text-neutral-400">или вставь ссылку</span>
            <div className="flex gap-2">
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://…"
                className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-sm outline-none focus:border-neutral-500"
              />
              <button className="rounded bg-neutral-700 px-3 text-sm hover:bg-neutral-600">OK</button>
            </div>
          </form>
        </div>

        {manualPage && access === 'checking' && (
          <div className="rounded bg-neutral-900 p-4 text-neutral-300">⏳ Проверяю доступ…</div>
        )}
        {manualPage && access === 'denied' && (
          <div className="rounded bg-neutral-900 p-4 text-neutral-200">
            ИИ-рейтинг по фото делается в боте{' '}
            <a href="https://t.me/imarsenbot" className="text-sky-400 underline">
              @imarsenbot
            </a>{' '}
            — кнопка «📊 ИИ-рейтинг по фото», 100⭐ или 120₽.
          </div>
        )}

        {state.kind === 'loading' && <div className="rounded bg-neutral-900 p-4 text-neutral-300">⏳ {state.text}</div>}
        {state.kind === 'error' && <div className="rounded bg-red-950/60 p-4 text-red-200">{state.text}</div>}

        <div className={`grid grid-cols-2 items-center gap-2 ${state.kind === 'done' ? '' : 'hidden'}`}>
          <canvas ref={originalRef} className="h-auto max-h-[55vh] w-full rounded border border-neutral-800 object-contain" />
          <canvas ref={markedRef} className="h-auto max-h-[55vh] w-full rounded border border-neutral-800 object-contain" />
        </div>

        {rows && state.kind === 'done' && (
          <>
            {showTotal && total && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-neutral-700 bg-neutral-900 p-4">
                <div>
                  <div className="text-xs uppercase tracking-wider text-neutral-400">Итог</div>
                  <div className="text-3xl font-bold">
                    {total.score10.toFixed(1)}
                    <span className="text-lg text-neutral-400">/10</span>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-2xl font-bold text-amber-400">{total.tier.short}</div>
                  <div className="text-sm text-neutral-400">
                    {total.tier.label} · штраф −{total.penalty.toFixed(1)} от потолка 9.0
                  </div>
                </div>
              </div>
            )}

            <div className="overflow-x-auto rounded border border-neutral-700">
              <table className="w-full text-sm">
                <thead className="bg-neutral-900 text-left text-neutral-300">
                  <tr>
                    <th className="w-8 p-2">
                      <input
                        type="checkbox"
                        checked={allOn}
                        onChange={() => setEnabled(allOn ? new Set() : new Set(ROW_ORDER))}
                      />
                    </th>
                    <th className="p-2">Параметр</th>
                    <th className="p-2">Оценка</th>
                    <th className="p-2">Замер</th>
                    <th className="p-2">Идеал</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key} className={`border-t border-neutral-800 ${enabled.has(r.key) ? '' : 'opacity-35'}`}>
                      <td className="p-2">
                        <input type="checkbox" checked={enabled.has(r.key)} onChange={() => toggle(r.key)} />
                      </td>
                      <td className="p-2">
                        <div className="flex items-center gap-2">
                          {(ROW_SWATCH[r.key] ?? []).map((c) => (
                            <span key={c} className="inline-block h-1 w-4 shrink-0 rounded-full ring-1 ring-white/20" style={{ background: c }} />
                          ))}
                          <span>{r.ru}</span>
                        </div>
                        <div className="text-xs text-neutral-500">{r.en}</div>
                      </td>
                      <td className="p-2">
                        {r.key === 'eyeColor' && r.measurement.startsWith('#') && (
                          <span
                            className="mr-2 inline-block h-3 w-3 rounded-full align-middle"
                            style={{ background: r.measurement }}
                          />
                        )}
                        <span style={r.severity !== null ? { color: SEVERITY_COLOR[r.severity] } : undefined}>
                          {r.rating}
                        </span>
                      </td>
                      <td className="p-2 tabular-nums">{r.measurement}</td>
                      <td className="p-2 text-neutral-400">{r.ideal}</td>
                    </tr>
                  ))}
                  <tr className="border-t border-neutral-700 bg-neutral-900">
                    <td className="p-2">
                      <input type="checkbox" checked={showTotal} onChange={() => setShowTotal((v) => !v)} />
                    </td>
                    <td className="p-2 font-semibold">Итог</td>
                    <td className="p-2" colSpan={3}>
                      {total
                        ? `${total.score10.toFixed(1)}/10 · ${total.tier.label} (по ${total.count} параметрам)`
                        : 'Отметь хотя бы один параметр'}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="text-xs text-neutral-500">
              Галочки убирают параметр из итога. Цвет глаз — справочно, в балл не входит. Отмечено: {visible.length} из{' '}
              {rows.length}.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

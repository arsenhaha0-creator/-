// Рейт на стриме: таблица из 12 параметров для страницы /rate.
//
// Девять параметров берутся из analyzeFace как есть (те же нормы и шкала,
// что в мини-аппе). Здесь добавлены ещё три: нижняя треть, длина глазной щели
// и цвет глаз. Цвет глаз — справочная строка, в итоговый балл не входит.
import {
  IDX,
  SEVERITIES,
  formatNorm,
  formatValue,
  tierFor,
  verdictFor,
  type MetricKey,
  type Metrics,
  type Point,
  type Severity,
  type Tier,
} from './faceAnalyzer';

/** Точки, которых нет в IDX анализатора. */
export const EXTRA_IDX = {
  rLidBottom: 145,
  lLidBottom: 374,
  rIrisRing: [469, 470, 471, 472],
  lIrisRing: [474, 475, 476, 477],
} as const;

type ExtraNorm = { min?: number; max?: number; step: number };

/**
 * Нормы новых параметров.
 * - Нижняя треть: подносовая точка–подбородок к глабелле–подносовой.
 *   Классика — трети равны. Точка 9 MediaPipe сидит чуть выше настоящей
 *   глабеллы, поэтому на 11 портретах моделей из public/ вышло 0.73–1.04,
 *   медиана 0.93. Норма 0.85–1.05 взята по ним.
 * - Глазная щель: ширина глаза к высоте раскрытия. Миндалевидный «охотничий»
 *   глаз длинный и узкий, круглый открытый — короткий. На тех же портретах
 *   2.44–3.48, медиана 3.0; норма 2.8–3.6.
 */
const EXTRA_NORMS: Record<'lowerThird' | 'palpebral', ExtraNorm> = {
  lowerThird: { min: 0.85, max: 1.05, step: 0.05 },
  palpebral: { min: 2.8, max: 3.6, step: 0.15 },
};

const EXTRA_TEXT = {
  lowerThird: { low: 'короткая нижняя треть', high: 'длинная нижняя треть' },
  palpebral: { low: 'круглые глаза', high: 'узкие глаза' },
} as const;

export type RowKey =
  | 'midface'
  | 'fwhr'
  | 'chinPhiltrum'
  | 'tilt'
  | 'mouthNose'
  | 'bigonial'
  | 'lips'
  | 'esr'
  | 'eyeMouth'
  | 'lowerThird'
  | 'palpebral'
  | 'eyeColor';

export type RateRow = {
  key: RowKey;
  /** Название как в таблице на скрине. */
  en: string;
  ru: string;
  /** Оценка словами: «Идеально», «Слегка узкий рот». */
  rating: string;
  measurement: string;
  ideal: string;
  /** null — строка справочная и в балл не входит. */
  severity: Severity | null;
  points: number | null;
};

/** Порядок строк — как на скрине. */
export const ROW_ORDER: RowKey[] = [
  'midface',
  'fwhr',
  'chinPhiltrum',
  'tilt',
  'mouthNose',
  'bigonial',
  'lips',
  'esr',
  'eyeMouth',
  'lowerThird',
  'palpebral',
  'eyeColor',
];

const NAMES: Record<RowKey, { en: string; ru: string }> = {
  midface: { en: 'Midface ratio', ru: 'Средняя зона лица' },
  fwhr: { en: 'Facial width to height ratio', ru: 'Ширина к высоте лица' },
  chinPhiltrum: { en: 'Chin to philtrum ratio', ru: 'Подбородок / фильтрум' },
  tilt: { en: 'Canthal tilt', ru: 'Наклон глаз' },
  mouthNose: { en: 'Mouth to nose ratio', ru: 'Ширина рта / носа' },
  bigonial: { en: 'Bigonial width', ru: 'Ширина челюсти' },
  lips: { en: 'Lip ratio', ru: 'Пропорция губ' },
  esr: { en: 'Eye separation ratio', ru: 'Межглазное расстояние' },
  eyeMouth: { en: 'Eye to mouth angle', ru: 'Угол глаза–рот–глаз' },
  lowerThird: { en: 'Lower third height', ru: 'Высота нижней трети' },
  palpebral: { en: 'Palpebral fissure length', ru: 'Длина глазной щели' },
  eyeColor: { en: 'Eye color', ru: 'Цвет глаз' },
};

export type EyeColor = { name: string; hex: string } | null;

export type RateResult = {
  rows: RateRow[];
  /** Сырые замеры новых параметров — для отладки и разметки. */
  lowerThird: number;
  palpebral: number;
  eyeColor: EyeColor;
};

function rateExtra(key: 'lowerThird' | 'palpebral', value: number): RateRow {
  const norm = EXTRA_NORMS[key];
  let gap = 0;
  let dir: 'low' | 'high' | null = null;
  if (norm.min !== undefined && value < norm.min) {
    gap = norm.min - value;
    dir = 'low';
  } else if (norm.max !== undefined && value > norm.max) {
    gap = value - norm.max;
    dir = 'high';
  }
  const severity = Math.min(5, Math.ceil(gap / norm.step)) as Severity;
  let rating = SEVERITIES[0].label;
  if (severity > 0 && dir) {
    const t = `${SEVERITIES[severity].adverb} ${EXTRA_TEXT[key][dir]}`;
    rating = t[0].toUpperCase() + t.slice(1);
  }
  const ideal =
    norm.min !== undefined && norm.max !== undefined
      ? `${norm.min}–${norm.max}`
      : norm.min !== undefined
        ? `больше ${norm.min}`
        : `меньше ${norm.max}`;
  return {
    key,
    ...NAMES[key],
    rating,
    measurement: value.toFixed(2),
    ideal,
    severity,
    points: SEVERITIES[severity].points,
  };
}

/** Замеры новых параметров в той же системе координат, что analyzeFace. */
function measureExtras(lm: Point[], ar: number) {
  const p = (i: number) => ({ x: lm[i].x * ar, y: lm[i].y });
  const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

  // Нижняя треть к средней. Меряем по длине, а не по y — так завал головы не мешает.
  const middle = dist(p(IDX.glabella), p(IDX.subnasale));
  const lower = dist(p(IDX.subnasale), p(IDX.chin));
  const lowerThird = lower / Math.max(1e-6, middle);

  // Глазная щель: ширина угол–угол к раскрытию век, среднее двух глаз.
  const eye = (inner: number, outer: number, top: number, bottom: number) =>
    dist(p(inner), p(outer)) / Math.max(1e-6, dist(p(top), p(bottom)));
  const palpebral =
    (eye(IDX.rInner, IDX.rOuter, IDX.rLidTop, EXTRA_IDX.rLidBottom) +
      eye(IDX.lInner, IDX.lOuter, IDX.lLidTop, EXTRA_IDX.lLidBottom)) /
    2;

  return { lowerThird, palpebral };
}

/**
 * Цвет глаз по пикселям радужки. Берём кольцо между зрачком и краем радужки,
 * отбрасываем всё, что выше верхнего века и ниже нижнего, а также ресницы
 * (слишком тёмное) и блики (слишком светлое). Это прикидка по одному фото:
 * свет и баланс белого сильно влияют на результат.
 */
export function detectEyeColor(img: ImageData, lm: Point[]): EyeColor {
  const { width: w, height: h, data } = img;
  if (lm.length <= EXTRA_IDX.lIrisRing[3]) return null;

  let r = 0, g = 0, b = 0, n = 0;
  const sides: Array<{ c: number; ring: readonly number[]; top: number; bottom: number }> = [
    { c: IDX.rIris, ring: EXTRA_IDX.rIrisRing, top: IDX.rLidTop, bottom: EXTRA_IDX.rLidBottom },
    { c: IDX.lIris, ring: EXTRA_IDX.lIrisRing, top: IDX.lLidTop, bottom: EXTRA_IDX.lLidBottom },
  ];
  for (const s of sides) {
    const cx = lm[s.c].x * w, cy = lm[s.c].y * h;
    let rad = 0;
    for (const i of s.ring) rad += Math.hypot(lm[i].x * w - cx, lm[i].y * h - cy);
    rad /= s.ring.length;
    if (rad < 2) continue;
    const yTop = lm[s.top].y * h + 1;
    const yBot = lm[s.bottom].y * h - 1;
    const R = Math.ceil(rad);
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        const d = Math.hypot(dx, dy) / rad;
        if (d < 0.4 || d > 0.9) continue;
        const x = Math.round(cx + dx), y = Math.round(cy + dy);
        if (x < 0 || y < 0 || x >= w || y >= h || y < yTop || y > yBot) continue;
        const o = (y * w + x) * 4;
        const pr = data[o], pg = data[o + 1], pb = data[o + 2];
        const lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
        if (lum < 25 || lum > 230) continue;
        r += pr; g += pg; b += pb; n++;
      }
    }
  }
  if (n < 12) return null;
  r /= n; g /= n; b /= n;

  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const v = max / 255;
  const s = max === 0 ? 0 : (max - min) / max;
  let hue = 0;
  if (max !== min) {
    if (max === r) hue = ((g - b) / (max - min)) % 6;
    else if (max === g) hue = (b - r) / (max - min) + 2;
    else hue = (r - g) / (max - min) + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const hex = '#' + [r, g, b].map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');

  let name: string;
  if (v < 0.22) name = 'Тёмно-карие';
  else if (s < 0.12) name = 'Серые';
  else if (hue >= 170 && hue < 260) name = s < 0.25 ? 'Серо-голубые' : 'Голубые';
  else if (hue >= 75 && hue < 170) name = 'Зелёные';
  else if (hue >= 45 && hue < 75) name = 'Ореховые';
  else name = v < 0.38 ? 'Тёмно-карие' : 'Карие';
  return { name, hex };
}

/** Девять строк из analyzeFace плюс три новых. */
export function buildRateRows(m: Metrics, lm: Point[], aspect: number, img: ImageData | null): RateResult {
  const ar = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const fromAnalyzer = (key: MetricKey & RowKey): RateRow => {
    const r = m.results[key];
    return {
      key,
      ...NAMES[key],
      rating: verdictFor(r),
      measurement: formatValue(key, r.value),
      ideal: formatNorm(key),
      severity: r.severity,
      points: r.points,
    };
  };
  const { lowerThird, palpebral } = measureExtras(lm, ar);
  const eyeColor = img ? detectEyeColor(img, lm) : null;

  const rows: RateRow[] = ROW_ORDER.map((key) => {
    if (key === 'lowerThird' || key === 'palpebral') return rateExtra(key, key === 'lowerThird' ? lowerThird : palpebral);
    if (key === 'eyeColor')
      return {
        key,
        ...NAMES[key],
        rating: eyeColor ? eyeColor.name : 'Не удалось определить',
        measurement: eyeColor ? eyeColor.hex.toUpperCase() : '—',
        ideal: '—',
        severity: null,
        points: null,
      };
    return fromAnalyzer(key);
  });
  return { rows, lowerThird, palpebral, eyeColor };
}

// Шкала очков та же, что в анализаторе: +2 … −3 за строку.
const MAX_P = SEVERITIES[0].points;
const MIN_P = SEVERITIES[SEVERITIES.length - 1].points;

export type RateTotal = { points: number; maxPoints: number; overall: number; score10: number; tier: Tier; count: number };

/** Итог по включённым строкам. Справочные строки (цвет глаз) не считаются. */
export function totalFor(rows: RateRow[], enabled: Set<RowKey>): RateTotal | null {
  const rated = rows.filter((r) => enabled.has(r.key) && r.points !== null);
  if (!rated.length) return null;
  const n = rated.length;
  const points = rated.reduce((s, r) => s + (r.points as number), 0);
  const overall = Math.max(0, Math.min(1, (points - MIN_P * n) / ((MAX_P - MIN_P) * n)));
  return { points, maxPoints: MAX_P * n, overall, score10: overall * 10, tier: tierFor(overall), count: n };
}


/**
 * Цвета линий — как на схеме разметки. По ним же красятся значки в таблице,
 * так что легенда не нужна отдельно.
 */
export const LINE_COLORS = {
  tilt: '#ed1c24',
  midface: '#8b0d1a',
  chinPhiltrum: '#22b14c',
  upperThird: '#a349a4',
  lips: '#00a2e8',
  esr: '#ff7f27',
  eyeMouth: '#b97a57',
  bigonialW2: '#ffc90e',
  bigonialW1: '#111111',
  palpebral: '#c8bfe7',
  mouthNose: '#3f48cc',
  lowerThird: '#a0a0a0',
} as const;

/** Значки строк таблицы: у ширины челюсти две линии — w1 и w2. */
export const ROW_SWATCH: Partial<Record<RowKey, string[]>> = {
  midface: [LINE_COLORS.midface],
  fwhr: [LINE_COLORS.midface],
  chinPhiltrum: [LINE_COLORS.chinPhiltrum],
  tilt: [LINE_COLORS.tilt],
  mouthNose: [LINE_COLORS.mouthNose],
  bigonial: [LINE_COLORS.bigonialW1, LINE_COLORS.bigonialW2],
  lips: [LINE_COLORS.lips],
  esr: [LINE_COLORS.esr],
  eyeMouth: [LINE_COLORS.eyeMouth],
  lowerThird: [LINE_COLORS.lowerThird],
  palpebral: [LINE_COLORS.palpebral],
};

/**
 * Разметка по схеме: только линии, без сетки точек. Каждая линия — замер
 * из таблицы.
 */
export function drawRateOverlay(ctx: CanvasRenderingContext2D, lm: Point[], w: number, h: number) {
  const scale = Math.max(w, h) / 720;
  const lw = (k: number) => Math.max(1.5, k * scale);
  const p = (i: number) => ({ x: lm[i].x * w, y: lm[i].y * h });
  type P = { x: number; y: number };
  const stroke = (color: string, width: number, ...segs: Array<[P, P]>) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw(width);
    ctx.beginPath();
    for (const [a, b] of segs) {
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.stroke();
  };
  const hline = (y: number, x1: number, x2: number): [P, P] => [{ x: x1, y }, { x: x2, y }];

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = 'rgba(0,0,0,0.35)';
  ctx.shadowBlur = 2 * scale;

  const rZ = p(IDX.rZyg), lZ = p(IDX.lZyg);
  const [zL, zR] = rZ.x < lZ.x ? [rZ, lZ] : [lZ, rZ];
  const mid2 = (a: P, b: P) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const irisOk = lm.length > IDX.lIris;
  const pupils = {
    r: irisOk ? p(IDX.rIris) : mid2(p(IDX.rOuter), p(IDX.rInner)),
    l: irisOk ? p(IDX.lIris) : mid2(p(IDX.lOuter), p(IDX.lInner)),
  };
  const lidY = (p(IDX.rLidTop).y + p(IDX.lLidTop).y) / 2;
  const lipTop = p(IDX.upperLipOuter);
  const sn = p(IDX.subnasale);
  const chin = p(IDX.chin);
  const glab = p(IDX.glabella);
  const top = p(IDX.foreheadTop);
  const ui = p(IDX.upperLipInner), li = p(IDX.lowerLipInner), lo = p(IDX.lowerLipOuter);
  const bowY = (p(IDX.rBowPeak).y + p(IDX.lBowPeak).y) / 2;
  const mouthC = mid2(ui, li);
  const rA = p(IDX.rAla), lA = p(IDX.lAla);
  const [aL, aR] = rA.x < lA.x ? [rA, lA] : [lA, rA];
  const rM = p(IDX.mouthR), lM = p(IDX.mouthL);
  const [mL, mR] = rM.x < lM.x ? [rM, lM] : [lM, rM];

  // Нижняя треть — серая рамка от крыльев носа до подбородка.
  stroke(LINE_COLORS.lowerThird, 2.6,
    hline(sn.y, aL.x, aR.x), hline(chin.y, aL.x, aR.x),
    [{ x: aL.x, y: sn.y }, { x: aL.x, y: chin.y }], [{ x: aR.x, y: sn.y }, { x: aR.x, y: chin.y }]);

  // Средняя зона — тёмно-красная рамка: ширина скул, от век до верхней губы.
  stroke(LINE_COLORS.midface, 3,
    hline(lidY, zL.x, zR.x), hline(lipTop.y, zL.x, zR.x),
    [{ x: zL.x, y: lidY }, { x: zL.x, y: lipTop.y }], [{ x: zR.x, y: lidY }, { x: zR.x, y: lipTop.y }]);

  // Верхняя треть — фиолетовая вертикаль от лба до глабеллы и линия бровей.
  stroke(LINE_COLORS.upperThird, 3, [top, glab], hline(glab.y, zL.x, zR.x));

  // Ширина челюсти: w1 — по скулам (чёрная), w2 — по углам челюсти (жёлтая).
  stroke(LINE_COLORS.bigonialW1, 3, [rZ, lZ]);
  stroke(LINE_COLORS.bigonialW2, 3, [p(IDX.rGonion), p(IDX.lGonion)]);

  // Глаза — рот: от зрачков к центру рта.
  stroke(LINE_COLORS.eyeMouth, 2.4, [pupils.r, mouthC], [pupils.l, mouthC]);

  // Межглазное — от зрачка до зрачка.
  stroke(LINE_COLORS.esr, 2.6, [pupils.r, pupils.l]);

  // Рот / нос — ширина крыльев носа и ширина рта.
  stroke(LINE_COLORS.mouthNose, 3, [aL, aR], [mL, mR]);

  // Фильтрум и подбородок — зелёная вертикаль по середине.
  stroke(LINE_COLORS.chinPhiltrum, 3, [sn, { x: sn.x, y: bowY }], [lo, chin]);

  // Губы — голубая вертикаль с засечками: лук Купидона, смыкание, низ губы.
  const t = 7 * scale;
  stroke(LINE_COLORS.lips, 2.6,
    [{ x: mouthC.x, y: bowY }, { x: mouthC.x, y: lo.y }],
    hline(bowY, mouthC.x - t, mouthC.x + t), hline(mouthC.y, mouthC.x - t, mouthC.x + t), hline(lo.y, mouthC.x - t, mouthC.x + t));

  // Глазная щель — раскрытие век.
  stroke(LINE_COLORS.palpebral, 2.4,
    [p(IDX.rLidTop), p(EXTRA_IDX.rLidBottom)], [p(IDX.lLidTop), p(EXTRA_IDX.lLidBottom)]);

  // Наклон глаз — от внутреннего угла к внешнему.
  stroke(LINE_COLORS.tilt, 3, [p(IDX.rInner), p(IDX.rOuter)], [p(IDX.lInner), p(IDX.lOuter)]);

  ctx.restore();
}
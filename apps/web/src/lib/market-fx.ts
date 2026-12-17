// Daily market exchange rates over a date range, the reference line of the
// product page's "Tipo de cambio" card. Two free, no-auth sources: the ECB
// reference rates (via Frankfurter) for pairs between the ~30 currencies the
// ECB publishes, which exclude CLP, and the Banco Central de Chile "dólar /
// euro observado" (via mindicador.cl) for USD and EUR against CLP. A pair
// neither covers has no market line.

const FRANKFURTER_BASE = "https://api.frankfurter.dev/v1";
const MINDICADOR_BASE = "https://mindicador.cl/api";
/** mindicador's series name for each currency it quotes in CLP. */
const MINDICADOR_SERIES: Record<string, string> = { USD: "dolar", EUR: "euro" };
const CACHE_MS = 6 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 200;
const TIMEOUT_MS = 8000;

/** One published day: `rate` is `quote` units per one `base` unit. */
export interface MarketFxPoint {
  date: string;
  rate: number;
}

export interface MarketFxSeries {
  /** Spanish label of where the rates come from, shown in the UI. */
  source: string;
  points: MarketFxPoint[];
}

const cache = new Map<string, { at: number; value: MarketFxSeries | null }>();

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`market FX source answered ${res.status}`);
  return res.json();
}

async function fetchFrankfurter(
  base: string,
  quote: string,
  from: string,
  to: string
): Promise<MarketFxPoint[]> {
  const url = `${FRANKFURTER_BASE}/${from}..${to}?base=${base}&symbols=${quote}`;
  const data = (await fetchJson(url)) as {
    rates?: Record<string, Record<string, number>>;
  };
  return Object.entries(data.rates ?? {})
    .map(([date, row]) => ({ date, rate: Number(row[quote]) }))
    .filter((p) => p.rate > 0);
}

/** CLP per one unit of `currency`, every published day of the range. */
async function fetchMindicador(
  currency: string,
  from: string,
  to: string
): Promise<MarketFxPoint[]> {
  const series = MINDICADOR_SERIES[currency];
  const points: MarketFxPoint[] = [];
  for (let year = Number(from.slice(0, 4)); year <= Number(to.slice(0, 4)); year++) {
    const data = (await fetchJson(`${MINDICADOR_BASE}/${series}/${year}`)) as {
      serie?: { fecha: string; valor: number }[];
    };
    for (const row of data.serie ?? []) {
      // `fecha` is the Santiago day at its UTC offset ("…T03:00:00.000Z").
      const date = row.fecha.slice(0, 10);
      if (date >= from && date <= to && row.valor > 0) {
        points.push({ date, rate: row.valor });
      }
    }
  }
  return points;
}

async function loadSeries(
  base: string,
  quote: string,
  from: string,
  to: string
): Promise<MarketFxSeries | null> {
  if (quote === "CLP" && base in MINDICADOR_SERIES) {
    return { source: "Banco Central de Chile", points: await fetchMindicador(base, from, to) };
  }
  if (base === "CLP" && quote in MINDICADOR_SERIES) {
    const points = await fetchMindicador(quote, from, to);
    return {
      source: "Banco Central de Chile",
      points: points.map((p) => ({ date: p.date, rate: 1 / p.rate })),
    };
  }
  if (base === "CLP" || quote === "CLP") return null;
  try {
    return { source: "Banco Central Europeo", points: await fetchFrankfurter(base, quote, from, to) };
  } catch (error) {
    // Frankfurter answers 404 for a currency the ECB doesn't publish.
    if (error instanceof Error && error.message.endsWith("404")) return null;
    throw error;
  }
}

/** The pair's published daily rates within [from, to], oldest first; null
 *  when no source covers the pair. Throws when a source fails. */
export async function getMarketFxSeries(
  base: string,
  quote: string,
  from: string,
  to: string
): Promise<MarketFxSeries | null> {
  const key = `${base}/${quote}/${from}/${to}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = await loadSeries(base, quote, from, to);
  value?.points.sort((a, b) => a.date.localeCompare(b.date));
  for (const [k, entry] of cache) {
    if (Date.now() - entry.at >= CACHE_MS) cache.delete(k);
  }
  // A Map iterates in insertion order, so the first key is the oldest.
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  cache.set(key, { at: Date.now(), value });
  return value;
}

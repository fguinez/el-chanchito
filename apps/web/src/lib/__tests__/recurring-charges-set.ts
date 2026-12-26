// Seeded generator of INVENTED charge histories, used to measure the precision and recall of the
// recurring charge detector. Written blind: whoever wrote it had not seen the detector.
// Every merchant, person, amount and reference here is made up.
import type { ChargeRow } from "@/lib/recurring-charges";

export const TODAY = "2026-06-18";
const START = "2025-03-15";

export interface History {
  kind: string;
  rows: ChargeRow[];
  expected: string[][];
  missing: boolean;
}

// ---------- random and dates ----------

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const int = (r: Rng, min: number, max: number) => min + Math.floor(r() * (max - min + 1));
const between = (r: Rng, min: number, max: number) => min + r() * (max - min);
const pick = <T>(r: Rng, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T;
const chance = (r: Rng, p: number) => r() < p;

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (date: string, days: number) => iso(Date.parse(date) + days * DAY_MS);
const daysApart = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY_MS);
const monthOf = (date: string) => Number(date.slice(5, 7));

/** The given day of the month `back` months before June 2026, or that month's last day. */
function dayInMonth(back: number, day: number): string {
  const last = new Date(Date.UTC(2026, 6 - back, 0)).getUTCDate();
  return iso(Date.UTC(2026, 5 - back, Math.min(day, last)));
}

const HOLIDAYS = new Set([
  "2025-04-18", "2025-05-01", "2025-05-21", "2025-06-20", "2025-07-16", "2025-08-15", "2025-09-18",
  "2025-09-19", "2025-10-31", "2025-12-08", "2025-12-25", "2026-01-01", "2026-04-03", "2026-05-01",
  "2026-05-21",
]);

function nextBusinessDay(date: string): string {
  let d = date;
  while ([0, 6].includes(new Date(d).getUTCDay()) || HOLIDAYS.has(d)) d = addDays(d, 1);
  return d;
}

interface Plan {
  days?: [number, number]; // range the billing day is drawn from
  late?: [number, number]; // days between the billing day and the posting
  min?: number; // fewest charges
  max?: number;
  ended?: number; // months since the last charge, for cancelled series
  business?: boolean; // posts on business days only
}

/** Posting dates of a monthly charge, oldest first; the last one is the latest already due. */
function monthly(r: Rng, plan: Plan = {}): string[] {
  const { days = [1, 28], late = [0, 0], ended = 0, business = false } = plan;
  const day = int(r, days[0], days[1]);
  // A charge due around TODAY may not have posted yet, so it cannot be one of the three needed.
  const mayBeLate = day <= 18 && day + late[1] + (business ? 4 : 0) >= 18;
  const min = Math.max(plan.min ?? 3, mayBeLate ? 4 : 3);
  const max = Math.min(plan.max ?? 15, 15 - ended);
  const n = Math.min(max, chance(r, 0.35) ? int(r, min, Math.max(min, 5)) : int(r, Math.max(min, 6), Math.max(min, 6, max)));
  const lastBack = (day <= 18 ? 0 : 1) + ended;
  return Array.from({ length: n }, (_, i) => {
    const posted = addDays(dayInMonth(lastBack + n - 1 - i, day), int(r, late[0], late[1]));
    return business ? nextBusinessDay(posted) : posted;
  });
}

/** Dates every min to max days up to about TODAY. */
function every(r: Rng, min: number, max: number, count: number): string[] {
  const dates = [addDays(TODAY, -int(r, 0, Math.min(max, 20)))];
  while (dates.length < count) dates.unshift(addDays(dates[0] as string, -int(r, min, max)));
  return dates.filter((d) => d >= START);
}

/** Like `every`, redrawn until at least 40% of the gaps are clearly not a month. */
function habit(r: Rng, min: number, max: number, count: number): string[] {
  for (;;) {
    const dates = every(r, min, max, count);
    const gaps = dates.slice(1).map((d, i) => daysApart(dates[i] as string, d));
    if (gaps.filter((g) => g < 25 || g > 36).length >= gaps.length * 0.4) return dates;
  }
}

// ---------- names, texts and amounts ----------

const PLANS = ["PELIKORA", "MUSIRANDA", "NUBETECA", "LEELUMA", "ZUMBAFIT CLUB", "JUEGOTRON PLUS", "DIARIO EL QUILTRO", "YOGALUN", "CURSALIA", "PODCASTERIA"];
const BILLS = ["FIBRAQUEN HOGAR", "MOVILUMA PLAN", "SEGUROS TRALMA", "COLEGIO LOS PEUMITOS", "ALARMAS VIGILUN", "ISAPRENDA SALUD"];
const UTILITIES = ["ELECTRICA QUILMO", "GAS TRILAHUE", "AGUAS DE RALUNCO"];
const DOLLAR_SERVICES = ["CLOUDERINO", "PIXELOOM", "BOTSMITHY PRO", "NOTEZILLA APP", "HOSTINERO", "STREAMBERRY"];
const STORES = ["TIENDAS PALTAMAR", "MULTITIENDA RIPIO", "HOGAR Y CLAVO", "ELECTROCHUCAO", "MODA LLEUQUE"];
const SUPERS = ["SUPER EL BOLDO", "SUPERMERCADO LA MARRAQUETA", "MERCADITO ÑUBLENSE", "HIPER COIGUE"];
const GATEWAYS = ["WEBPAY", "MERCADO PAGO", "FLOW", "PAYU", "PAYPAL", "KHIPU", "TRANSBANK WEBPAY PLUS"];
const PEOPLE = ["TADEA QUILPUERO", "OLMO TRICAHUE", "BRISELDA LUMACO", "NICANOR PEHUENTE", "ZUNILDA CORRAL M"];
const CITIES = ["SANTIAGO", "PROVIDENCIA", "LAS CONDES", "NUNOA", "VINA DEL MAR", "SANTIAGO CL", ""];
const MONTHS = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];
const PRICES = [2990, 3990, 4990, 6490, 7990, 9990, 12990, 14990, 19990, 24990, 32990];
const DOLLAR_PRICES = [2.99, 5, 9.99, 11.99, 15, 20, 23.8, 49];

/** A bank text with one of the usual wrappings, fixed for the whole history. */
const bankText = (r: Rng, name: string) =>
  pick(r, [name, `COMPRA ${name}`, `${name} SANTIAGO CL`, `CARGO AUTOMATICO ${name}`, `PAC ${name}`, `Compra Internet ${name}`]);

const endIn90 = (x: number) => Math.round(x / 100) * 100 - 10;
const spend = (r: Rng, min: number, max: number) => Math.round(between(r, min, max) / 10) * 10;
const cents = (x: number) => Math.round(x * 100) / 100;

/** A one-off amount that cannot be mistaken for the plan price. */
function spendAwayFrom(r: Rng, price: number, min: number, max: number): number {
  for (;;) {
    const x = spend(r, min, max);
    if (Math.abs(x - price) > price * 0.12) return x;
  }
}

/** Pesos per dollar for each date, as a slow random walk. */
function rates(r: Rng, dates: string[]): number[] {
  let rate = between(r, 900, 970);
  return dates.map(() => (rate = Math.min(1010, Math.max(860, rate * between(r, 0.965, 1.035)))));
}

// ---------- one history being built ----------

type Extra = Partial<Pick<ChargeRow, "productId" | "currency" | "originalAmount" | "originalCurrency" | "arrivalOnly">>;

class Builder {
  rows: ChargeRow[] = [];
  expected: string[][] = [];
  missing = false;
  constructor(private nextId: () => string) {}

  /** Adds a movement; `charge` is positive for money out. Dates out of range have not happened: null. */
  add(date: string, charge: number, text: string, extra: Extra = {}): ChargeRow | null {
    if (date < START || date > TODAY) return null;
    const row: ChargeRow = {
      id: this.nextId(), description: text, label: text, productId: "card", currency: "CLP", amount: -charge, date,
      originalAmount: null, originalCurrency: null, scraped: true, arrivalOnly: false, ...extra,
    };
    this.rows.push(row);
    return row;
  }

  /** Marks these movements as a running monthly series. */
  expect(rows: (ChargeRow | null)[]): void {
    const real = rows.filter((x): x is ChargeRow => x !== null).sort((a, b) => a.date.localeCompare(b.date));
    if (real.filter((x) => x.date < TODAY).length < 3) throw new Error("a series needs 3 charges before TODAY");
    this.expected.push(real.map((x) => x.id));
  }

  /** One expected series: a charge per date. */
  series(dates: string[], amount: (i: number, date: string) => number, text: string, extra: Extra = {}): void {
    this.expect(dates.map((d, i) => this.add(d, amount(i, d), text, extra)));
  }

  /** Movements nobody would call a running monthly charge: one per date. */
  spree(dates: string[], amount: () => number, text: string, extra: Extra = {}): void {
    for (const d of dates) this.add(d, amount(), text, extra);
  }
}

type Kind = (h: Builder, r: Rng) => void;

/** One expected series at one price, and what it was made of. */
function steady(h: Builder, r: Rng, dates: string[], names = PLANS) {
  const price = pick(r, PRICES);
  const text = bankText(r, pick(r, names));
  h.series(dates, () => price, text);
  return { price, text };
}

/** A plan and unrelated purchases under exactly the same text. */
function mixed(h: Builder, r: Rng, names: string[], others: string[], max: number): void {
  const price = pick(r, PRICES);
  const text = pick(r, names);
  h.series(monthly(r, { late: [0, 1], min: 4 }), () => price, text);
  h.spree(others, () => spendAwayFrom(r, price, 1500, max), text);
}

/** A dollar service billed in pesos at each month's rate. */
function dollarPlan(h: Builder, r: Rng, withOriginal: boolean): void {
  const usd = pick(r, DOLLAR_PRICES);
  const dates = monthly(r, { late: [0, 2] });
  const rate = rates(r, dates);
  const extra = withOriginal ? { originalAmount: -usd, originalCurrency: "USD" } : {};
  h.series(dates, (i) => Math.round(usd * (rate[i] as number)), bankText(r, pick(r, DOLLAR_SERVICES)), extra);
}

// ---------- recurring kinds ----------

const RECURRING: Record<string, Kind> = {
  // Same price, same day, at most two days late.
  fixed_plan: (h, r) => void steady(h, r, monthly(r, { late: [0, 2] })),
  // Posts anywhere from one day early to four days late.
  posting_jitter: (h, r) => void steady(h, r, monthly(r, { late: [-1, 4] }), [...PLANS, ...BILLS]),
  // Automatic bill that moves to the next business day on weekends and holidays.
  business_days: (h, r) => {
    const price = spend(r, 15000, 90000);
    h.series(monthly(r, { business: true }), () => price, `PAC ${pick(r, BILLS)}`);
  },
  // Billed on the 29th to 31st: the last day of short months, sometimes posted on the 1st or 2nd.
  month_end: (h, r) => void steady(h, r, monthly(r, { days: [29, 31], late: [0, pick(r, [0, 2])] })),
  // One or two rises of about 5% to 14%.
  small_price_rises: (h, r) => {
    const dates = monthly(r, { late: [0, 1], min: 5 });
    const first = int(r, 2, dates.length - 1);
    const second = chance(r, 0.5) ? first + int(r, 2, 6) : 99;
    const p0 = pick(r, PRICES.slice(3));
    const p1 = endIn90(p0 * between(r, 1.05, 1.14));
    const p2 = endIn90(p1 * between(r, 1.05, 1.14));
    h.series(dates, (i) => (i < first ? p0 : i < second ? p1 : p2), bankText(r, pick(r, PLANS)));
  },
  // One rise of 25% to 70%, with at least two charges at each price.
  big_price_rise: (h, r) => {
    const dates = monthly(r, { late: [0, 1], min: 5 });
    const at = int(r, 2, dates.length - 3);
    const p0 = pick(r, PRICES);
    const p1 = endIn90(p0 * between(r, 1.25, 1.7));
    h.series(dates, (i) => (i < at ? p0 : p1), bankText(r, pick(r, PLANS)));
  },
  // One to three promo months, then the full price.
  promo_months: (h, r) => {
    const dates = monthly(r, { late: [0, 1], min: 5 });
    const months = int(r, 1, Math.min(3, dates.length - 3));
    const price = pick(r, PRICES.slice(3));
    const promo = pick(r, [990, 1000, endIn90(price / 2), endIn90(price * 0.7)]);
    h.series(dates, (i) => (i < months ? promo : price), bankText(r, pick(r, [...PLANS, "FIBRAQUEN HOGAR"])));
  },
  // One month in the middle never charged.
  skipped_month: (h, r) => {
    const dates = monthly(r, { late: [0, 2], min: 5 });
    dates.splice(int(r, 1, dates.length - 3), 1);
    steady(h, r, dates);
  },
  // Billed twice in one month; the duplicate is not part of the series, and is sometimes refunded.
  double_billed: (h, r) => {
    const dates = monthly(r, { late: [0, 1], min: 4 });
    const { price, text } = steady(h, r, dates);
    const extra = addDays(dates[int(r, 1, dates.length - 2)] as string, int(r, 1, 4));
    h.add(extra, price, text);
    if (chance(r, 0.4)) h.add(addDays(extra, int(r, 2, 6)), -price, text);
  },
  // Metered utility with a winter or summer peak.
  seasonal_utility: (h, r) => {
    const name = pick(r, UTILITIES);
    const base = between(r, 18000, 60000);
    const peak = name.startsWith("AGUAS") ? 1 : 7;
    const swing = between(r, 0.2, 0.5);
    const amount = (_: number, d: string) =>
      Math.round(base * (1 + swing * Math.cos(((monthOf(d) - peak) * Math.PI) / 6)) * between(r, 0.92, 1.08));
    h.series(monthly(r, { late: [0, 3] }), amount, bankText(r, name));
  },
  // Building expenses paid by hand, up to eight days after the due day.
  hand_paid_bill: (h, r) => {
    const base = between(r, 60000, 160000);
    h.series(monthly(r, { days: [3, 10], late: [0, 8] }), () => Math.round(base * between(r, 0.88, 1.12)),
      pick(r, ["GASTOS COMUNES EDIFICIO ALERZAL", "PAGO CUENTA COMUNIDAD QUILLAYAL"]));
  },
  // Rent or a dividend fixed in UF: slightly different pesos every month.
  uf_indexed: (h, r) => {
    const uf = pick(r, [9.5, 12, 14.5, 18, 1.2, 0.85]);
    const amount = (_: number, d: string) => Math.round(uf * 38800 * (1 + 0.0027 * (daysApart(START, d) / 30)));
    h.series(monthly(r, { days: [1, 10], late: [0, 2] }), amount, uf > 5 ? pick(r, ["ARRIENDO PROPIEDADES MALLINCO", "DIVIDENDO HIPOTECARIO"]) : "PAC SEGUROS TRALMA");
  },
  // Dollar service billed in pesos; the bank gives the dollar amount.
  dollar_plan_with_original: (h, r) => dollarPlan(h, r, true),
  // Dollar service billed in pesos, without the dollar amount.
  dollar_plan_without_original: (h, r) => dollarPlan(h, r, false),
  // Plan charged to a dollar product, sometimes with one small rise.
  dollar_product: (h, r) => {
    const usd = pick(r, DOLLAR_PRICES);
    const rise = chance(r, 0.4) ? int(r, 2, 8) : 99;
    h.series(monthly(r, { late: [0, 2] }), (i) => (i < rise ? usd : cents(usd * 1.1)), `${pick(r, DOLLAR_SERVICES)} US`, { currency: "USD", productId: "card2" });
  },
  // Two plans at the same merchant, each with its own price and day.
  two_plans: (h, r) => {
    const cheap = pick(r, PRICES.slice(0, 5));
    const costly = pick(r, PRICES.slice(6));
    const text = bankText(r, pick(r, ["NUBETECA", "MOVILUMA PLAN", "TIENDAPP SUSCRIPCIONES"]));
    h.series(monthly(r, { late: [0, 1] }), () => cheap, text);
    h.series(monthly(r, { late: [0, 1] }), () => costly, text);
  },
  // The same plan paid on two products: one series on each.
  same_plan_two_products: (h, r) => {
    const { price, text } = steady(h, r, monthly(r, { days: [1, 10], late: [0, 1] }));
    h.series(monthly(r, { days: [16, 27], late: [0, 1] }), () => price, text, { productId: "card2" });
  },
  // A plan mixed with one-off purchases at the same merchant.
  plan_and_one_offs: (h, r) => mixed(h, r, ["TIENDAPP", "JUEGOTRON PLUS", "NUBETECA", "MASCOTERIA PUDU"], every(r, 8, 70, int(r, 3, 9)), 45000),
  // A plan hidden among unrelated purchases under a payment gateway's name.
  plan_behind_gateway: (h, r) => mixed(h, r, GATEWAYS, every(r, 3, 35, int(r, 6, 22)), 120000),
  // The text changes every month: references, dates, month names, invoice numbers, cities.
  changing_text: (h, r) => {
    const name = pick(r, [...PLANS, ...BILLS]);
    const price = pick(r, PRICES);
    const invoice = int(r, 100000, 800000);
    const text = pick(r, [
      () => `${name} ${int(r, 100000, 999999)}`,
      (d: string) => `${name} ${d.slice(8)}/${d.slice(5, 7)}`,
      (d: string) => `${name} ${MONTHS[monthOf(d) - 1]} ${d.slice(0, 4)}`,
      (_: string, i: number) => `${name} FACTURA ${invoice + i * 137}`,
      () => `${name}*${Math.floor(between(r, 60466176, 2176782335)).toString(36).toUpperCase()}`,
      () => `${name} ${pick(r, CITIES)}`.trim(),
    ]);
    h.expect(monthly(r, { late: [0, 2] }).map((d, i) => h.add(d, price, text(d, i))));
  },
  // Charged every 30 days, so the day of the month drifts back.
  thirty_day_cycle: (h, r) => {
    const n = chance(r, 0.35) ? int(r, 4, 5) : int(r, 6, 15);
    const last = addDays(TODAY, -int(r, 0, 28));
    steady(h, r, Array.from({ length: n }, (_, i) => addDays(last, -30 * (n - 1 - i))));
  },
  // One month refunded in full; the plan goes on.
  refunded_month: (h, r) => {
    const dates = monthly(r, { late: [0, 1], min: 5 });
    const { price, text } = steady(h, r, dates);
    h.add(addDays(dates[int(r, 0, dates.length - 2)] as string, int(r, 1, 12)), -price, text);
  },
  // This month's charge has arrived but is still pending: it proves the arrival, not a series row yet.
  pending_latest: (h, r) => {
    const dates = monthly(r, { days: [4, 16], min: 4 });
    const { price, text } = steady(h, r, dates.slice(0, -1));
    h.add(dates.at(-1) as string, price, text, { arrivalOnly: true });
  },
  // Due between the 1st and the 10th of June, and it never came.
  missing_this_month: (h, r) => {
    const price = pick(r, PRICES);
    const varies = chance(r, 0.3);
    const dates = monthly(r, { days: [1, 10], late: [0, pick(r, [0, 2])], min: 4 });
    h.series(dates.slice(0, -1), () => (varies ? Math.round(price * between(r, 0.9, 1.1)) : price), bankText(r, pick(r, varies ? BILLS : PLANS)));
    h.missing = true;
  },
};

// ---------- traps ----------

const TRAPS: Record<string, Kind> = {
  // Groceries every six to eight days, on nearly the same weekday.
  weekly_supermarket: (h, r) =>
    h.spree(every(r, 6, 8, int(r, 8, 45)), () => spend(r, 25000, 95000), pick(r, SUPERS)),
  // Groceries every two weeks, for similar amounts.
  biweekly_supermarket: (h, r) => {
    const text = pick(r, SUPERS);
    const base = between(r, 50000, 140000);
    h.spree(every(r, 13, 16, int(r, 6, 24)), () => spend(r, base * 0.85, base * 1.15), text);
  },
  // Haircuts at one price, whenever hair needs it.
  haircuts: (h, r) => {
    const price = pick(r, [8000, 12000, 15000, 18000]);
    h.spree(habit(r, 17, 58, int(r, 4, 10)), () => price + (chance(r, 0.2) ? 2000 : 0), "BARBERIA DON COLIHUE");
  },
  // The vet: irregular visits, some at the consultation price.
  vet: (h, r) =>
    h.spree(habit(r, 12, 95, int(r, 4, 8)), () => chance(r, 0.4) ? 25000 : spend(r, 12000, 140000), "VETERINARIA PATITA AUSTRAL"),
  // Pharmacy runs of any size.
  pharmacy: (h, r) =>
    h.spree(habit(r, 5, 48, int(r, 5, 16)), () => spend(r, 3000, 48000), pick(r, ["FARMACIA BOLDINA", "FARMACIA BOLDINA PROVIDENCIA"])),
  // Fuel, often the same round amount.
  fuel: (h, r) =>
    h.spree(habit(r, 7, 24, int(r, 8, 26)), () => chance(r, 0.5) ? pick(r, [20000, 30000]) : spend(r, 15000, 60000), "ESTACION DE SERVICIO PETROLUN"),
  // Food delivery in bursts.
  delivery: (h, r) =>
    h.spree(every(r, 1, 21, int(r, 8, 40)), () => spend(r, 6000, 32000), pick(r, ["PEDILUN", "PEDILUN*COMIDA"])),
  // One purchase in each calendar month for a similar amount, on any day.
  similar_monthly_shopping: (h, r) => {
    const base = between(r, 20000, 70000);
    const text = pick(r, [...STORES, ...SUPERS]);
    for (let back = int(r, 5, 13); back >= 0; back--) {
      h.add(dayInMonth(back, int(r, 1, back === 0 ? 18 : 30)), spend(r, base * 0.7, base * 1.3), text);
    }
  },
  // A gateway shared by many merchants, with no plan behind it.
  shared_gateway: (h, r) =>
    h.spree(every(r, 1, 26, int(r, 8, 40)), () => spend(r, 2000, 180000), pick(r, GATEWAYS)),
  // An instalment purchase that says so, in one of several ways.
  marked_instalments: (h, r) => {
    const total = pick(r, [6, 10, 12, 18, 24]);
    const two = (n: number) => String(n).padStart(2, "0");
    const mark = pick(r, [
      (i: number) => `CUOTA ${two(i)}/${two(total)}`,
      (i: number) => `CUOTA ${i} DE ${total}`,
      (i: number) => `${two(i)}/${two(total)}`,
      (i: number) => `C.${i}/${total}`,
      (i: number) => `(${i} de ${total} cuotas)`,
      () => `${total} CUOTAS SIN INTERES`,
    ]);
    const name = pick(r, STORES);
    const amount = int(r, 9000, 85000);
    monthly(r, { max: total }).forEach((d, i) => h.add(d, amount, `${name} ${mark(i + 1)}`));
  },
  // Instalments with no mark at all: finished, or running next to ordinary purchases at the store.
  unmarked_instalments: (h, r) => {
    const text = pick(r, STORES);
    const amount = int(r, 9000, 85000);
    const ended = chance(r, 0.5) ? int(r, 3, 7) : 0;
    const dates = monthly(r, { max: pick(r, [3, 6, 6, 12]), ended });
    dates.forEach((d, i) => h.add(d, amount + (i === 0 ? int(r, 0, 5) : 0), text));
    if (!ended) h.spree(every(r, 15, 80, int(r, 2, 5)), () => spendAwayFrom(r, amount, 8000, 110000), text);
  },
  // Transfers to a person: any day, often round amounts.
  transfers_to_people: (h, r) => {
    const text = `${pick(r, ["TRANSFERENCIA A", "TRASPASO A", "TEF A"])} ${pick(r, PEOPLE)}`;
    h.spree(habit(r, 2, 65, int(r, 4, 16)), () => chance(r, 0.6) ? pick(r, [5000, 10000, 20000, 50000]) : spend(r, 3000, 90000), text);
  },
  // Cash withdrawals of round amounts.
  cash_withdrawals: (h, r) => {
    const text = pick(r, ["GIRO CAJERO AUTOMATICO", "GIRO EN CAJERO", "RETIRO EFECTIVO ATM"]);
    h.spree(habit(r, 3, 45, int(r, 5, 20)), () => pick(r, [20000, 40000, 50000, 100000]), text);
  },
  // Paying the credit card each month: the purchases are already counted on the card.
  card_payments: (h, r) => {
    const text = pick(r, ["PAGO TARJETA DE CREDITO", "PAGO TARJETA CREDITO NACIONAL", "PAGO TC INTERNET"]);
    h.spree(monthly(r, { days: [3, 12], late: [0, 5] }), () => spend(r, 90000, 1300000), text);
  },
  // A bill every two months.
  bimonthly_bill: (h, r) => {
    const base = between(r, 15000, 60000);
    const day = int(r, 1, 28);
    const lastBack = int(r, day <= 18 ? 0 : 1, 1);
    const text = bankText(r, pick(r, ["ASEO DOMICILIARIO", "REVISTA CHUCAO", ...UTILITIES]));
    for (let back = lastBack + 2 * int(r, 3, 6); back >= lastBack; back -= 2) h.add(dayInMonth(back, day), Math.round(base * between(r, 0.95, 1.05)), text);
  },
  // The same charge every three months.
  quarterly_charge: (h, r) => {
    const price = pick(r, PRICES.slice(5));
    const day = int(r, 1, 28);
    const lastBack = int(r, 1, 2);
    const text = bankText(r, pick(r, ["FUMIGACIONES SIN BICHO", "CLUB DE VINOS TINTUN", "CONTRIBUCIONES CUOTA"]));
    for (let back = lastBack + 3 * int(r, 2, 4); back >= lastBack; back -= 3) h.add(dayInMonth(back, day), price, text);
  },
  // A plan cancelled at least three months ago.
  cancelled_plan: (h, r) => {
    const price = pick(r, PRICES);
    const text = bankText(r, pick(r, [...PLANS, ...BILLS]));
    h.spree(monthly(r, { late: [0, 1], ended: int(r, 3, 9) }), () => price, text);
  },
  // Every monthly charge is given back within days: nothing is really paid.
  always_refunded: (h, r) => {
    const price = pick(r, PRICES);
    const text = bankText(r, pick(r, PLANS));
    for (const d of monthly(r, { days: [1, 12], max: 8 })) {
      h.add(d, price, text);
      h.add(addDays(d, int(r, 0, 5)), -price, text);
    }
  },
  // Phone or transit top-ups of round amounts.
  top_ups: (h, r) => {
    const text = pick(r, ["RECARGA MOVILUMA PREPAGO", "CARGA TARJETA TRANSPORTE", "RECARGA WEB SALDO"]);
    h.spree(habit(r, 4, 40, int(r, 6, 25)), () => pick(r, [3000, 5000, 5000, 10000]), text);
  },
  // Bank fees charged by movement, not by month.
  bank_fees_by_movement: (h, r) => {
    const text = pick(r, ["COMISION GIRO CAJERO", "COMISION COMPRA INTERNACIONAL", "COMISION TRANSFERENCIA AL EXTERIOR"]);
    const fee = pick(r, [350, 700, 1190]);
    h.spree(habit(r, 1, 52, int(r, 5, 18)), () => chance(r, 0.7) ? fee : fee + int(r, 20, 900), text);
  },
  // Four purchases at one shop: two happen to be a month apart for the same price.
  coincidence: (h, r) => {
    const price = pick(r, PRICES);
    const text = pick(r, [...STORES, "LIBRERIA EL ZORZAL"]);
    const last = addDays(TODAY, -int(r, 1, 25));
    const month = addDays(last, -int(r, 29, 31));
    const before = addDays(month, -int(r, 41, 75));
    h.add(addDays(before, -int(r, 8, 21)), spendAwayFrom(r, price, 3000, 40000), text);
    h.add(before, spendAwayFrom(r, price, 3000, 40000), text);
    h.add(month, price, text);
    h.add(last, price, text);
  },
  // Only two monthly charges so far: too early to call it.
  only_two_charges: (h, r) =>
    h.spree(monthly(r, { days: [1, 17] }).slice(-2), () => 9990, bankText(r, pick(r, PLANS))),
  // Monthly moves between the person's own accounts.
  own_account_transfers: (h, r) =>
    h.spree(monthly(r, { late: [0, 2] }), () => 100000, "TRASPASO A CUENTA DE AHORRO PROPIA", { arrivalOnly: true }),
  // Not blind: added after a review found it missing. Last, so the kinds above keep their draws.
  // The big monthly shop around payday, on a fairly regular day.
  payday_shopping: (h, r) => {
    const base = between(r, 40000, 160000);
    const text = pick(r, SUPERS);
    h.spree(monthly(r, { days: [4, 25], late: [-3, 3], min: 4 }), () => spend(r, base * 0.75, base * 1.25), text);
  },
};

// ---------- the set ----------

export function buildHistories(seed: number, perKind: number): History[] {
  let count = 0;
  const nextId = () => `b${seed}-${++count}`; // says nothing about the kind
  return Object.entries({ ...RECURRING, ...TRAPS }).flatMap(([kind, fill], k) =>
    Array.from({ length: perKind }, (_, i) => {
      const h = new Builder(nextId);
      fill(h, mulberry32(Math.imul(seed + 1, 1_000_003) + k * 100_003 + i));
      const rows = h.rows.sort((a, b) => a.date.localeCompare(b.date));
      return { kind, rows, expected: h.expected, missing: h.missing };
    }),
  );
}

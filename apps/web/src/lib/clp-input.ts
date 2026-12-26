// Amounts typed in pesos: the one parser and formatter behind every CLP text
// field. In es-CL "." groups thousands, so "45.000" is 45000 (Number() reads
// it as 45), and a text that could be a decimal ("45.00") is refused instead
// of guessed. Pure, so it unit-tests in isolation.

/** The int32 bound of the CLP-only columns and API fields. */
export const INT32_MAX = 2_147_483_647;

export type ClpParse =
  | { ok: true; value: number }
  | { ok: false; reason: "empty" | "format" | "range" };

/** Whole pesos: plain digits, or thousands groups split by "." or by spaces
 *  ("2.500.000", "2 500 000"); no leading zero, so "0.500" (a decimal, not
 *  500) is refused. */
const CLP_FORMAT = /^-?(?:0|[1-9]\d*|[1-9]\d{0,2}(\.|\s)\d{3}(?:\1\d{3})*)$/;
/** The start of an unsigned CLP_FORMAT text, as it reads while being typed
 *  ("2.5" on the way to "2.500.000"). */
const CLP_PREFIX = /^(?:0|[1-9]\d*)$|^[1-9]\d{0,2}(\.|\s)(?:\d{3}\1)*\d{0,3}$/;

/** The text without the "$" and the spaces around the number. Spaces inside
 *  it stay, for the formats above to judge. */
function strip(raw: string): string {
  return raw
    .replace(/^\s*(-?)\s*\$?\s*(-?)\s*/, "$1$2")
    .replace(/\s*\$?\s*$/, "");
}

/**
 * A typed amount as whole CLP: a "$" is ignored, so "45.000",
 * "$ 45.000" and "45000" all read as 45000, and a leading "-" is kept.
 * Anything else (decimals, a leading zero, commas, "12 5") fails with "format"; a
 * magnitude above `max` with "range".
 */
export function parseClpInput(raw: string, max = INT32_MAX): ClpParse {
  const text = strip(raw);
  if (!text) return { ok: false, reason: "empty" };
  if (!CLP_FORMAT.test(text)) return { ok: false, reason: "format" };
  const value = Number(text.replace(/[.\s]/g, ""));
  if (Math.abs(value) > max) return { ok: false, reason: "range" };
  // "-0" would otherwise reach the caller as negative zero.
  return { ok: true, value: value === 0 ? 0 : value };
}

/** What a form shows when parseClpInput refuses its amount. */
export const CLP_INPUT_ERRORS = {
  empty: "Escribe un monto",
  format: "Escribe el monto en pesos, sin decimales (ej: 45.000)",
  range: "El monto es demasiado grande",
} as const;

/** Whether the text is valid or still on its way to a valid amount, so a
 *  field that validates as the user types can hold back its error. */
export function isClpPrefix(raw: string): boolean {
  const text = strip(raw);
  return !text || CLP_PREFIX.test(text);
}

/** Whole CLP with es-CL thousands separators and no symbol ("2.500.000"). */
export function formatClpInput(value: number): string {
  return new Intl.NumberFormat("es-CL", { maximumFractionDigits: 0 }).format(
    value
  );
}

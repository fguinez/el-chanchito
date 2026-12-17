// Category suggestions for uncategorized transactions, learned from the ones
// already categorized (by hand or by a rule): first from similar
// descriptions, then from the rubro (MCC) when the description says nothing
// confident. Pure scoring and wording; the
// queries live in lib/category-suggestions-db. Nothing here applies a
// category: a suggestion is only shown, and the user applies or ignores it.
//
// Matching keys on the raw scraped `transactions.description`, never on the
// displayed override or alias.

/** Two descriptions with this similarity or less do not vote at all. */
export const MIN_SIMILARITY = 0.5;

/** A suggestion is shown only at this confidence or above (see
 *  `suggestCategory`). */
export const MIN_CONFIDENCE = 0.6;

/** Tokens shorter than this are noise ("sa", "de", "cl"). */
export const MIN_TOKEN_LENGTH = 3;

/** Words common to descriptions of every kind, so sharing them says nothing
 *  about the category: Spanish connectors, company suffixes and movement
 *  verbs. */
const STOPWORDS = new Set([
  "abono",
  "cargo",
  "cia",
  "com",
  "compra",
  "con",
  "del",
  "eirl",
  "las",
  "los",
  "ltda",
  "pago",
  "para",
  "por",
  "spa",
  "www",
]);

/**
 * The description reduced to the words that identify a merchant: lowercase,
 * accents dropped, punctuation turned into token breaks, a number glued to the
 * start or end of a word cut off ("comercio123" -> "comercio"), every token
 * still holding a digit removed (dates, amounts, reference and card numbers),
 * and whitespace collapsed. "COMERCIO EJEMPLO SPA 1234" and "Comercio Ejemplo
 * SpA #5678" both become "comercio ejemplo spa".
 */
export function normalizeDescription(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((token) => token.replace(/^[0-9]+(?=[a-z])|(?<=[a-z])[0-9]+$/g, ""))
    .filter((token) => token !== "" && !/[0-9]/.test(token))
    .join(" ");
}

/** The distinct meaningful tokens of a normalised description: at least
 *  MIN_TOKEN_LENGTH letters and not a stopword. */
export function descriptionTokens(normalized: string): string[] {
  const tokens = normalized
    .split(" ")
    .filter((t) => t.length >= MIN_TOKEN_LENGTH && !STOPWORDS.has(t));
  return [...new Set(tokens)];
}

/**
 * How alike two token sets are, 0 to 1: the mean of the Jaccard index
 * (shared / all tokens) and the overlap coefficient (shared / tokens of the
 * shorter one), so a description that extends another ("supermercado
 * ficticio sucursal centro" over "supermercado ficticio") still scores well,
 * while two that share one word out of several do not.
 */
export function tokenSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  const shared = a.filter((t) => setB.has(t)).length;
  if (shared === 0) return 0;
  const jaccard = shared / (a.length + b.length - shared);
  const overlap = shared / Math.min(a.length, b.length);
  return (jaccard + overlap) / 2;
}

/** Categorized rows with one description (as stored, any case) and one
 *  category. */
export interface CategorizedGroup {
  description: string;
  categoryId: string;
  count: number;
}

interface IndexedEntry {
  normalized: string;
  tokens: string[];
  categoryId: string;
  count: number;
}

/** The categorized history, merged by normalised description and category,
 *  with a token lookup so scoring only compares descriptions that share a
 *  word. */
export interface HistoryIndex {
  byNormalized: Map<string, IndexedEntry[]>;
  byToken: Map<string, IndexedEntry[]>;
}

export function buildHistoryIndex(groups: readonly CategorizedGroup[]): HistoryIndex {
  const merged = new Map<string, IndexedEntry>();
  for (const group of groups) {
    const normalized = normalizeDescription(group.description);
    const tokens = descriptionTokens(normalized);
    if (tokens.length === 0 || group.count <= 0) continue;
    const key = `${normalized}\u0000${group.categoryId}`;
    const entry = merged.get(key);
    if (entry) entry.count += group.count;
    else merged.set(key, { normalized, tokens, categoryId: group.categoryId, count: group.count });
  }
  const byNormalized = new Map<string, IndexedEntry[]>();
  const byToken = new Map<string, IndexedEntry[]>();
  for (const entry of merged.values()) {
    push(byNormalized, entry.normalized, entry);
    for (const token of entry.tokens) push(byToken, token, entry);
  }
  return { byNormalized, byToken };
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export interface CategorySuggestion {
  categoryId: string;
  categoryName: string;
  /** 0 to 1: the winning category's share of the weighted votes times its
   *  best similarity. */
  confidence: number;
  /** Categorized rows behind the winning category. */
  matchCount: number;
  /** Whether every one of them has the same normalised description. */
  exact: boolean;
  /** Short Spanish explanation, e.g. "3 transacciones similares están en
   *  Supermercado". */
  reason: string;
  /** What the suggestion was learned from: similar descriptions, or the
   *  other rows with the same rubro (MCC). */
  source: "description" | "rubro";
}

/**
 * The category to suggest for `description`, or null when nothing is
 * confident enough. Every categorized description with a similarity above
 * MIN_SIMILARITY (1 for the same normalised description) votes for its
 * category with weight similarity x row count. The winner's confidence is its
 * share of the votes times its best similarity; below MIN_CONFIDENCE, or for
 * a category missing from `categoryNames`, there is no suggestion. Ties go to
 * the category with more rows, then the lower id, so the result is stable.
 */
export function suggestCategory(
  description: string,
  index: HistoryIndex,
  categoryNames: ReadonlyMap<string, string>
): CategorySuggestion | null {
  const normalized = normalizeDescription(description);
  const tokens = descriptionTokens(normalized);
  if (tokens.length === 0) return null;

  const candidates = new Set<IndexedEntry>();
  for (const token of tokens) {
    for (const entry of index.byToken.get(token) ?? []) candidates.add(entry);
  }

  const votes = new Map<
    string,
    { weight: number; count: number; exactCount: number; best: number }
  >();
  let total = 0;
  for (const entry of candidates) {
    const exact = entry.normalized === normalized;
    const similarity = exact ? 1 : tokenSimilarity(tokens, entry.tokens);
    if (similarity <= MIN_SIMILARITY) continue;
    const weight = similarity * entry.count;
    total += weight;
    const vote = votes.get(entry.categoryId) ?? { weight: 0, count: 0, exactCount: 0, best: 0 };
    vote.weight += weight;
    vote.count += entry.count;
    if (exact) vote.exactCount += entry.count;
    vote.best = Math.max(vote.best, similarity);
    votes.set(entry.categoryId, vote);
  }

  let winner: [string, { weight: number; count: number; exactCount: number; best: number }] | null =
    null;
  for (const item of votes) {
    if (
      !winner ||
      item[1].weight > winner[1].weight ||
      (item[1].weight === winner[1].weight &&
        (item[1].count > winner[1].count ||
          (item[1].count === winner[1].count && item[0] < winner[0])))
    ) {
      winner = item;
    }
  }
  if (!winner) return null;
  const [categoryId, vote] = winner;
  const categoryName = categoryNames.get(categoryId);
  if (categoryName === undefined) return null;
  const confidence = (vote.weight / total) * vote.best;
  if (confidence < MIN_CONFIDENCE) return null;
  const exact = vote.exactCount === vote.count;
  return {
    categoryId,
    categoryName,
    confidence: Math.round(confidence * 100) / 100,
    matchCount: vote.count,
    exact,
    reason: suggestionReason(vote.count, exact, categoryName),
    source: "description",
  };
}

/** "1 transacción con la misma descripción está en X" / "3 transacciones
 *  similares están en X". */
export function suggestionReason(count: number, exact: boolean, categoryName: string): string {
  const n = count.toLocaleString("es-CL");
  if (exact) {
    return count === 1
      ? `1 transacción con la misma descripción está en ${categoryName}`
      : `${n} transacciones con la misma descripción están en ${categoryName}`;
  }
  return count === 1
    ? `1 transacción similar está en ${categoryName}`
    : `${n} transacciones similares están en ${categoryName}`;
}

/** A code or group with fewer categorized rows than this is not well
 *  represented enough to suggest from. */
export const MIN_RUBRO_ROWS = 3;

/** The catch-all rubro group: too broad to say anything about a category. */
const CATCH_ALL_GROUP = "otros";

/** Categorized rows with one MCC and one category. */
export interface RubroCategorizedGroup {
  code: string;
  /** merchant_category_label(code); null for an unlabeled code. */
  codeLabel: string | null;
  groupSlug: string | null;
  categoryId: string;
  count: number;
}

interface RubroVotes {
  byCategory: Map<string, number>;
  total: number;
}

/** The categorized history aggregated per MCC and per rubro group, with the
 *  labels a reason names them by. */
export interface RubroIndex {
  byCode: Map<string, RubroVotes>;
  byGroup: Map<string, RubroVotes>;
  codeLabels: Map<string, string>;
  groupNames: Map<string, string>;
}

export function buildRubroIndex(
  groups: readonly RubroCategorizedGroup[],
  groupNames: ReadonlyMap<string, string>
): RubroIndex {
  const byCode = new Map<string, RubroVotes>();
  const byGroup = new Map<string, RubroVotes>();
  const codeLabels = new Map<string, string>();
  for (const group of groups) {
    if (group.count <= 0) continue;
    addVotes(byCode, group.code, group.categoryId, group.count);
    if (group.groupSlug !== null) {
      addVotes(byGroup, group.groupSlug, group.categoryId, group.count);
    }
    if (group.codeLabel !== null) codeLabels.set(group.code, group.codeLabel);
  }
  return { byCode, byGroup, codeLabels, groupNames: new Map(groupNames) };
}

function addVotes(map: Map<string, RubroVotes>, key: string, categoryId: string, count: number) {
  const votes = map.get(key) ?? { byCategory: new Map<string, number>(), total: 0 };
  votes.byCategory.set(categoryId, (votes.byCategory.get(categoryId) ?? 0) + count);
  votes.total += count;
  map.set(key, votes);
}

/**
 * The category to suggest from the rubro, or null. With MIN_RUBRO_ROWS or
 * more categorized rows of the same `code`, the code alone decides: its most
 * common category wins at a share of MIN_CONFIDENCE or more, and a split code
 * gives nothing (the group is not asked). A sparser code falls back to the
 * same vote over its `groupSlug`, never the catch-all "otros", and only to a
 * category the code's own rows already have. Ties go to the category with
 * more rows, then the lower id, as in `suggestCategory`.
 */
export function suggestCategoryFromRubro(
  code: string | null,
  groupSlug: string | null,
  index: RubroIndex,
  categoryNames: ReadonlyMap<string, string>
): CategorySuggestion | null {
  if (code === null) return null;
  const codeVotes = index.byCode.get(code);
  if (codeVotes && codeVotes.total >= MIN_RUBRO_ROWS) {
    const label = index.codeLabels.get(code) ?? `MCC ${code}`;
    return rubroVote(codeVotes, label, categoryNames);
  }
  if (groupSlug === null || groupSlug === CATCH_ALL_GROUP) return null;
  const groupVotes = index.byGroup.get(groupSlug);
  if (!groupVotes || groupVotes.total < MIN_RUBRO_ROWS) return null;
  const byGroup = rubroVote(groupVotes, index.groupNames.get(groupSlug) ?? groupSlug, categoryNames);
  if (byGroup && codeVotes && !codeVotes.byCategory.has(byGroup.categoryId)) return null;
  return byGroup;
}

function rubroVote(
  votes: RubroVotes,
  label: string,
  categoryNames: ReadonlyMap<string, string>
): CategorySuggestion | null {
  let winner: [string, number] | null = null;
  for (const item of votes.byCategory) {
    if (!winner || item[1] > winner[1] || (item[1] === winner[1] && item[0] < winner[0])) {
      winner = item;
    }
  }
  if (!winner) return null;
  const [categoryId, count] = winner;
  const categoryName = categoryNames.get(categoryId);
  if (categoryName === undefined) return null;
  const share = count / votes.total;
  if (share < MIN_CONFIDENCE) return null;
  return {
    categoryId,
    categoryName,
    confidence: Math.round(share * 100) / 100,
    matchCount: count,
    exact: false,
    reason: `Así categorizas tus otras compras en ${label}`,
    source: "rubro",
  };
}

/** The key a dismissal is stored and looked up under (V042). */
export function dismissalKey(normalizedDescription: string, categoryId: string): string {
  return `${normalizedDescription}\u0000${categoryId.toLowerCase()}`;
}

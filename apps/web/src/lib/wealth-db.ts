// Server-only. The rows behind /api/wealth and /api/wealth/changes: both must
// read the same history, or the breakdown would not add up to the chart.

import { asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  accounts,
  institutions,
  products,
  productSnapshots,
  wealthSnapshots,
} from "@/lib/db/schema";
import type { LegacyWealthRow, WealthSnapshotRow } from "@/lib/wealth";
import type { WealthProduct } from "@/lib/wealth-changes";
import { displayProductName } from "@/lib/product-names";

/** Every legacy total and product observation, oldest first. */
export async function loadWealthRows(): Promise<{
  legacy: LegacyWealthRow[];
  snapshots: WealthSnapshotRow[];
}> {
  const [legacy, snapshots] = await Promise.all([
    db
      .select()
      .from(wealthSnapshots)
      .orderBy(asc(wealthSnapshots.snapshotDate)),
    db
      .select({
        productId: productSnapshots.productId,
        balance: productSnapshots.balance,
        metrics: productSnapshots.metrics,
        asOf: productSnapshots.asOf,
        source: productSnapshots.source,
        kind: products.kind,
        currency: products.currency,
        slug: institutions.slug,
      })
      .from(productSnapshots)
      .innerJoin(products, eq(productSnapshots.productId, products.id))
      .innerJoin(accounts, eq(products.accountId, accounts.id))
      .innerJoin(institutions, eq(accounts.institutionId, institutions.id))
      .orderBy(asc(productSnapshots.asOf)),
  ]);
  return { legacy, snapshots };
}

/** Name and freshness of every product, for the rows of the breakdown. */
export async function loadWealthProducts(): Promise<WealthProduct[]> {
  const rows = await db
    .select({
      id: products.id,
      name: products.name,
      slug: products.slug,
      kind: products.kind,
      currency: products.currency,
      isActive: products.isActive,
      balanceAsOf: products.balanceAsOf,
      institutionName: institutions.name,
      institutionSlug: institutions.slug,
    })
    .from(products)
    .innerJoin(accounts, eq(products.accountId, accounts.id))
    .innerJoin(institutions, eq(accounts.institutionId, institutions.id));
  return rows.map(({ kind, currency, ...row }) => ({
    ...row,
    name: displayProductName(
      { name: row.name, kind, currency },
      row.institutionName
    ),
  }));
}

import { redirect } from "next/navigation";
import { aliasesRedirectPath } from "@/lib/automations/deep-link";

// Aliases became automations (V052): set_description on a description
// condition. The old page lives on as a redirect, and an old
// `?matchDescription=` link still opens the alias editor prefilled.
export default async function AliasesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  redirect(aliasesRedirectPath(await searchParams));
}

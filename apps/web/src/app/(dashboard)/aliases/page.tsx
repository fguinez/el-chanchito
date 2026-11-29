import { redirect } from "next/navigation";

// Aliases became automations (V052): set_description on a description
// condition. The old page lives on as a redirect.
export default function AliasesPage() {
  redirect("/automations");
}

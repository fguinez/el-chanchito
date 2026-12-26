"use client";

import { PageError } from "@/components/layout/page-error";

// Outside the dashboard layout: the login, or the layout itself.
export default function RootError(props: { error: unknown; reset: () => void }) {
  return (
    <main className="p-6">
      <PageError {...props} />
    </main>
  );
}

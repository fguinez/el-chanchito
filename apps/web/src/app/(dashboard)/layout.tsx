import { Sidebar } from "@/components/layout/sidebar";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="flex h-dvh flex-col md:flex-row">
      <Sidebar />
      {/* Positioned, so sr-only text scrolls inside it and not the document,
          which would take the menu button off screen. */}
      <main className="relative flex-1 overflow-y-auto p-6">{children}</main>
    </div>
  );
}

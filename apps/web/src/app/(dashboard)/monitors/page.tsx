"use client";

import Link from "next/link";
import { Plus } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { MonitorCard } from "@/components/monitors/MonitorCard";
import { isMonitor, type ApiMonitor } from "@/components/monitors/shared";
import { LoadError } from "@/components/ui/load-error";
import { isListOf } from "@/lib/api-json";
import { useApiData } from "@/lib/use-api-data";

export default function MonitorsPage() {
  const { data, error, reload } = useApiData<{
    monitors: ApiMonitor[];
  }>("/api/monitors", (body) => isListOf(body.monitors, isMonitor));
  const monitorList = data?.monitors;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold">Monitores</h2>
          <p className="text-sm text-muted-foreground">
            Ecuaciones sobre tus productos, con umbrales de alerta y
            advertencia.
          </p>
        </div>
        <Button asChild size="sm">
          <Link href="/monitors/new">
            <Plus className="h-4 w-4" />
            Nuevo monitor
          </Link>
        </Button>
      </div>

      {error ? (
        <LoadError error={error} onRetry={reload}>
          No se pudieron cargar los monitores.
        </LoadError>
      ) : !monitorList ? (
        <p className="text-muted-foreground">Cargando...</p>
      ) : monitorList.length === 0 ? (
        <Card>
          <CardContent className="space-y-4 text-center">
            <p className="text-muted-foreground">
              Todavía no hay monitores. Crea el primero para vigilar saldos,
              deudas y umbrales de tus productos.
            </p>
            <Button asChild>
              <Link href="/monitors/new">Nuevo monitor</Link>
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {monitorList.map((monitor) => (
            <MonitorCard key={monitor.id} monitor={monitor} />
          ))}
        </div>
      )}
    </div>
  );
}

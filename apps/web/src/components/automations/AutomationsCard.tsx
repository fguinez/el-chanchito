"use client";

// The list of automations in the order they apply (priority, then oldest):
// each with its preset, a one-line summary, an enabled switch and the edit
// and delete buttons. A search box narrows by name or summary.

import { useMemo, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/search-input";
import { Switch } from "@/components/ui/switch";
import {
  PRESET_LABELS,
  summarizeAutomation,
  type ApiAutomation,
  type SummaryLookups,
} from "@/lib/automations";
import { cn } from "@/lib/utils";

function normalize(text: string): string {
  return text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
}

export function AutomationsCard({
  automations,
  lookups,
  pendingIds,
  onToggle,
  onEdit,
  onDelete,
}: {
  automations: readonly ApiAutomation[];
  lookups: SummaryLookups;
  /** Rows with a toggle in flight. */
  pendingIds: ReadonlySet<string>;
  onToggle: (automation: ApiAutomation, enabled: boolean) => void;
  onEdit: (automation: ApiAutomation) => void;
  onDelete: (automation: ApiAutomation) => void;
}) {
  const [search, setSearch] = useState("");
  const rows = useMemo(
    () => automations.map((a) => ({ automation: a, summary: summarizeAutomation(a, lookups) })),
    [automations, lookups]
  );
  const query = normalize(search.trim());
  const shown = query
    ? rows.filter(({ automation, summary }) =>
        normalize(`${automation.name} ${summary}`).includes(query)
      )
    : rows;

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <CardTitle>Reglas</CardTitle>
          <CardDescription>
            Se aplican en este orden: mayor prioridad primero y, en empate, la más antigua.
          </CardDescription>
        </div>
        {automations.length > 0 && (
          <SearchInput
            className="w-full sm:max-w-xs"
            aria-label="Buscar automatizaciones"
            placeholder="Buscar por nombre o resumen"
            value={search}
            onValueChange={setSearch}
          />
        )}
      </CardHeader>
      <CardContent>
        {automations.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Todavía no hay automatizaciones. Crea una para renombrar descripciones,
            categorizar o marcar transferencias internas automáticamente.
          </p>
        ) : shown.length === 0 ? (
          <p className="text-sm text-muted-foreground">Sin resultados para «{search.trim()}».</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-16">Activa</TableHead>
                <TableHead>Nombre</TableHead>
                <TableHead>Resumen</TableHead>
                <TableHead className="text-right">Prioridad</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map(({ automation, summary }) => (
                <TableRow
                  key={automation.id}
                  className={cn(!automation.enabled && "text-muted-foreground")}
                >
                  <TableCell>
                    <Switch
                      checked={automation.enabled}
                      disabled={pendingIds.has(automation.id)}
                      aria-label={`${automation.enabled ? "Desactivar" : "Activar"} ${automation.name}`}
                      onCheckedChange={(enabled) => onToggle(automation, enabled)}
                    />
                  </TableCell>
                  <TableCell className="max-w-64 align-top whitespace-normal">
                    <div className="font-medium break-words">{automation.name}</div>
                    {automation.preset && (
                      <Badge variant="outline" className="mt-1">
                        {PRESET_LABELS[automation.preset]}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="max-w-md align-top text-sm whitespace-normal break-words text-muted-foreground">
                    {summary}
                  </TableCell>
                  <TableCell className="text-right align-top tabular-nums">
                    {automation.priority}
                  </TableCell>
                  <TableCell className="align-top">
                    <div className="flex justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Editar ${automation.name}`}
                        title="Editar"
                        onClick={() => onEdit(automation)}
                      >
                        <Pencil />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Eliminar ${automation.name}`}
                        title="Eliminar"
                        onClick={() => onDelete(automation)}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

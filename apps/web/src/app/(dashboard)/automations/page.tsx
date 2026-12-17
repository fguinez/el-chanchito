"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  AutomationEditor,
  type EditorTarget,
} from "@/components/automations/AutomationEditor";
import {
  DeleteAutomationDialog,
  NewAutomationMenu,
  ReapplyAllButton,
} from "@/components/automations/AutomationDialogs";
import { AutomationsCard } from "@/components/automations/AutomationsCard";
import {
  EMPTY_OPTIONS,
  plural,
  responseIssues,
  summaryLookups,
  type AutomationOptions,
} from "@/components/automations/shared";
import type { ApiCategory } from "@/components/categories/shared";
import {
  AUTOMATION_PRIORITY_MAX,
  type ApiAutomation,
  type AutomationPreset,
} from "@/lib/automations";
import { DEEP_LINK_KEYS, formFromDeepLink } from "@/lib/automations/deep-link";
import { formFromAutomation, presetForm } from "@/lib/automations/form";
import type { MerchantCategoryCatalog } from "@/lib/merchant-category";

/** A new automation's default priority: one above every existing one, so it
 *  wins the fields it sets unless the user lowers it. */
function nextPriority(list: readonly ApiAutomation[]): number {
  if (list.length === 0) return 0;
  return Math.min(Math.max(...list.map((a) => a.priority)) + 1, AUTOMATION_PRIORITY_MAX);
}

// useSearchParams needs a Suspense boundary for the static prerender.
export default function AutomationsPage() {
  return (
    <Suspense fallback={<p className="text-muted-foreground">Cargando...</p>}>
      <AutomationsView />
    </Suspense>
  );
}

function AutomationsView() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [automations, setAutomations] = useState<ApiAutomation[] | null>(null);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [options, setOptions] = useState<AutomationOptions>(EMPTY_OPTIONS);
  const [loadError, setLoadError] = useState(false);
  const [editor, setEditor] = useState<EditorTarget | null>(null);
  // Bumped per open so a reopened editor starts from its target again, and
  // so a save reply only closes the editor it came from.
  const [editorSeq, setEditorSeq] = useState(0);
  // A deep link (?new=alias&description=...) opens the editor when the query
  // changes, on arrival or on a client-side navigation to this page; read
  // during render (React's "adjust state on prop change"), not in an effect.
  // Waits for the list, so the prefilled priority outranks every automation.
  const query = searchParams.toString();
  const [seenQuery, setSeenQuery] = useState<string | null>(null);
  if (automations !== null && query !== seenQuery) {
    setSeenQuery(query);
    const form = formFromDeepLink(new URLSearchParams(query), {
      priority: nextPriority(automations),
    });
    if (form) {
      setEditor({ mode: "create", form });
      setEditorSeq((n) => n + 1);
    }
  }
  const [deleting, setDeleting] = useState<ApiAutomation | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [automationsRes, categoriesRes, optionsRes, mccRes] = await Promise.all([
        fetch("/api/automations"),
        fetch("/api/categories"),
        fetch("/api/automations/options"),
        fetch("/api/merchant-categories"),
      ]);
      if (!automationsRes.ok) throw new Error("failed");
      const list: ApiAutomation[] = await automationsRes.json();
      // Categories and options only name things; the list still shows without them.
      const cats: ApiCategory[] = categoriesRes.ok ? await categoriesRes.json() : [];
      const catalog: Partial<MerchantCategoryCatalog> = mccRes.ok ? await mccRes.json() : {};
      const opts: AutomationOptions = {
        ...(optionsRes.ok ? await optionsRes.json() : EMPTY_OPTIONS),
        merchantCategories: catalog.codes ?? [],
        merchantCategoryGroups: catalog.groups ?? [],
      };
      if (seq !== loadSeq.current) return;
      setAutomations(list);
      setCategories(cats);
      setOptions(opts);
      setLoadError(false);
    } catch {
      if (seq === loadSeq.current) setLoadError(true);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const openEditor = useCallback((target: EditorTarget) => {
    setEditor(target);
    setEditorSeq((n) => n + 1);
    setNotice(null);
  }, []);

  // Drop the deep link's keys once read, so a reload does not reopen it.
  // Only once the block above has read this query (it waits for the list).
  const hasDeepLink = DEEP_LINK_KEYS.some((key) => searchParams.has(key));
  const deepLinkRead = seenQuery === query;
  useEffect(() => {
    if (!hasDeepLink || !deepLinkRead) return;
    const rest = new URLSearchParams(window.location.search);
    for (const key of DEEP_LINK_KEYS) rest.delete(key);
    const query = rest.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [hasDeepLink, deepLinkRead, pathname, router]);

  const lookups = useMemo(() => summaryLookups(categories, options), [categories, options]);

  async function handleToggle(automation: ApiAutomation, enabled: boolean) {
    setPendingIds((ids) => new Set(ids).add(automation.id));
    setNotice(null);
    try {
      const res = await fetch(`/api/automations/${automation.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, recompute: true }),
      });
      if (!res.ok) {
        const [issue] = await responseIssues(res, "No se pudo cambiar la automatización");
        setNotice({ text: issue.message, error: true });
        return;
      }
      const { automation: saved, changed } = (await res.json()) as {
        automation: ApiAutomation;
        changed: number;
      };
      setAutomations((list) => list?.map((a) => (a.id === saved.id ? saved : a)) ?? list);
      setNotice({
        text: `${enabled ? "Activada" : "Desactivada"} "${saved.name}"; ${
          changed === 0
            ? "ninguna transacción cambió"
            : plural(changed, "transacción actualizada", "transacciones actualizadas")
        }.`,
      });
    } catch {
      setNotice({ text: "No se pudo cambiar la automatización", error: true });
    } finally {
      setPendingIds((ids) => {
        const next = new Set(ids);
        next.delete(automation.id);
        return next;
      });
    }
  }

  function afterChange(message: string) {
    setNotice({ text: message });
    load();
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-2xl">
          <h2 className="text-2xl font-bold">Automatizaciones</h2>
          <p className="text-sm text-muted-foreground">
            Reglas que completan tus transacciones: cuando se cumplen sus condiciones, asignan
            una categoría, cambian la descripción, agregan una nota, marcan una transferencia
            interna o asignan una ubicación. Se aplican al importar transacciones nuevas y solo completan campos
            vacíos; nunca reemplazan lo que editaste a mano.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <ReapplyAllButton disabled={!automations} />
          <NewAutomationMenu
            disabled={!automations}
            onPick={(preset: AutomationPreset) =>
              openEditor({
                mode: "create",
                form: presetForm(preset, { priority: nextPriority(automations ?? []) }),
              })
            }
          />
        </div>
      </div>

      {notice && (
        <p
          role="status"
          className={notice.error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
        >
          {notice.text}
        </p>
      )}

      {loadError && !automations ? (
        <p className="text-muted-foreground">No se pudieron cargar las automatizaciones.</p>
      ) : !automations ? (
        <p className="text-muted-foreground">Cargando...</p>
      ) : (
        <>
          {loadError && (
            <p className="text-sm text-destructive">
              No se pudieron actualizar las automatizaciones; lo que ves puede estar
              desactualizado.
            </p>
          )}
          <AutomationsCard
            automations={automations}
            lookups={lookups}
            pendingIds={pendingIds}
            onToggle={handleToggle}
            onEdit={(automation) =>
              openEditor({ mode: "edit", automation, form: formFromAutomation(automation) })
            }
            onDelete={(automation) => {
              setNotice(null);
              setDeleting(automation);
            }}
          />
        </>
      )}

      {editor && (
        <AutomationEditor
          key={editorSeq}
          target={editor}
          categories={categories}
          options={options}
          onClose={() => setEditor(null)}
          onSaved={(message) => {
            // Each open is a new target object: a reply for an editor since
            // replaced must not close the new one.
            const saved = editor;
            setEditor((current) => (current === saved ? null : current));
            afterChange(message);
          }}
        />
      )}
      {deleting && (
        <DeleteAutomationDialog
          automation={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={(message) => {
            setDeleting((current) => (current?.id === deleting.id ? null : current));
            afterChange(message);
          }}
        />
      )}
    </div>
  );
}

"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getJson } from "@/lib/api-json";

interface Loaded<T> {
  url: string;
  data: T | null;
  error: unknown;
}

/**
 * GET `url` on mount and again on every `reload()`. `data` is null until a
 * load succeeds and survives a later one that fails: `error` alone means the
 * data is unknown, `error` with `data` that it may be out of date, and
 * neither is ever an empty list. The latest request wins.
 */
export function useApiData<T>(url: string, check: (body: T) => boolean) {
  const [state, setState] = useState<Loaded<T>>({
    url,
    data: null,
    error: null,
  });
  const request = useRef<AbortController | null>(null);
  // Read through a ref, so an inline `check` does not refetch every render.
  const checkRef = useRef(check);
  useEffect(() => {
    checkRef.current = check;
  });

  const reload = useCallback((): Promise<void> => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return getJson<T>(url, (body) => checkRef.current(body), {
      signal: controller.signal,
    }).then(
      (data) => {
        if (controller.signal.aborted) return;
        setState({ url, data, error: null });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          url,
          data: previous.url === url ? previous.data : null,
          error,
        }));
      }
    );
  }, [url]);

  useEffect(() => {
    void reload();
    return () => request.current?.abort();
  }, [reload]);

  /** Changes the loaded data in place; does nothing while it is unknown. */
  const updateData = useCallback(
    (update: (data: T) => T) =>
      setState((previous) =>
        previous.data === null
          ? previous
          : { ...previous, data: update(previous.data) }
      ),
    []
  );

  // Another url's result says nothing about this one.
  const current = state.url === url;
  return {
    data: current ? state.data : null,
    error: current ? state.error : null,
    reload,
    updateData,
  };
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { pinion } from "@/lib/client";
import {
  emptyEprj3GitDiff,
  emptyEprj3GitHistory,
  emptyEprj3Tree,
  normalizeEprj3File,
  normalizeEprj3GitDiff,
  normalizeEprj3GitHistory,
  normalizeEprj3Tree,
  type Eprj3FilePayload,
  type Eprj3GitDiff,
  type Eprj3GitHistory,
  type Eprj3Tree,
} from "@/lib/eda/eprj3";

/**
 * EasyEDA (`.eprj3`) data hooks (M2-A).
 *
 * Every call goes through `pinion.eda` (the `/api/eda/*` daemon proxies). All
 * three degrade gracefully: a stopped daemon resolves to an empty payload plus
 * a readable `error`, never an exception inside render.
 */

function message(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export interface Eprj3TreeState {
  tree: Eprj3Tree;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Project tree of the session folder (empty + `isEprj3: false` when not one). */
export function useEprj3Tree(projectDir: string | null): Eprj3TreeState {
  const [tree, setTree] = useState<Eprj3Tree>(() => emptyEprj3Tree());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir) {
      setTree(emptyEprj3Tree());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.eprj3.tree(projectDir);
        if (cancelled) return;
        setTree(normalizeEprj3Tree(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setTree(emptyEprj3Tree());
        setError(message(err, "Failed to read the EDA project"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { tree, loading, error, reload };
}

export interface Eprj3FileState {
  data: Eprj3FilePayload | null;
  loading: boolean;
  error: string | null;
}

/** One drawing/doc of the project, optionally at a commit (`ref`). */
export function useEprj3File(
  projectDir: string | null,
  relPath: string | null,
  ref = "",
  enabled = true,
): Eprj3FileState {
  const [state, setState] = useState<Eprj3FileState>({
    data: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    if (!projectDir || !relPath || !enabled) {
      setState({ data: null, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setState({ data: null, loading: true, error: null });
    void (async () => {
      try {
        const raw = await pinion.eda.eprj3.file(projectDir, relPath, ref || undefined);
        if (cancelled) return;
        setState({ data: normalizeEprj3File(raw), loading: false, error: null });
      } catch (err) {
        if (cancelled) return;
        setState({
          data: null,
          loading: false,
          error: message(err, "Failed to read the file"),
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, relPath, ref, enabled]);

  return state;
}

export interface Eprj3DiffState {
  diff: Eprj3GitDiff;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** EDA-aware diff for the project (optionally one file / one commit pair). */
export function useEprj3Diff(
  projectDir: string | null,
  opts: { baseRef?: string; headRef?: string; relPath?: string; enabled?: boolean } = {},
): Eprj3DiffState {
  const { baseRef = "", headRef = "", relPath = "", enabled = true } = opts;
  const [diff, setDiff] = useState<Eprj3GitDiff>(() => emptyEprj3GitDiff());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir || !enabled) {
      setDiff(emptyEprj3GitDiff());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.eprj3.gitDiff({
          projectDir,
          baseRef: baseRef || undefined,
          headRef: headRef || undefined,
          relPath: relPath || undefined,
        });
        if (cancelled) return;
        setDiff(normalizeEprj3GitDiff(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setDiff(emptyEprj3GitDiff());
        setError(message(err, "Failed to read the semantic diff"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, baseRef, headRef, relPath, enabled, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { diff, loading, error, reload };
}

export interface Eprj3HistoryState {
  history: Eprj3GitHistory;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Commit timeline with per-commit EDA stats. */
export function useEprj3History(
  projectDir: string | null,
  opts: { limit?: number; enabled?: boolean } = {},
): Eprj3HistoryState {
  const { limit = 30, enabled = true } = opts;
  const [history, setHistory] = useState<Eprj3GitHistory>(() => emptyEprj3GitHistory());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir || !enabled) {
      setHistory(emptyEprj3GitHistory());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.eprj3.gitHistory(projectDir, limit);
        if (cancelled) return;
        setHistory(normalizeEprj3GitHistory(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setHistory(emptyEprj3GitHistory());
        setError(message(err, "Failed to read the commit history"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, limit, enabled, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { history, loading, error, reload };
}

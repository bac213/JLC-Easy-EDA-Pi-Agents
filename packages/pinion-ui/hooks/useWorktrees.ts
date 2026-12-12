"use client";

import { useCallback, useEffect, useState } from "react";
import { pinion } from "@/lib/client";
import { normalizeEprj3GitDiff, type Eprj3GitDiff } from "@/lib/eda/eprj3";
import {
  emptyWorktreeList,
  emptyWorktreeScore,
  normalizeWorktreeList,
  normalizeWorktreeScore,
  type WorktreeList,
  type WorktreeScore,
} from "@/lib/eda/worktree";

/**
 * Worktree 选优台 data hooks (M2-B).
 *
 * Every call goes through `pinion.eda.worktrees` (the `/api/eda/worktrees`
 * daemon proxy) and degrades gracefully: a stopped daemon resolves to an empty
 * payload plus a readable `error`, never an exception inside render.
 */

function message(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export interface WorktreeListState {
  list: WorktreeList;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Candidate worktrees of one project. */
export function useWorktreeList(projectDir: string | null): WorktreeListState {
  const [list, setList] = useState<WorktreeList>(() => emptyWorktreeList());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir) {
      setList(emptyWorktreeList());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.worktrees.list(projectDir);
        if (cancelled) return;
        setList(normalizeWorktreeList(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setList(emptyWorktreeList());
        setError(message(err, "Failed to read the worktrees"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { list, loading, error, reload };
}

export interface WorktreeScoreState {
  score: WorktreeScore;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Quantified score card of one candidate against the main branch. */
export function useWorktreeScore(projectDir: string | null, name: string | null): WorktreeScoreState {
  const [score, setScore] = useState<WorktreeScore>(() => emptyWorktreeScore());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir || !name) {
      setScore(emptyWorktreeScore());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.worktrees.score(projectDir, name);
        if (cancelled) return;
        setScore(normalizeWorktreeScore(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setScore(emptyWorktreeScore());
        setError(message(err, "Failed to read the score card"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, name, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { score, loading, error, reload };
}

export interface WorktreeDiffState {
  diff: Eprj3GitDiff;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Semantic diff inside one worktree (base = main branch, head = its files). */
export function useWorktreeDiff(
  projectDir: string | null,
  name: string | null,
  opts: { baseRef?: string; relPath?: string; enabled?: boolean } = {},
): WorktreeDiffState {
  const { baseRef = "", relPath = "", enabled = true } = opts;
  const [diff, setDiff] = useState<Eprj3GitDiff>(() => normalizeEprj3GitDiff(null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!projectDir || !name || !enabled) {
      setDiff(normalizeEprj3GitDiff(null));
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.worktrees.diff({
          projectDir,
          name,
          baseRef: baseRef || undefined,
          relPath: relPath || undefined,
        });
        if (cancelled) return;
        setDiff(normalizeEprj3GitDiff(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setDiff(normalizeEprj3GitDiff(null));
        setError(message(err, "Failed to read the worktree diff"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectDir, name, baseRef, relPath, enabled, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { diff, loading, error, reload };
}

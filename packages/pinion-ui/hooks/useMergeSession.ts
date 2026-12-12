"use client";

import { useCallback, useEffect, useState } from "react";
import { pinion } from "@/lib/client";
import {
  emptyMergeComparison,
  emptyMergeFileDiff,
  normalizeMergeComparison,
  normalizeMergeFileDiff,
  type MergeComparison,
  type MergeFileDiff,
} from "@/lib/eda/merge";

/**
 * 文件级合并工作台 data hooks (M2-B).
 *
 * Every call goes through pinion.eda.merge (the /api/eda/migration/merge daemon
 * proxy) and degrades gracefully: a stopped daemon resolves to an empty payload
 * plus a readable error, never an exception inside render.
 */

function message(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export interface MergeComparisonState {
  comparison: MergeComparison;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Four-state file comparison of one merge session. */
export function useMergeComparison(sessionId: string | null): MergeComparisonState {
  const [comparison, setComparison] = useState<MergeComparison>(() => emptyMergeComparison());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!sessionId) {
      setComparison(emptyMergeComparison());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.merge.files(sessionId);
        if (cancelled) return;
        setComparison(normalizeMergeComparison(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setComparison(emptyMergeComparison());
        setError(message(err, "Failed to compare the two sides"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { comparison, loading, error, reload };
}

export interface MergeFileDiffState {
  diff: MergeFileDiff;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** Semantic diff of one file: local on the left, incoming on the right. */
export function useMergeFileDiff(
  sessionId: string | null,
  relPath: string | null,
): MergeFileDiffState {
  const [diff, setDiff] = useState<MergeFileDiff>(() => emptyMergeFileDiff());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState(0);

  useEffect(() => {
    if (!sessionId || !relPath) {
      setDiff(emptyMergeFileDiff());
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const raw = await pinion.eda.merge.diff(sessionId, relPath);
        if (cancelled) return;
        setDiff(normalizeMergeFileDiff(raw));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setDiff(emptyMergeFileDiff());
        setError(message(err, "Failed to read the file diff"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, relPath, token]);

  const reload = useCallback(() => setToken((t) => t + 1), []);
  return { diff, loading, error, reload };
}

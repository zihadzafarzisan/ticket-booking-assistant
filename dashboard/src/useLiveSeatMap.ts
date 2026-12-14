import { useEffect, useState } from "react";
import { fetchLiveSeatMap } from "./api";
import type { LiveSeatMapLayout } from "./types";

const seatMapCache = new Map<string, LiveSeatMapLayout>();

export function useLiveSeatMap(ref?: {
  seatMapId?: string;
  hallId?: string;
  showId?: string;
}): {
  seatMap: LiveSeatMapLayout | null;
  loading: boolean;
  error: string;
} {
  const seatMapId = ref?.seatMapId?.trim() || "";
  const hallId = !seatMapId ? ref?.hallId?.trim() || "" : "";
  const showId = !seatMapId && !hallId ? ref?.showId?.trim() || "" : "";
  const cacheKey = seatMapId
    ? `map:${seatMapId}`
    : hallId
      ? `hall:${hallId}`
      : showId
        ? `show:${showId}`
        : "";

  const [seatMap, setSeatMap] = useState<LiveSeatMapLayout | null>(() =>
    cacheKey ? (seatMapCache.get(cacheKey) ?? null) : null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!cacheKey) {
      setSeatMap(null);
      setLoading(false);
      setError("");
      return;
    }

    const cached = seatMapCache.get(cacheKey);
    if (cached) {
      setSeatMap(cached);
      setLoading(false);
      setError("");
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError("");
    setSeatMap(null);

    fetchLiveSeatMap({
      ...(seatMapId ? { seatMapId } : {}),
      ...(hallId ? { hallId } : {}),
      ...(showId ? { showId } : {}),
    })
      .then((layout) => {
        if (cancelled) return;
        seatMapCache.set(cacheKey, layout);
        if (layout.seatMapId) {
          seatMapCache.set(`map:${layout.seatMapId}`, layout);
        }
        setSeatMap(layout);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(
          (err as Error).message || "Could not load the real hall seat map.",
        );
        setSeatMap(null);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, seatMapId, hallId, showId]);

  return { seatMap, loading, error };
}

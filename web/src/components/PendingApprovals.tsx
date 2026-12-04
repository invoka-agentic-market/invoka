"use client";

import { useEffect, useState } from "react";

/**
 * "Open approvals →" when the lab's governed account has top-up requests waiting for the owner.
 * Renders nothing otherwise. Reads /api/approvals?summary=1; `refreshKey` re-reads it (e.g. after a run).
 */
export function PendingApprovals({ refreshKey }: { refreshKey?: unknown }) {
  const [ids, setIds] = useState<string[]>([]);

  useEffect(() => {
    let live = true;
    fetch("/api/approvals?summary=1", { cache: "no-store" })
      .then((res) => res.json())
      .then((data: { pending?: { id: string }[] }) => live && setIds((data.pending ?? []).map((p) => p.id)))
      .catch(() => live && setIds([]));
    return () => {
      live = false;
    };
  }, [refreshKey]);

  if (ids.length === 0) return null;
  return (
    <p className="flex items-center justify-between gap-2 rounded-lg border border-violet-900 bg-violet-950/30 px-2.5 py-1.5 text-[11px] text-violet-200">
      <span>
        {ids.length === 1 ? `Top-up request #${ids[0]} is` : `${ids.length} top-up requests are`} waiting for the owner.
      </span>
      <a href="/approvals" className="shrink-0 text-violet-300 hover:underline">
        Open approvals →
      </a>
    </p>
  );
}

"use client";

import { useEffect, useState } from "react";
import { listArtworks } from "@/lib/api";
import { formatClock } from "@/lib/format";
import type { ArtworkItem, RecorderStatus } from "@/lib/types";
import RecorderCard from "@/components/recordings/RecorderCard";
import { Modal } from "@/components/ui";

// Keep the mic and monitors mounted while operating the shared recorder.
export default function StudioRecorder({ status }: { status: RecorderStatus | null }) {
  const [open, setOpen] = useState(false);
  const [artworks, setArtworks] = useState<ArtworkItem[]>([]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    listArtworks()
      .then(({ items }) => { if (active) setArtworks(items); })
      .catch(() => { if (active) setArtworks([]); });
    return () => { active = false; };
  }, [open]);

  const recording = status?.recording;
  // StudioConsole renders on each tick of the station clock.
  const elapsed = status?.startedAt ? (Date.now() - Date.parse(status.startedAt)) / 1000 : 0;
  return (
    <>
      <button
        className={`${recording ? "btn-danger" : "btn-ghost"} px-2 py-1 text-xs tabular-nums`}
        aria-label="Open studio recorder"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        {recording ? `● ${status.scheduled ? "AUTO " : ""}REC ${formatClock(elapsed)}` : "● Recorder"}
      </button>
      {open && (
        <Modal title="Studio recording" wide onClose={() => setOpen(false)}>
          <RecorderCard artworks={artworks} canManageArtwork={false} />
          <p className="text-xs text-slate-400">
            {recording && "Closing this window keeps the recorder running. "}Find saved shows in Recordings.
          </p>
        </Modal>
      )}
    </>
  );
}

"use client";

import { useEffect, useState } from "react";
import { decodeJwt } from "./token";

export const LEAD_STEP_MS = 50;
export const MAX_LEAD_MS = 4000;

function validLead(value: number) {
  return Number.isFinite(value) && value >= 0 && value <= MAX_LEAD_MS;
}

const FALLBACK_LEAD_MS = 1650;
const configured = Number(process.env.NEXT_PUBLIC_AIR_LATENCY_MS || FALLBACK_LEAD_MS);
export const DEFAULT_LEAD_MS = validLead(configured) ? configured : FALLBACK_LEAD_MS;

// The headphones and the amber cue use the same clock. Never change the
// station position, or run off the end of the current file to meet a lead.
export function cuePosition(position: number, duration: number, leadMs: number) {
  return Math.min(duration > 0 ? duration : Infinity, position + leadMs / 1000);
}

export function formatLead(ms: number) {
  return (ms / 1000).toFixed(2) + " s";
}

// Timing varies by device and DJ. Keep this preference in this browser,
// scoped to the signed-in account and independent of token renewal.
export function useDeckLead(token: string | null) {
  const id = token && decodeJwt(token)?.sub;
  const key = id ? `rk_studio_deck_lead_ms:${id}` : null;
  const [leadMs, setLeadMs] = useState(DEFAULT_LEAD_MS);

  useEffect(() => {
    let saved = null;
    try {
      if (key) saved = localStorage.getItem(key);
    } catch {
      // The monitor also works in browsers with storage disabled.
    }
    setLeadMs(saved?.trim() && validLead(Number(saved)) ? Number(saved) : DEFAULT_LEAD_MS);
  }, [key]);

  function changeLead(ms: number) {
    if (!validLead(ms)) return;
    setLeadMs(ms);
    try {
      if (!key) return;
      if (ms === DEFAULT_LEAD_MS) localStorage.removeItem(key);
      else localStorage.setItem(key, String(ms));
    } catch {
      // Retain the adjustment for this session.
    }
  }

  return { leadMs, changeLead };
}

"use client";

import { useCallback, useEffect, useState } from "react";
import {
  getLiveAccess,
  getPlayoutStatus,
  getQueue,
  getRecorder,
  getScheduleNow,
  getStudioState,
} from "./api";
import { subscribeStudio } from "./ws";
import { useAuth } from "./auth";
import type {
  LiveAccess,
  PlayoutStatus,
  QueueState,
  RecorderStatus,
  ScheduleNow,
  StudioState,
} from "./types";

// Combines the studio's live data sources:
//   - GET /api/v1/queue + WS queue:update -> queue panel + now-playing
//   - GET /api/v1/studio/session + WS studio:state -> ON AIR / mode / levels
//   - poll GET /api/v1/playout/status -> listeners / autopilot / source
//   - GET /api/v1/schedule/now + WS schedule:now -> current show (Phase 7),
//     re-checking whether this user may go live when it changes
export function useStudioRealtime() {
  const { token, role } = useAuth();
  const canRecord = role === "admin" || role === "dj";
  const [recorder, setRecorder] = useState<RecorderStatus | null>(null);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [studio, setStudio] = useState<StudioState | null>(null);
  const [status, setStatus] = useState<PlayoutStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [schedule, setSchedule] = useState<ScheduleNow | null>(null);
  const [access, setAccess] = useState<LiveAccess | null>(null);

  const refreshQueue = useCallback(async () => {
    try {
      setQueue(await getQueue());
    } catch {
      // best-effort
    }
  }, []);

  const refreshStudio = useCallback(async () => {
    try {
      setStudio(await getStudioState());
    } catch {
      // best-effort
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await getPlayoutStatus());
    } catch {
      // best-effort
    }
  }, []);

  const refreshAccess = useCallback(async () => {
    try {
      setAccess(await getLiveAccess());
    } catch {
      // best-effort
    }
  }, []);

  useEffect(() => {
    // A reconnect doesn't replay events missed while the socket was down.
    let online = false;
    let opened = false;
    const refreshAll = () => {
      refreshQueue();
      refreshStudio();
      refreshStatus();
      refreshAccess();
      getScheduleNow().then(setSchedule).catch(() => {});
      if (canRecord) getRecorder().then(setRecorder).catch(() => {});
    };
    refreshAll();
    const statusTimer = setInterval(() => {
      if (online) refreshStatus();
      else refreshAll();
    }, 5000);

    const dispose = subscribeStudio(
      (msg) => {
        if (msg.event === "queue:update") {
          setQueue(msg.data as QueueState);
        } else if (msg.event === "studio:state") {
          setStudio(msg.data as StudioState);
        } else if (msg.event === "recorder:state" && canRecord) {
          setRecorder(msg.data as RecorderStatus);
        } else if (msg.event === "schedule:now") {
          setSchedule(msg.data as ScheduleNow);
          refreshAccess();
        }
      },
      {
        token,
        onOpen: () => {
          online = true;
          setConnected(true);
          if (opened) refreshAll();
          opened = true;
        },
        onClose: () => {
          online = false;
          setConnected(false);
        },
      }
    );

    return () => {
      clearInterval(statusTimer);
      dispose();
    };
  }, [token, canRecord, refreshQueue, refreshStudio, refreshStatus, refreshAccess]);

  return {
    queue,
    recorder,
    studio,
    status,
    connected,
    schedule,
    access,
    refreshQueue,
    refreshStudio,
    refreshStatus,
  };
}

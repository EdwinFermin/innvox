"use client";

import * as React from "react";
import { Clock3 } from "lucide-react";

import { getSystemClock } from "@/actions/system-clock";
import { cn } from "@/lib/utils";
import { getSystemNow, getSystemTimeZone, setSystemClock } from "@/utils/dates";

const RESYNC_MIN_INTERVAL_MS = 60_000;
const TICK_INTERVAL_MS = 15_000;
const DEVICE_DRIFT_WARNING_MS = 5 * 60_000;

let appliedServerNow: number | null = null;
let lastSyncAt = 0;
let deviceDriftMs = 0;
const listeners = new Set<() => void>();

function notify() {
  listeners.forEach((listener) => listener());
}

function applyClock(timeZone: string, offsetMs: number) {
  setSystemClock({ timeZone, offsetMs });
  deviceDriftMs = offsetMs;
  notify();
}

function applyServerRender(serverNow: number, timeZone: string) {
  if (appliedServerNow === serverNow) return;
  appliedServerNow = serverNow;

  const offsetMs = typeof window === "undefined" ? 0 : serverNow - Date.now();
  setSystemClock({ timeZone, offsetMs });
  deviceDriftMs = offsetMs;
}

async function resync() {
  const startedAt = Date.now();
  if (startedAt - lastSyncAt < RESYNC_MIN_INTERVAL_MS && lastSyncAt <= startedAt) {
    return;
  }
  lastSyncAt = startedAt;

  try {
    const { now, timeZone } = await getSystemClock();
    const finishedAt = Date.now();
    applyClock(timeZone, now - (startedAt + finishedAt) / 2);
    lastSyncAt = finishedAt;
  } catch {
    lastSyncAt = 0;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const interval = window.setInterval(listener, TICK_INTERVAL_MS);

  return () => {
    listeners.delete(listener);
    window.clearInterval(interval);
  };
}

function getLabelSnapshot() {
  const label = new Intl.DateTimeFormat("es-DO", {
    timeZone: getSystemTimeZone(),
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  }).format(getSystemNow());
  const drifted = Math.abs(deviceDriftMs) > DEVICE_DRIFT_WARNING_MS;

  return `${drifted ? "1" : "0"}|${label}`;
}

function getServerLabelSnapshot() {
  return null;
}

export function SystemClockProvider({
  serverNow,
  timeZone,
  children,
}: {
  serverNow: number;
  timeZone: string;
  children: React.ReactNode;
}) {
  // Applied during render so that children read the system date on their
  // first render (date filters initialise their state from it).
  applyServerRender(serverNow, timeZone);

  React.useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void resync();
    };

    void resync();
    window.addEventListener("focus", onVisible);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.removeEventListener("focus", onVisible);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  return <>{children}</>;
}

export function SystemClockBadge({ className }: { className?: string }) {
  const snapshot = React.useSyncExternalStore(
    subscribe,
    getLabelSnapshot,
    getServerLabelSnapshot,
  );

  if (!snapshot) return null;

  const drifted = snapshot.startsWith("1");
  const label = snapshot.slice(2);

  return (
    <div
      className={cn(
        "items-center gap-1.5 rounded-full border border-border/70 bg-background/80 px-3 py-1.5 text-xs font-medium tabular-nums text-muted-foreground",
        drifted && "border-amber-500/50 text-amber-700 dark:text-amber-400",
        className,
      )}
      title={
        drifted
          ? `Fecha del sistema (${getSystemTimeZone()}). El reloj de este equipo no coincide; se usa la fecha del sistema.`
          : `Fecha del sistema (${getSystemTimeZone()})`
      }
    >
      <Clock3 className="size-3.5" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

"use client";

import * as React from "react";
import { DashboardHero } from "@/components/dashboard/dashboard-hero";
import { BusinessWidgets } from "@/components/dashboard/business-widgets";
import { ChartAreaInteractive } from "@/components/dashboard/chart-area-interactive";
import { DashboardHomeLoading } from "@/components/dashboard/dashboard-loading";
import { AttentionPanel } from "@/components/dashboard/attention-panel";
import { QuickActionBar } from "@/components/dashboard/quick-actions";

export function DashboardHomeContent() {
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
  }, []);

  return (
    <div className="@container/main flex flex-1 flex-col gap-4">
      <h1 className="sr-only">Inicio</h1>
      {/* Outside the loading gate: shortcuts never wait for the figures. */}
      <QuickActionBar />
      {mounted ? (
        <div className="dashboard-grid py-1 md:gap-6 md:py-2">
          <DashboardHero />
          <AttentionPanel />
          <ChartAreaInteractive />
          <BusinessWidgets />
        </div>
      ) : (
        <DashboardHomeLoading />
      )}
    </div>
  );
}

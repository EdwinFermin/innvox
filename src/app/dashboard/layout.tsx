import { AppSidebar } from "@/components/ui/app-sidebar";
import {
  CommandPalette,
  CommandPaletteTrigger,
} from "@/components/dashboard/command-palette";
import {
  QuickActionDialogs,
  QuickActionMenu,
} from "@/components/dashboard/quick-actions";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Separator } from "@/components/ui/separator";
import { ReactNode } from "react";
import { DynamicBreadcrumb } from "@/components/ui/dynamic-breadcrumb";
import { requireAuth } from "@/lib/auth/guards";
import { getSystemClockSnapshot } from "@/lib/system-clock";
import {
  SystemClockBadge,
  SystemClockProvider,
} from "@/components/dashboard/system-clock";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  await requireAuth();
  const systemClock = await getSystemClockSnapshot();

  return (
    <SystemClockProvider serverNow={systemClock.now} timeZone={systemClock.timeZone}>
    <SidebarProvider>
      <a
        href="#main-content"
        className="sr-only rounded-full bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50"
      >
        Saltar al contenido
      </a>
      <AppSidebar />
      <SidebarInset className="dashboard-shell overflow-x-clip bg-background">
        <CommandPalette />
        <QuickActionDialogs />
        <header className="bg-background px-3 md:sticky md:top-0 md:z-20 pt-3 sm:px-4 lg:px-5">
          <div className="dashboard-panel flex min-h-14 items-center gap-3 px-4 py-3 sm:px-5">
            <SidebarTrigger className="size-9 rounded-full border border-border/70 bg-background/80" />
            <Separator orientation="vertical" className="mr-1 hidden h-5 sm:block" />
            <CommandPaletteTrigger />
            <div className="min-w-0 flex-1">
              <DynamicBreadcrumb />
            </div>
            <SystemClockBadge className="hidden lg:flex" />
            <QuickActionMenu placement="header" />
          </div>
        </header>

        <main
          id="main-content"
          className="flex min-w-0 flex-1 flex-col gap-5 bg-background px-3 pb-24 pt-5 sm:px-4 md:pb-5 lg:px-5 lg:py-6"
        >
          {children}
        </main>
        <QuickActionMenu placement="floating" />
      </SidebarInset>
    </SidebarProvider>
    </SystemClockProvider>
  );
}

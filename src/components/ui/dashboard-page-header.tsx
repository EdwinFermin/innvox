import * as React from "react";
import { cn } from "@/lib/utils";

type DashboardPageHeaderStat = {
  label: string;
  value: string;
  tone?: "neutral" | "positive" | "warning";
};

type DashboardPageHeaderProps = {
  eyebrow?: string;
  title: string;
  description: string;
  stats?: DashboardPageHeaderStat[];
  actions?: React.ReactNode;
  className?: string;
};

export function DashboardPageHeader({
  eyebrow,
  title,
  description,
  stats = [],
  actions,
  className,
}: DashboardPageHeaderProps) {
  return (
    <section
      className={cn(
        "dashboard-panel px-5 py-5 sm:px-6 sm:py-6",
        className,
      )}
    >
      <div className="flex flex-col gap-5 xl:flex-row xl:items-end xl:justify-between">
        <div className="min-w-0 max-w-2xl space-y-1">
          {eyebrow ? (
            <p className="text-sm text-muted-foreground">{eyebrow}</p>
          ) : null}
          <div className="space-y-2">
            <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl text-foreground">
              {title}
            </h1>
            <p className="max-w-2xl text-sm leading-6 text-muted-foreground sm:text-[15px]">
              {description}
            </p>
          </div>
        </div>

        <div className="flex w-full flex-col gap-3 xl:w-auto xl:min-w-[20rem] xl:items-end">
          {actions ? <div className="flex w-full flex-wrap gap-2 xl:justify-end">{actions}</div> : null}
          {stats.length ? (
            <dl className="flex w-full flex-wrap gap-x-8 gap-y-3 xl:w-auto xl:justify-end">
              {stats.map((stat) => (
                <div key={stat.label} className="min-w-0">
                  <dt className="text-sm text-muted-foreground">{stat.label}</dt>
                  <dd
                    className={cn(
                      "truncate text-lg font-semibold tabular-nums text-foreground",
                      stat.tone === "positive" && "text-emerald-700 dark:text-emerald-400",
                      stat.tone === "warning" && "text-amber-700 dark:text-amber-400",
                    )}
                  >
                    {stat.value}
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
        </div>
      </div>
    </section>
  );
}

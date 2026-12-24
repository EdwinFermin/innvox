import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export function DashboardChartSkeleton({
  className = "h-[320px]",
}: {
  className?: string;
}) {
  return (
    <Card className="overflow-hidden border-border/60">
      <CardHeader className="space-y-3">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </CardHeader>
      <CardContent>
        <Skeleton className={`w-full ${className}`} />
      </CardContent>
    </Card>
  );
}

export function DashboardWidgetsSkeleton() {
  // Mirrors BusinessWidgets' columns so the skeleton-to-content swap does not
  // shift the layout.
  return (
    <div className="grid grid-cols-1 gap-4 xl:grid-cols-5 lg:gap-5">
      <Skeleton className="h-96 rounded-2xl xl:col-span-3" />
      <Skeleton className="h-96 rounded-2xl xl:col-span-2" />
    </div>
  );
}

export function DashboardHomeLoading() {
  return (
    <div className="dashboard-grid py-1 md:gap-6 md:py-2">
      <Skeleton className="h-56 rounded-2xl" />
      <Skeleton className="h-28 rounded-2xl" />
      <Skeleton className="h-64 rounded-2xl" />
      <DashboardChartSkeleton />
    </div>
  );
}

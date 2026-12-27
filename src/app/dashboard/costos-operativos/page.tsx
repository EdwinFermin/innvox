"use client";

import * as React from "react";
import {
  ColumnDef,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowUpDown, MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { es } from "date-fns/locale";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SpinnerLabel } from "@/components/ui/spinner-label";
import { TablePageSize } from "@/components/ui/table-page-size";
import { DashboardPageHeader } from "@/components/ui/dashboard-page-header";
import { useAuthStore } from "@/store/auth";
import { useBranches } from "@/hooks/use-branches";
import { useExpenseTypes } from "@/hooks/use-expense-types";
import { useOperatingCosts } from "@/hooks/use-operating-costs";
import {
  deleteOperatingCost,
  toggleOperatingCostActive,
} from "@/actions/operating-costs";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { formatDateOnly } from "@/utils/dates";
import { OperatingCost } from "@/types/operating-cost.types";
import { NewOperatingCostDialog } from "./components/new-operating-cost-dialog";
import { OperatingCostExpenseDialog } from "./components/operating-cost-expense-dialog";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatAmount(amount: number, currency: string) {
  return new Intl.NumberFormat("es-DO", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(amount);
}

const frequencyLabel: Record<string, string> = {
  weekly: "Semanal",
  biweekly: "Quincenal",
  monthly: "Mensual",
  custom: "Personalizado",
};

// ---------------------------------------------------------------------------
// Cost Columns
// ---------------------------------------------------------------------------

const getCostColumns = (
  branchNameById: Record<string, string>,
  expenseTypeNameById: Record<string, string>,
  canDelete: boolean,
  onToggleActive: (id: string, isActive: boolean) => void,
  onDelete: (id: string) => Promise<void>,
  onEdit: (cost: OperatingCost) => void,
  onRecordExpense: (cost: OperatingCost) => void,
): ColumnDef<OperatingCost>[] => [
  {
    accessorKey: "friendly_id",
    header: "Codigo",
    cell: ({ row }) => (
      <div className="text-muted-foreground max-w-[140px] truncate font-mono text-xs">
        {row.original.friendly_id}
      </div>
    ),
  },
  {
    accessorKey: "branch_id",
    header: "Sucursal",
    cell: ({ row }) => (
      <div className="truncate">{branchNameById[row.original.branch_id] || "-"}</div>
    ),
  },
  {
    accessorKey: "name",
    header: "Nombre",
    cell: ({ row }) => (
      <div className="font-medium">{row.original.name}</div>
    ),
  },
  {
    accessorKey: "expense_type_id",
    header: "Tipo de gasto",
    cell: ({ row }) => (
      <div className="truncate">{expenseTypeNameById[row.original.expense_type_id] || "-"}</div>
    ),
  },
  {
    accessorKey: "default_amount",
    header: ({ column }) => (
      <Button
        variant="ghost"
        className="w-full justify-end px-0 hover:bg-transparent"
        onClick={() => column.toggleSorting(column.getIsSorted() === "asc")}
      >
        Monto
        <ArrowUpDown className="ml-2 h-4 w-4" />
      </Button>
    ),
    cell: ({ row }) => (
      <div className="text-right font-medium">
        {formatAmount(row.original.default_amount, row.original.currency)}
      </div>
    ),
  },
  {
    accessorKey: "frequency",
    header: "Frecuencia",
    cell: ({ row }) => (
      <Badge variant="outline">{frequencyLabel[row.original.frequency] || row.original.frequency}</Badge>
    ),
  },
  {
    accessorKey: "last_expense_date",
    header: "Último gasto",
    cell: ({ row }) =>
      row.original.last_expense_date ? (
        <div>
          <div>{formatDateOnly(row.original.last_expense_date, "d MMM yyyy", es)}</div>
          <div className="text-xs text-muted-foreground">
            {formatAmount(row.original.last_expense_amount ?? 0, row.original.currency)}
          </div>
        </div>
      ) : (
        <span className="text-muted-foreground">Sin gastos</span>
      ),
  },
  {
    accessorKey: "month_total",
    header: () => <div className="text-right">Este mes</div>,
    cell: ({ row }) => (
      <div className="text-right">
        {row.original.month_count > 0 ? (
          <>
            <div className="font-medium">{formatAmount(row.original.month_total, row.original.currency)}</div>
            {row.original.month_count > 1 ? (
              <div className="text-xs text-muted-foreground">{row.original.month_count} gastos</div>
            ) : null}
          </>
        ) : (
          <span className="text-muted-foreground">Sin registrar</span>
        )}
      </div>
    ),
  },
  {
    accessorKey: "is_active",
    header: "Estado",
    cell: ({ row }) => (
      <Badge
        variant="outline"
        className={
          row.original.is_active
            ? "border-transparent bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-400"
            : "border-transparent bg-slate-200 text-slate-700 dark:bg-muted dark:text-muted-foreground"
        }
      >
        {row.original.is_active ? "Activo" : "Inactivo"}
      </Badge>
    ),
  },
  {
    id: "actions",
    header: () => <div className="text-right">Acciones</div>,
    cell: ({ row }) => {
      const cost = row.original;
      return (
        <div className="flex items-center justify-end gap-1">
          <Button
            variant="outline"
            size="sm"
            className="rounded-xl"
            disabled={!cost.is_active}
            onClick={() => onRecordExpense(cost)}
          >
            Registrar gasto
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" className="h-8 w-8 p-0">
                <span className="sr-only">Abrir menu</span>
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Acciones</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => onEdit(cost)}>
                Editar
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => onToggleActive(cost.id, !cost.is_active)}>
                {cost.is_active ? "Desactivar" : "Activar"}
              </DropdownMenuItem>
              {canDelete ? (
                <ConfirmDialog
                  title="Eliminar costo operativo"
                  description={`Se eliminará "${cost.name}". Los gastos ya registrados se conservan, sin el enlace a este costo.`}
                  confirmLabel="Eliminar"
                  cancelLabel="Cancelar"
                  onConfirm={async () => await onDelete(cost.id)}
                >
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={(e) => e.preventDefault()}
                  >
                    Eliminar
                  </DropdownMenuItem>
                </ConfirmDialog>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      );
    },
  },
];

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function OperatingCostsPage() {
  const { user } = useAuthStore();
  const userId = user?.id ?? "";
  const isAdmin = can(user?.type, PERMISSIONS.settingsManage);
  const canView = can(user?.type, PERMISSIONS.treasuryView);
  const canDeleteItems = can(user?.type, PERMISSIONS.dataDelete);
  const allowedBranchIds = user?.type === "USER" ? user?.branch_ids : undefined;

  const queryClient = useQueryClient();

  const { data: branches } = useBranches(userId, allowedBranchIds);
  const { data: expenseTypes } = useExpenseTypes(userId);
  const { data: operatingCosts, isLoading: costsLoading } = useOperatingCosts(userId);

  // Filters
  const [branchFilter, setBranchFilter] = React.useState("ALL");
  const [statusFilter, setStatusFilter] = React.useState("ALL");
  const [searchTerm, setSearchTerm] = React.useState("");

  // Edit state
  const [editingCost, setEditingCost] = React.useState<OperatingCost | null>(null);
  const [editDialogOpen, setEditDialogOpen] = React.useState(false);

  // Expense being recorded from a cost
  const [expenseCost, setExpenseCost] = React.useState<OperatingCost | null>(null);

  // Memos
  const branchNameById = React.useMemo(
    () =>
      branches.reduce<Record<string, string>>((acc, branch) => {
        acc[branch.id] = `${branch.name} (${branch.code})`;
        return acc;
      }, {}),
    [branches],
  );

  const expenseTypeNameById = React.useMemo(
    () =>
      expenseTypes.reduce<Record<string, string>>((acc, type) => {
        acc[type.id] = type.name;
        return acc;
      }, {}),
    [expenseTypes],
  );

  // Filtered costs
  const filteredCosts = React.useMemo(() => {
    return operatingCosts.filter((cost) => {
      if (branchFilter !== "ALL" && cost.branch_id !== branchFilter) return false;
      if (statusFilter === "active" && !cost.is_active) return false;
      if (statusFilter === "inactive" && cost.is_active) return false;
      if (searchTerm) {
        const s = searchTerm.toLowerCase();
        if (
          !cost.name.toLowerCase().includes(s) &&
          !cost.friendly_id.toLowerCase().includes(s)
        )
          return false;
      }
      return true;
    });
  }, [operatingCosts, branchFilter, statusFilter, searchTerm]);

  // Handlers
  const handleToggleActive = React.useCallback(
    async (id: string, isActive: boolean) => {
      try {
        await toggleOperatingCostActive(id, isActive);
        await queryClient.invalidateQueries({ queryKey: ["operatingCosts"] });
        toast.success(isActive ? "Costo operativo activado" : "Costo operativo desactivado");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Error al cambiar estado");
      }
    },
    [queryClient],
  );

  const handleDelete = React.useCallback(
    async (id: string) => {
      try {
        await deleteOperatingCost(id);
        await queryClient.invalidateQueries({ queryKey: ["operatingCosts"] });
        toast.success("Costo operativo eliminado");
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Error al eliminar");
        throw error;
      }
    },
    [queryClient],
  );

  // Cost columns
  const costColumns = React.useMemo(
    () =>
      getCostColumns(
        branchNameById,
        expenseTypeNameById,
        canDeleteItems,
        handleToggleActive,
        handleDelete,
        (cost: OperatingCost) => {
          setEditingCost(cost);
          setEditDialogOpen(true);
        },
        setExpenseCost,
      ).filter((column) => isAdmin || column.id !== "actions"),
    [branchNameById, expenseTypeNameById, isAdmin, canDeleteItems, handleToggleActive, handleDelete],
  );

  // Tables
  const [costSorting, setCostSorting] = React.useState<SortingState>([]);
  const costTable = useReactTable({
    data: filteredCosts,
    columns: costColumns,
    onSortingChange: setCostSorting,
    getCoreRowModel: getCoreRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    state: { sorting: costSorting },
  });

  // Stats
  const activeCosts = operatingCosts.filter((cost) => cost.is_active);
  const unpaidThisMonth = activeCosts.filter((cost) => cost.month_count === 0).length;
  const spentThisMonth = (["DOP", "USD"] as const)
    .map((currency) => ({
      currency,
      total: operatingCosts
        .filter((cost) => cost.currency === currency)
        .reduce((sum, cost) => sum + cost.month_total, 0),
    }))
    .filter(({ currency, total }) => currency === "DOP" || total > 0)
    .map(({ currency, total }) => formatAmount(total, currency))
    .join(" · ");

  const isLoading = !userId || costsLoading;

  if (!canView) {
    return (
      <div className="dashboard-grid w-full">
        <DashboardPageHeader
          title="Costos operativos"
          description="No tienes permisos para acceder a esta sección."
        />
      </div>
    );
  }

  return (
    <div className="dashboard-grid w-full">
      <DashboardPageHeader
        title="Costos operativos"
        description="Los costos recurrentes de cada sucursal y lo que se ha gastado en ellos. Registra el gasto de un costo cuando lo pagues."
        stats={[
          { label: "Costos activos", value: String(activeCosts.length) },
          { label: "Gastado este mes", value: spentThisMonth },
          { label: "Sin gasto este mes", value: String(unpaidThisMonth) },
        ]}
        actions={isAdmin ? <NewOperatingCostDialog /> : undefined}
      />

      {/* Filters */}
      <div className="dashboard-panel grid gap-3 p-4 sm:grid-cols-3">
        <div className="space-y-1">
          <label className="text-sm font-medium text-foreground">Buscar</label>
          <Input
            aria-label="Buscar costos"
            placeholder="Buscar por nombre o codigo…"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="h-11 rounded-2xl border-border/70 bg-background/80"
          />
        </div>
        <div className="space-y-1">
          <label className="text-sm font-medium text-foreground">Sucursal</label>
          <Select value={branchFilter} onValueChange={setBranchFilter}>
            <SelectTrigger className="h-11 w-full rounded-2xl border-border/70 bg-background px-3 text-sm data-[size=default]:h-11">
              <SelectValue placeholder="Todas" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Todas</SelectItem>
              {branches.map((branch) => (
                <SelectItem key={branch.id} value={branch.id}>
                  {branch.name} ({branch.code})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <label className="text-sm font-medium text-foreground">Estado</label>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="h-11 w-full rounded-2xl border-border/70 bg-background px-3 text-sm data-[size=default]:h-11">
              <SelectValue placeholder="Todos" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">Todos</SelectItem>
              <SelectItem value="active">Activos</SelectItem>
              <SelectItem value="inactive">Inactivos</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

          <div className="dashboard-table-frame">
            <Table>
              <TableHeader>
                {costTable.getHeaderGroups().map((headerGroup) => (
                  <TableRow key={headerGroup.id}>
                    {headerGroup.headers.map((header) => (
                      <TableHead key={header.id}>
                        {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                      </TableHead>
                    ))}
                  </TableRow>
                ))}
              </TableHeader>
              <TableBody>
                {isLoading ? (
                  <TableRow>
                    <TableCell colSpan={costColumns.length} className="h-24">
                      <div className="flex justify-center items-center h-full">
                        <SpinnerLabel label="Cargando..." />
                      </div>
                    </TableCell>
                  </TableRow>
                ) : costTable.getRowModel().rows?.length ? (
                  costTable.getRowModel().rows.map((row) => (
                    <TableRow key={row.id}>
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id}>
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={costColumns.length} className="h-24 text-center">
                      No se encontraron costos operativos.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            <div className="flex flex-col gap-3 border-t border-border/70 px-4 py-4 lg:flex-row lg:items-center lg:justify-end lg:gap-2">
              <TablePageSize table={costTable} />
              <div className="flex-1" />
              <div className="space-x-2">
                <Button variant="outline" size="sm" className="rounded-xl" onClick={() => costTable.previousPage()} disabled={!costTable.getCanPreviousPage()}>
                  Anterior
                </Button>
                <Button variant="outline" size="sm" className="rounded-xl" onClick={() => costTable.nextPage()} disabled={!costTable.getCanNextPage()}>
                  Siguiente
                </Button>
              </div>
            </div>
          </div>

      {/* Edit dialog */}
      <NewOperatingCostDialog
        editData={editingCost ?? undefined}
        open={editDialogOpen}
        onOpenChange={(open) => {
          setEditDialogOpen(open);
          if (!open) setEditingCost(null);
        }}
      />

      <OperatingCostExpenseDialog
        cost={expenseCost}
        branchName={expenseCost ? branchNameById[expenseCost.branch_id] : undefined}
        open={!!expenseCost}
        onOpenChange={(open) => {
          if (!open) setExpenseCost(null);
        }}
      />
    </div>
  );
}

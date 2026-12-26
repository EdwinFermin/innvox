"use client";

import React from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";
import z from "zod";

import { deleteInvoice, issueIncomeInvoice, updateInvoice } from "@/actions/invoices";
import { ClientsCombobox } from "@/components/clients-combobox";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { DialogFooter } from "@/components/ui/dialog";
import { FormDialog } from "@/components/ui/form-dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useClients } from "@/hooks/use-clients";
import { useConfigs } from "@/hooks/use-configs";
import { usePrintInvoice } from "@/hooks/use-print-invoice";
import { useAuthStore } from "@/store/auth";
import { Income } from "@/types/income.types";
import { Invoice, INVOICE_TYPE_LABELS } from "@/types/invoice.types";

const incomeInvoiceSchema = z.object({
  invoiceType: z.enum(["FISCAL", "CONSUMO"]),
  client: z.string().nonempty("El cliente es obligatorio"),
  description: z.string().min(1, "La descripcion es obligatoria").max(500, "Maximo 500 caracteres"),
  amount: z.number().min(0, "El monto no puede ser negativo"),
  montoExento: z.number().min(0),
  montoGravado: z.number().min(0),
  itbis: z.number().min(0),
});

type IncomeInvoiceFormValues = z.input<typeof incomeInvoiceSchema>;

interface IncomeInvoiceDialogProps {
  /** The income being invoiced; `null` keeps the dialog closed. */
  income: Income | null;
  /** The invoice already issued on that income, if any. */
  invoice: Invoice | null;
  canVoid: boolean;
  onClose: () => void;
}

export function IncomeInvoiceDialog({
  income,
  invoice,
  canVoid,
  onClose,
}: IncomeInvoiceDialogProps) {
  const { user } = useAuthStore();
  const queryClient = useQueryClient();
  const { data: clients } = useClients(user?.id || "");
  const { data: configs } = useConfigs();
  const { print, PrintContainer } = usePrintInvoice();
  const [invoiceToPrint, setInvoiceToPrint] = React.useState<Invoice | null>(null);

  const {
    control,
    register,
    handleSubmit,
    formState: { errors, isValid },
    reset,
    setValue,
    getValues,
  } = useForm<IncomeInvoiceFormValues>({
    resolver: zodResolver(incomeInvoiceSchema),
    mode: "onChange",
    defaultValues: {
      invoiceType: "FISCAL",
      client: "",
      description: "",
      amount: 0,
      montoExento: 0,
      montoGravado: 0,
      itbis: 0,
    },
  });

  const watchedAmount = useWatch({ control, name: "amount" });
  const watchedMontoExento = useWatch({ control, name: "montoExento" });
  const watchedMontoGravado = useWatch({ control, name: "montoGravado" });
  const watchedItbis = useWatch({ control, name: "itbis" });

  const itbisPercentage = React.useMemo(() => {
    const parsed = Number(configs?.ITBIS?.percentage);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [configs]);

  const excentoPercentage = React.useMemo(() => {
    const parsed = Number(configs?.EXCENTO?.percentage);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [configs]);

  const gravadoPercentage = React.useMemo(() => {
    const parsed = Number(configs?.GRAVADO?.percentage);
    return Number.isFinite(parsed) ? parsed : 0;
  }, [configs]);

  React.useEffect(() => {
    const amount = Number(watchedAmount ?? 0) || 0;
    const computedMontoExento = Number((amount * (excentoPercentage / 100)).toFixed(2));
    const computedMontoGravado = Number((amount * (gravadoPercentage / 100)).toFixed(2));
    const computedItbis = Number((computedMontoGravado * (itbisPercentage / 100)).toFixed(2));

    setValue("montoExento", computedMontoExento, { shouldValidate: true, shouldDirty: false });
    setValue("montoGravado", computedMontoGravado, { shouldValidate: true, shouldDirty: false });
    setValue("itbis", computedItbis, { shouldValidate: true, shouldDirty: false });
  }, [watchedAmount, excentoPercentage, gravadoPercentage, itbisPercentage, setValue]);

  const incomeId = income?.id ?? null;
  const invoiceId = invoice?.id ?? null;

  React.useEffect(() => {
    if (!income) return;

    if (invoice) {
      reset({
        invoiceType: invoice.invoice_type === "CONSUMO" ? "CONSUMO" : "FISCAL",
        client: invoice.client_id ?? "",
        description: invoice.description ?? "",
        amount: invoice.amount,
        montoExento: invoice.monto_exento,
        montoGravado: invoice.monto_gravado,
        itbis: invoice.itbis,
      });
      return;
    }

    reset({
      invoiceType: "FISCAL",
      client: "",
      description: income.description ?? "",
      amount: income.amount,
      montoExento: 0,
      montoGravado: 0,
      itbis: 0,
    });
    // Only when another income or invoice is opened, not on every refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomeId, invoiceId, reset]);

  const printInvoice = (target: Invoice) => {
    setInvoiceToPrint(target);
    // Wait for the hidden receipt to render before printing it.
    setTimeout(() => print(), 200);
  };

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["invoices"] });
  };

  const { mutate, isPending } = useMutation({
    mutationFn: async (data: IncomeInvoiceFormValues) => {
      if (!income) throw new Error("No se encontro el ingreso.");

      const fields = {
        clientId: data.client,
        description: data.description,
        amount: Number(data.amount) || 0,
        montoExento: Number(data.montoExento) || 0,
        montoGravado: Number(data.montoGravado) || 0,
        itbis: Number(data.itbis) || 0,
      };
      const clientName = clients.find((client) => client.id === data.client)?.name ?? "";

      if (invoice) {
        await updateInvoice({ id: invoice.id, ...fields });
        return { issued: null };
      }

      const issued = await issueIncomeInvoice({
        incomeId: income.id,
        invoiceType: data.invoiceType,
        ...fields,
      });

      return {
        issued: { ...issued, client_name: clientName, user_name: user?.name ?? "" } as Invoice,
      };
    },
    onSuccess: ({ issued }) => {
      toast.success(issued ? "Factura emitida exitosamente" : "Factura actualizada exitosamente");
      refresh();
      if (issued) printInvoice(issued);
      onClose();
    },
    onError: (error: Error) => {
      toast.error(error?.message || "Ocurrio un error inesperado.");
    },
  });

  const onSubmit = handleSubmit((values) => mutate(values));

  return (
    <>
      <FormDialog
        open={!!income}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        title={invoice ? "Factura del ingreso" : "Emitir factura"}
        description={
          invoice
            ? `NCF ${invoice.ncf ?? "—"} · ${invoice.id}`
            : `Comprobante fiscal sobre el ingreso ${income?.friendly_id ?? ""}. Revisa el detalle antes de emitirlo.`
        }
        contentClassName="max-h-[90vh] max-w-3xl overflow-y-auto"
        onSubmit={onSubmit}
        isSubmitting={isPending}
        canSubmit={isValid}
        submitLabel="Emitir e imprimir"
        submittingLabel="Emitiendo…"
        footer={
          invoice ? (
            <DialogFooter className="dashboard-dialog-footer">
              {canVoid ? (
                <ConfirmDialog
                  title="Anular factura"
                  description="Se eliminara la factura y su NCF quedara disponible para la proxima factura del mismo tipo."
                  confirmLabel="Anular"
                  onConfirm={async () => {
                    try {
                      await deleteInvoice(invoice.id);
                      toast.success("Factura anulada");
                      refresh();
                      onClose();
                    } catch (error) {
                      toast.error(
                        error instanceof Error && error.message
                          ? error.message
                          : "No se pudo anular la factura",
                      );
                      throw error;
                    }
                  }}
                >
                  <Button type="button" variant="destructive" className="rounded-2xl" disabled={isPending}>
                    Anular factura
                  </Button>
                </ConfirmDialog>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="rounded-2xl"
                disabled={isPending}
                onClick={() =>
                  printInvoice({
                    ...invoice,
                    client_id: getValues("client"),
                    client_name:
                      clients.find((client) => client.id === getValues("client"))?.name ??
                      invoice.client_name,
                    description: getValues("description"),
                    amount: Number(watchedAmount) || 0,
                    monto_exento: Number(watchedMontoExento) || 0,
                    monto_gravado: Number(watchedMontoGravado) || 0,
                    itbis: Number(watchedItbis) || 0,
                  })
                }
              >
                Imprimir
              </Button>
              <Button type="submit" className="rounded-2xl" disabled={isPending || !isValid}>
                {isPending ? "Actualizando…" : "Guardar cambios"}
              </Button>
            </DialogFooter>
          ) : undefined
        }
      >
        <div className="grid gap-4">
          <div className="dashboard-form-card grid gap-4">
            <div className="dashboard-field">
              <label className="dashboard-field-label">Tipo de comprobante</label>
              <Controller
                control={control}
                name="invoiceType"
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={!!invoice || isPending}
                  >
                    <SelectTrigger className="h-11 w-full rounded-2xl border-border/70 bg-background">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {Object.entries(INVOICE_TYPE_LABELS).map(([value, label]) => (
                        <SelectItem key={value} value={value}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
              {invoice ? (
                <p className="dashboard-field-hint">
                  El tipo no cambia una vez asignado el NCF. Para cambiarlo, anula la factura y emitela de nuevo.
                </p>
              ) : null}
            </div>

            <div className="dashboard-field">
              <label htmlFor="client" className="dashboard-field-label">
                Cliente
              </label>
              <Controller
                control={control}
                name="client"
                render={({ field }) => (
                  <ClientsCombobox clients={clients || []} value={field.value || ""} onChange={field.onChange} />
                )}
              />
              {errors.client && <p className="dashboard-field-error">{errors.client.message}</p>}
            </div>

            <div className="dashboard-field">
              <label htmlFor="amount" className="dashboard-field-label">
                Monto de la factura
              </label>
              <Input
                id="amount"
                type="number"
                step="0.01"
                placeholder="0.00"
                className="h-11 rounded-2xl border-border/70 bg-background"
                {...register("amount", { setValueAs: (v) => (v === "" ? 0 : Number(v)) })}
              />
              {errors.amount && <p className="dashboard-field-error">{errors.amount.message}</p>}
            </div>

            <div className="dashboard-field">
              <label htmlFor="description" className="dashboard-field-label">
                Descripción de la factura
              </label>
              <Textarea
                id="description"
                rows={5}
                placeholder="Detalle de la factura…"
                className="rounded-2xl border-border/70 bg-background"
                {...register("description")}
              />
              {errors.description && (
                <p className="dashboard-field-error">{errors.description.message}</p>
              )}
            </div>
          </div>

          <div className="dashboard-form-card grid gap-4">
            <div>
              <div className="dashboard-field-label">Resumen fiscal</div>
              <p className="dashboard-field-hint mt-1">
                Valores calculados con la configuración activa del sistema.
              </p>
            </div>

            <div className="grid gap-3 md:grid-cols-3">
              {[
                [`Monto exento (${excentoPercentage || 0}%)`, watchedMontoExento],
                [`Monto gravado (${gravadoPercentage || 0}%)`, watchedMontoGravado],
                [`ITBIS (${itbisPercentage || 0}%)`, watchedItbis],
              ].map(([label, value]) => (
                <div
                  key={String(label)}
                  className="flex h-full flex-col rounded-2xl border border-border/60 bg-background/80 p-4"
                >
                  <div className="text-xs font-semibold uppercase tracking-[0.2em] text-muted-foreground">
                    {label}
                  </div>
                  <div className="mt-auto pt-4">
                    <Input
                      value={Number(value) || 0}
                      readOnly
                      className="h-11 rounded-2xl border-border/70 bg-background"
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </FormDialog>
      {invoiceToPrint ? <PrintContainer invoice={invoiceToPrint} /> : null}
    </>
  );
}

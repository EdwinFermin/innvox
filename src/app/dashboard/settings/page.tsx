"use client";

import { Button } from "@/components/ui/button";
import { DashboardPageHeader } from "@/components/ui/dashboard-page-header";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Controller, useForm } from "react-hook-form";
import { useEffect, useMemo } from "react";
import z from "zod";
import { toast } from "sonner";
import { useAuthStore } from "@/store/auth";
import { useConfigs } from "@/hooks/use-configs";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { updateConfigs } from "@/actions/configs";
import { useRouter } from "next/navigation";
import { BUSINESS_TIME_ZONE, isValidTimeZone } from "@/utils/dates";

const TIME_ZONE_OPTIONS = [
  { value: "America/Santo_Domingo", label: "República Dominicana (Santo Domingo)" },
  { value: "America/Puerto_Rico", label: "Puerto Rico" },
  { value: "America/New_York", label: "Estados Unidos - Este (Nueva York)" },
  { value: "America/Chicago", label: "Estados Unidos - Centro (Chicago)" },
  { value: "America/Los_Angeles", label: "Estados Unidos - Pacífico (Los Ángeles)" },
  { value: "America/Panama", label: "Panamá" },
  { value: "America/Bogota", label: "Colombia (Bogotá)" },
  { value: "America/Mexico_City", label: "México (Ciudad de México)" },
  { value: "Europe/Madrid", label: "España (Madrid)" },
  { value: "UTC", label: "UTC" },
];

const settingsSchema = z.object({
  NCFRangeStart: z
    .string()
    .nonempty("El numero de comprobante fiscal inicial es obligatorio"),
  NCFRangeEnd: z
    .string()
    .nonempty("El numero de comprobante fiscal final es obligatorio"),
  CFRangeStart: z
    .string()
    .nonempty("El numero de consumidor final inicial es obligatorio"),
  CFRangeEnd: z
    .string()
    .nonempty("El numero de consumidor final final es obligatorio"),
  ITBISPercentage: z.string().nonempty("El porcentaje de ITBIS es obligatorio"),
  ExcentoPercentage: z
    .string()
    .nonempty("El porcentaje de Excento es obligatorio"),
  GravadoPercentage: z
    .string()
    .nonempty("El porcentaje de Gravado es obligatorio"),
  TransferTaxPercentage: z.string(),
  LBTRFee: z.string(),
  SystemTimeZone: z.string().refine(isValidTimeZone, "La zona horaria no es válida"),
});

type SettingsValues = z.infer<typeof settingsSchema>;

const EMPTY_SETTINGS_VALUES: SettingsValues = {
  NCFRangeStart: "",
  NCFRangeEnd: "",
  CFRangeStart: "",
  CFRangeEnd: "",
  ITBISPercentage: "",
  ExcentoPercentage: "",
  GravadoPercentage: "",
  TransferTaxPercentage: "",
  LBTRFee: "",
  SystemTimeZone: BUSINESS_TIME_ZONE,
};

export default function SettingsPage() {
  const { user } = useAuthStore();
  const canManageSettings = can(user?.type, PERMISSIONS.settingsManage);

  const router = useRouter();
  const queryClient = useQueryClient();
  const { data: configs, isLoading } = useConfigs();

  const {
    control,
    register,
    handleSubmit,
    reset,
    formState: { errors, isValid },
  } = useForm<SettingsValues>({
    resolver: zodResolver(settingsSchema),
    mode: "onChange",
    defaultValues: EMPTY_SETTINGS_VALUES,
  });

  const configValues = useMemo<SettingsValues | null>(() => {
    if (Object.keys(configs).length === 0) {
      return null;
    }

    const ncf = configs.NCF ?? {};
    const cf = configs.CF ?? {};
    const itbis = configs.ITBIS ?? {};
    const excento = configs.EXCENTO ?? {};
    const gravado = configs.GRAVADO ?? {};
    const transferTax = configs.TRANSFER_TAX ?? {};
    const lbtrFee = configs.LBTR_FEE ?? {};
    const systemClock = configs.SYSTEM_CLOCK ?? {};

    return {
      NCFRangeStart: String(ncf.range_start ?? ""),
      NCFRangeEnd: String(ncf.range_end ?? ""),
      CFRangeStart: String(cf.range_start ?? ""),
      CFRangeEnd: String(cf.range_end ?? ""),
      ITBISPercentage: String(itbis.percentage ?? ""),
      ExcentoPercentage: String(excento.percentage ?? ""),
      GravadoPercentage: String(gravado.percentage ?? ""),
      TransferTaxPercentage: String(transferTax.percentage ?? ""),
      LBTRFee: String(lbtrFee.amount ?? ""),
      SystemTimeZone: isValidTimeZone(systemClock.timezone)
        ? systemClock.timezone
        : BUSINESS_TIME_ZONE,
    };
  }, [configs]);

  useEffect(() => {
    if (configValues) {
      reset(configValues);
    }
  }, [configValues, reset]);

  const saveMutation = useMutation({
    mutationFn: async (values: SettingsValues) => {
      await updateConfigs({
        NCF: {
          range_start: values.NCFRangeStart,
          range_end: values.NCFRangeEnd,
        },
        CF: {
          range_start: values.CFRangeStart,
          range_end: values.CFRangeEnd,
        },
        ITBIS: { percentage: values.ITBISPercentage },
        EXCENTO: { percentage: values.ExcentoPercentage },
        GRAVADO: { percentage: values.GravadoPercentage },
        TRANSFER_TAX: { percentage: values.TransferTaxPercentage },
        LBTR_FEE: { amount: values.LBTRFee },
        SYSTEM_CLOCK: { timezone: values.SystemTimeZone },
      });
    },
    onSuccess: () => {
      toast.success("Configuracion guardada");
      queryClient.invalidateQueries({ queryKey: ["configs"] });
      router.refresh();
    },
    onError: (error: Error) => {
      toast.error(error?.message || "Error al guardar la configuracion");
    },
  });

  const onSubmit = (values: SettingsValues) => {
    saveMutation.mutate(values);
  };

  if (!canManageSettings) {
    return (
      <div className="dashboard-grid w-full">
        <DashboardPageHeader
          title="Configuraciones Generales"
          description="No tienes permisos para acceder a esta sección."
        />
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col gap-4 px-4 py-10">
      <DashboardPageHeader
        title="Configuraciones Generales"
        description="Gestiona toda la configuración de tu cuenta y preferencias del sistema."
      />

      <div className="mx-auto h-full w-full max-w-3xl">
        <Separator className="my-4" />
        <form onSubmit={handleSubmit(onSubmit)}>
          <div className={`grid gap-6`}>
            <h3 className="text-lg font-semibold">
              Rango de numeros para comprobantes fiscales
            </h3>

            <div className="grid gap-2">
              <label
                htmlFor="NCFRangeStart"
                className="text-sm font-medium text-start"
              >
                Numero inicial
              </label>
              <Input
                id="NCFRangeStart"
                disabled={isLoading}
                placeholder="Ingresa el numero inicial del rango"
                className="w-sm"
                {...register("NCFRangeStart")}
              />
              {errors.NCFRangeStart && (
                <p className="text-red-500 text-xs">
                  {errors.NCFRangeStart.message}
                </p>
              )}
            </div>

            <div className="grid gap-2">
              <label
                htmlFor="NCFRangeEnd"
                className="text-sm font-medium text-start"
              >
                Numero final
              </label>
              <Input
                id="NCFRangeEnd"
                disabled={isLoading}
                placeholder="Ingresa el numero final del rango"
                className="w-sm"
                {...register("NCFRangeEnd")}
              />
              {errors.NCFRangeEnd && (
                <p className="text-red-500 text-xs">
                  {errors.NCFRangeEnd.message}
                </p>
              )}
            </div>
          </div>

          <Separator className="my-6" />

          <div className={`grid gap-6`}>
            <h3 className="text-lg font-semibold">
              Rango de numeros para consumidor final
            </h3>

            <div className="grid gap-2">
              <label
                htmlFor="CFRangeStart"
                className="text-sm font-medium text-start"
              >
                Numero inicial
              </label>
              <Input
                id="CFRangeStart"
                disabled={isLoading}
                placeholder="Ingresa el numero inicial del rango"
                className="w-sm"
                {...register("CFRangeStart")}
              />
              {errors.CFRangeStart && (
                <p className="text-red-500 text-xs">
                  {errors.CFRangeStart.message}
                </p>
              )}
            </div>

            <div className="grid gap-2">
              <label
                htmlFor="CFRangeEnd"
                className="text-sm font-medium text-start"
              >
                Numero final
              </label>
              <Input
                id="CFRangeEnd"
                disabled={isLoading}
                placeholder="Ingresa el numero final del rango"
                className="w-sm"
                {...register("CFRangeEnd")}
              />
              {errors.CFRangeEnd && (
                <p className="text-red-500 text-xs">
                  {errors.CFRangeEnd.message}
                </p>
              )}
            </div>
          </div>

          <Separator className="my-6" />

          <div className="grid gap-6">
            <h3 className="text-lg font-semibold">Porcentajes de facturas</h3>
            <div className="grid gap-2">
              <label
                htmlFor="ITBISPercentage"
                className="text-sm font-medium text-start"
              >
                Porcentaje de ITBIS
              </label>
              <Input
                id="ITBISPercentage"
                type="number"
                step="0.01"
                min="0"
                disabled={isLoading}
                placeholder="Ej: 18"
                className="w-sm"
                {...register("ITBISPercentage")}
              />
              {errors.ITBISPercentage && (
                <p className="text-red-500 text-xs">
                  {errors.ITBISPercentage.message}
                </p>
              )}
            </div>

            <div className="grid gap-2">
              <label
                htmlFor="ExcentoPercentage"
                className="text-sm font-medium text-start"
              >
                Porcentage de Monto Exento
              </label>
              <Input
                id="ExcentoPercentage"
                type="number"
                step="0.01"
                min="0"
                disabled={isLoading}
                placeholder="Ej: 0"
                className="w-sm"
                {...register("ExcentoPercentage")}
              />
              {errors.ExcentoPercentage && (
                <p className="text-red-500 text-xs">
                  {errors.ExcentoPercentage.message}
                </p>
              )}
            </div>

            <div className="grid gap-2">
              <label
                htmlFor="GravadoPercentage"
                className="text-sm font-medium text-start"
              >
                Porcentage de Monto Gravado
              </label>
              <Input
                id="GravadoPercentage"
                type="number"
                step="0.01"
                min="0"
                disabled={isLoading}
                placeholder="Ej: 100"
                className="w-sm"
                {...register("GravadoPercentage")}
              />
              {errors.GravadoPercentage && (
                <p className="text-red-500 text-xs">
                  {errors.GravadoPercentage.message}
                </p>
              )}
            </div>
          </div>

          <Separator className="my-6" />

          <div className="grid gap-6">
            <h3 className="text-lg font-semibold">Comisiones de transferencia</h3>
            <div className="grid gap-2">
              <label
                htmlFor="TransferTaxPercentage"
                className="text-sm font-medium text-start"
              >
                Porcentaje de impuesto de transferencia
              </label>
              <Input
                id="TransferTaxPercentage"
                type="number"
                step="0.01"
                min="0"
                disabled={isLoading}
                placeholder="Ej: 0.15"
                className="w-sm"
                {...register("TransferTaxPercentage")}
              />
              {errors.TransferTaxPercentage && (
                <p className="text-red-500 text-xs">
                  {errors.TransferTaxPercentage.message}
                </p>
              )}
            </div>

            <div className="grid gap-2">
              <label
                htmlFor="LBTRFee"
                className="text-sm font-medium text-start"
              >
                Comision LBTR
              </label>
              <Input
                id="LBTRFee"
                type="number"
                step="0.01"
                min="0"
                disabled={isLoading}
                placeholder="Ej: 150"
                className="w-sm"
                {...register("LBTRFee")}
              />
              {errors.LBTRFee && (
                <p className="text-red-500 text-xs">
                  {errors.LBTRFee.message}
                </p>
              )}
            </div>
          </div>

          <Separator className="my-6" />

          <div className="grid gap-6">
            <h3 className="text-lg font-semibold">Fecha y hora del sistema</h3>
            <div className="grid gap-2">
              <label
                htmlFor="SystemTimeZone"
                className="text-sm font-medium text-start"
              >
                Zona horaria
              </label>
              <Controller
                control={control}
                name="SystemTimeZone"
                render={({ field }) => (
                  <Select
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={isLoading}
                  >
                    <SelectTrigger id="SystemTimeZone" className="w-sm">
                      <SelectValue placeholder="Selecciona una zona horaria" />
                    </SelectTrigger>
                    <SelectContent>
                      {TIME_ZONE_OPTIONS.some(
                        (option) => option.value === field.value,
                      ) ? null : (
                        <SelectItem value={field.value}>{field.value}</SelectItem>
                      )}
                      {TIME_ZONE_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
              <p className="text-muted-foreground text-xs">
                El sistema usa su propia fecha y hora en esta zona, sin
                depender del reloj de cada computadora.
              </p>
              {errors.SystemTimeZone && (
                <p className="text-red-500 text-xs">
                  {errors.SystemTimeZone.message}
                </p>
              )}
            </div>
          </div>

          <div className="mt-6 flex justify-start gap-2">
            <Button
              variant="default"
              disabled={!isValid || saveMutation.isPending}
              type="submit"
            >
              {saveMutation.isPending
                ? "Guardando..."
                : "Guardar configuracion"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

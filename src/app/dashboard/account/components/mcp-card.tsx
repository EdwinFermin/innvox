"use client";

import { Check, Copy } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = React.useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("No se pudo copiar. Selecciona el texto y cópialo manualmente.");
    }
  };

  return (
    <div className="flex items-center gap-2 rounded-lg border p-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">{label}</p>
        <code className="block text-sm font-medium break-all">{value}</code>
      </div>
      <Button type="button" variant="outline" size="icon" onClick={copy} aria-label={`Copiar ${label.toLowerCase()}`}>
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

export function McpCard({ serverUrl }: { serverUrl: string }) {
  return (
    <Card className="mt-4">
      <CardHeader>
        <CardTitle>MCP</CardTitle>
        <CardDescription>
          Conecta Innvox con Claude para consultar tus datos y registrar movimientos conversando. Claude actúa con tu
          usuario: ve y registra solo lo que tu rol y tus sucursales permiten.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <CopyField label="URL del servidor" value={serverUrl} />

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Conectar desde claude.ai o la app de Claude</h3>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
            <li>
              En Claude, abre <span className="text-foreground">Configuración → Conectores</span>.
            </li>
            <li>
              Elige <span className="text-foreground">Agregar conector personalizado</span>.
            </li>
            <li>
              Ponle el nombre <span className="text-foreground">Innvox</span> y pega la URL del servidor.
            </li>
            <li>
              Pulsa <span className="text-foreground">Conectar</span>. Se abrirá Innvox: inicia sesión si hace falta y
              pulsa <span className="text-foreground">Autorizar</span>.
            </li>
            <li>En un chat, activa el conector Innvox y pregunta, por ejemplo, por los gastos del mes.</li>
          </ol>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Conectar desde Claude Code</h3>
          <p className="text-sm text-muted-foreground">
            Ejecuta este comando en la terminal y luego usa <code className="text-foreground">/mcp</code> dentro de
            Claude Code para iniciar sesión.
          </p>
          <CopyField label="Comando" value={`claude mcp add --transport http innvox ${serverUrl}`} />
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Qué puede hacer Claude</h3>
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>
              Consultar sucursales, cuentas y saldos, ingresos, gastos, cuentas por cobrar y por pagar, facturas y
              clientes.
            </li>
            <li>
              Registrar ingresos, gastos, transferencias, cobros y pagos. Antes de registrar, Claude te muestra lo que
              va a hacer y espera tu confirmación.
            </li>
            <li>No puede eliminar ni reversar movimientos; eso se hace aquí, en el dashboard.</li>
          </ul>
        </div>
      </CardContent>
    </Card>
  );
}

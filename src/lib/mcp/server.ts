import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { McpContext } from "@/lib/mcp/context";
import { registerReadTools } from "@/lib/mcp/tools/read";
import { registerWriteTools } from "@/lib/mcp/tools/write";

const INSTRUCTIONS = `Innvox es el sistema interno de finanzas y operaciones: sucursales, cuentas financieras (bancos y cajas chicas), ingresos, gastos, cuentas por cobrar y por pagar, facturas con NCF y clientes.

Empieza con list_branches, list_catalogs y list_bank_accounts para obtener los ids que piden los demás tools. Lo que ves y puedes registrar depende del rol y las sucursales del usuario conectado.

Las cuentas están en pesos dominicanos (DOP) o dólares (USD): nunca sumes montos de monedas distintas. Las fechas son YYYY-MM-DD en la zona horaria America/Santo_Domingo.

Registrar es un protocolo de dos pasos: llama a un tool preview_*, muéstrale al usuario exactamente lo que se registraría y los saldos resultantes, y llama al commit_* correspondiente con el confirmation_token y los mismos argumentos solo después de que el usuario confirme. El token vence a los 10 minutos y sirve una sola vez; si el commit responde preview_stale, vuelve a hacer el preview.

Innvox solo lleva registros: no mueve dinero real ni contacta bancos. No hay tools para eliminar o reversar; eso se hace en el dashboard.`;

/** One server per request, bound to the user behind the access token. */
export function createMcpServer(context: McpContext) {
  const server = new McpServer({ name: "innvox", version: "1.0.0" }, { instructions: INSTRUCTIONS });
  registerReadTools(server, context);
  registerWriteTools(server, context);
  return server;
}

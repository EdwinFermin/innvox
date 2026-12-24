import { redirect } from "next/navigation";

import { decideAuthorization } from "@/actions/oauth";
import { auth } from "@/auth";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { OAuthError, parseAuthorizeRequest } from "@/lib/mcp/oauth";

export const metadata = {
  title: "Autorizar acceso a Innvox",
};

const FORM_FIELDS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "state",
] as const;

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="bg-muted flex min-h-svh flex-col items-center justify-center p-6 md:p-10">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-6">{children}</CardContent>
      </Card>
    </div>
  );
}

export default async function AuthorizePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const raw = await searchParams;
  const params = Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]),
  );

  let request;
  try {
    request = await parseAuthorizeRequest(params);
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    return (
      <Shell>
        <div className="flex flex-col gap-2 text-center">
          <h1 className="text-2xl font-bold">No se pudo autorizar</h1>
          <p className="text-muted-foreground text-balance">
            {error.status >= 500 ? "Ocurrió un error inesperado. Intenta de nuevo." : error.message}
          </p>
        </div>
      </Shell>
    );
  }

  const session = await auth();
  if (!session?.user) {
    const query = new URLSearchParams(
      Object.entries(params).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    );
    redirect(`/login?callbackUrl=${encodeURIComponent(`/oauth/authorize?${query}`)}`);
  }

  const clientName = request.clientName ?? "Una aplicación";

  return (
    <Shell>
      <div className="flex flex-col gap-2 text-center">
        <h1 className="text-2xl font-bold">Conectar con Innvox</h1>
        <p className="text-muted-foreground text-balance">
          <strong className="text-foreground">{clientName}</strong> quiere acceder a Innvox como{" "}
          <strong className="text-foreground">{session.user.name ?? session.user.email}</strong>.
        </p>
      </div>

      <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
        <li>Consultar los datos que tu usuario puede ver en el sistema.</li>
        <li>Registrar movimientos a tu nombre, siempre con tu confirmación previa.</li>
      </ul>

      <p className="text-muted-foreground text-xs break-all">
        Al autorizar volverás a {new URL(request.redirectUri).origin}.
      </p>

      <form action={decideAuthorization} className="flex flex-col gap-2">
        {FORM_FIELDS.map((name) =>
          params[name] ? <input key={name} type="hidden" name={name} value={params[name]} /> : null,
        )}
        <Button type="submit" name="decision" value="approve">
          Autorizar
        </Button>
        <Button type="submit" name="decision" value="deny" variant="outline">
          Cancelar
        </Button>
      </form>
    </Shell>
  );
}

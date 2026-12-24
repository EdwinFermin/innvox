import type { DataResourceName } from "@/lib/data/resources";

const ERROR_MESSAGES: Record<number, string> = {
  401: "Tu sesión expiró. Inicia sesión de nuevo.",
  403: "No tienes permiso para ver estos datos.",
};

async function fetchPage<T>(resource: DataResourceName, params: Record<string, string>, page: number) {
  const search = new URLSearchParams({ ...params, page: String(page) });
  const response = await fetch(`/api/data/${resource}?${search}`);

  if (!response.ok) {
    throw new Error(ERROR_MESSAGES[response.status] ?? "No pudimos cargar los datos. Intenta de nuevo.");
  }
  return (await response.json()) as { rows: T[]; total: number };
}

/** Reads every row of a resource: the first page tells how many are left. */
export async function fetchRows<T>(
  resource: DataResourceName,
  params: Record<string, string | undefined> = {},
): Promise<T[]> {
  const defined = Object.fromEntries(
    Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]),
  );

  const first = await fetchPage<T>(resource, defined, 0);
  if (first.rows.length === 0) return [];

  const pages = Math.ceil(first.total / first.rows.length);
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, pages - 1) }, (_, index) => fetchPage<T>(resource, defined, index + 1)),
  );
  return [first, ...rest].flatMap((page) => page.rows);
}

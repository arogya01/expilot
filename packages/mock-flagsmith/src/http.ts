import type { Context } from "hono";
import type { ZodError, ZodType } from "zod";

/** An error that maps to a specific HTTP status and DRF-shaped body. */
export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500,
    readonly body: unknown,
    readonly headers: Record<string, string> = {},
  ) {
    super(typeof body === "object" && body !== null && "detail" in body ? String((body as { detail: unknown }).detail) : `HTTP ${status}`);
  }
}

export const detail = (status: ApiError["status"], message: string, headers?: Record<string, string>) =>
  new ApiError(status, { detail: message }, headers);

/** DRF field-error body: `{field: [messages]}`; non-field problems use `non_field_errors`. */
export function drfErrors(error: ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    let key = issue.path.length > 0 ? issue.path.map(String).join(".") : "non_field_errors";
    let message = issue.message;
    if (issue.code === "unrecognized_keys") {
      key = issue.path.length > 0 ? issue.path.map(String).join(".") : "non_field_errors";
      message = `Unknown field(s): ${issue.keys.join(", ")}.`;
    }
    // DRF's wording for a missing required field (live-verified), instead of zod's.
    if (issue.code === "invalid_type" && /received undefined$/.test(issue.message)) message = "This field is required.";
    (out[key] ??= []).push(message);
  }
  return out;
}

/** Parse a JSON request body; invalid JSON or schema violations are 400 with DRF-shaped errors. */
export async function parseBody<T>(c: Context, schema: ZodType<T>): Promise<T> {
  const raw = await c.req.text();
  let json: unknown = {};
  if (raw.length > 0) {
    try {
      json = JSON.parse(raw);
    } catch {
      throw detail(400, "JSON parse error - Expecting value");
    }
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiError(400, drfErrors(parsed.error));
  return parsed.data;
}

export function intParam(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) throw detail(404, "Not found.");
  return Number(value);
}

export interface Page<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

/** DRF PageNumberPagination: default page size 10, `page_size` capped at 999, bad page is 404. */
export function paginate<T>(c: Context, items: T[], defaultPageSize = 10): Page<T> {
  const url = new URL(c.req.url);
  const rawSize = url.searchParams.get("page_size");
  const size = Math.min(999, Math.max(1, rawSize && /^\d+$/.test(rawSize) ? Number(rawSize) : defaultPageSize));
  const rawPage = url.searchParams.get("page");
  const page = rawPage === null ? 1 : /^\d+$/.test(rawPage) ? Number(rawPage) : 0;
  const pages = Math.max(1, Math.ceil(items.length / size));
  if (page < 1 || page > pages) throw detail(404, "Invalid page.");
  const link = (target: number) => {
    const next = new URL(url);
    next.searchParams.set("page", String(target));
    return next.toString();
  };
  return {
    count: items.length,
    next: page < pages ? link(page + 1) : null,
    previous: page > 1 ? link(page - 1) : null,
    results: items.slice((page - 1) * size, page * size),
  };
}

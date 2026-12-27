import { z } from "zod";

import type { IngestPayload } from "../aggregate/payload.js";
import type { DetailPiece } from "../aggregate/price-detail.js";

// Without a limit, a connection that never answers would keep a background run alive for minutes.
// The server works on one upload for up to 300 seconds, so the upload gets that long.
export const ANSWER_LIMIT_MS = 30_000;
const UPLOAD_LIMIT_MS = 300_000;

const ingestResponseSchema = z.object({
  accepted: z.boolean(),
  batchId: z.string().optional(),
  buckets: z.number().optional(),
  duplicate: z.boolean().optional(),
  messageCount: z.number(),
  newRecords: z.number(),
  updatedAt: z.string(),
  userId: z.string(),
});

export type IngestResult = z.infer<typeof ingestResponseSchema>;

const isoTime = z.string().transform(value => new Date(value).toISOString());
// One day of an upload: the times of its first and last message, how many messages it had, and whether
// failed requests are among them. Versions before 0.5.0 counted those. Older servers don't tell, and then
// it is safer to take it for a later version.
const uploadedDaySchema = z.object({
  end: isoTime, failedRequestsCounted: z.boolean().default(false), messages: z.number(), start: isoTime,
});
export type UploadedDay = z.infer<typeof uploadedDaySchema>;

const coverageResponseSchema = z.object({
  accountWindowEnd: z.string().nullable(),
  hasData: z.boolean(),
  machineWindowEnd: z.string().nullable(),
  machineBatchId: z.string().nullish(),
  machineWindowKey: z.string().nullish(),
  // Whether the account may add new usage, and the day the trial or a canceled plan ends. Servers
  // from before version 0.5.0 of this package do not send it.
  plan: z.object({ allowed: z.boolean(), trial: z.boolean(), until: z.string().nullable() }).optional(),
  // The battles of this member: when each live one gets its result, how many answers and results are
  // new, and how many offers wait for an answer. Older servers do not send it. An upload never fails
  // because of it, so the server may change it later.
  arena: z.object({ live: z.array(z.string()), news: z.number(), offers: z.number() }).optional().catch(undefined),
  // What the other computers of this account uploaded since the last upload of this one: a list of
  // days for each of them, the oldest first. Older servers don't send it.
  otherComputers: z.array(z.array(uploadedDaySchema)).default([]),
  // The same for this computer, only when all uploads were asked for.
  ownUploads: z.array(uploadedDaySchema).optional(),
  // Uploads that came without price detail, from versions before 0.5.0. Versions
  // before 0.4.3 also left out the files of subagents. Older servers don't send
  // this, or don't send the id and the number of messages.
  uploadsWithoutDetail: z.array(z.object({
    end: isoTime, id: z.string().optional(), messages: z.number().optional(), start: isoTime, subagents: z.boolean(),
  })).default([]),
});

export type Coverage = z.infer<typeof coverageResponseSchema> & {
  // The server's clock in milliseconds, or NaN when the reply has no date.
  serverNow: number;
};

export class NeedsReauth extends Error {
  constructor() {
    super("needs_reauth");
    this.name = "NeedsReauth";
  }
}

// The message is the server's own sentence for the member.
export class PlanRequired extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanRequired";
  }
}

export class RateLimited extends Error {
  constructor(public readonly retryAfterSec: number) {
    super(`rate_limited:${retryAfterSec}s`);
    this.name = "RateLimited";
  }
}

export class IngestConflict extends Error {
  constructor(
    public readonly code: string,
    public readonly retryAfterSec?: number,
    public readonly lastAcceptedWindowEnd?: string,
  ) {
    super(code);
    this.name = "IngestConflict";
  }
}

// Whether the server could not be reached: no internet, or no answer in time.
export function isOffline(error: unknown): error is Error {
  return error instanceof Error &&
    (error.name === "TimeoutError" || (error instanceof TypeError && /^(fetch failed|terminated)$/.test(error.message)));
}

// What to do when the server could not be reached.
export function offlineText({ cause }: Error): string {
  const { code, message } = (cause ?? {}) as Partial<NodeJS.ErrnoException>;
  const { HTTPS_PROXY, https_proxy = HTTPS_PROXY, NODE_USE_ENV_PROXY } = process.env;
  return `Cannot reach the site (${code ?? message ?? "no answer in time"}). Check your internet connection and run the same command again.` +
    (https_proxy && !NODE_USE_ENV_PROXY ? " Node.js uses your proxy only when you also set NODE_USE_ENV_PROXY=1." : "");
}

// The text of a refusal. An error page from a proxy or a host is no help in a terminal.
async function refusalText(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  return text.trimStart().startsWith("<") ? "" : text;
}

export function failed(what: string, { status }: Response, text = ""): Error {
  return new Error(`${what} failed: ${status}${text && ` ${text}`}` +
    (status >= 500 ? ". The site has a problem, try again in a few minutes." : ""));
}

// A guest network or a host can answer with a page of its own.
export async function readAnswer<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const text = await response.text();
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    throw new Error("The site sent an answer that this version cannot read. Try again in a few minutes, or run npx claudeusage-sync@latest.",
      { cause: error });
  }
}

function parseBody(text: string): { error?: unknown; detail?: unknown } {
  try {
    return JSON.parse(text) ?? {};
  } catch {
    return {};
  }
}

export async function postIngest(
  apiBase: string,
  token: string,
  payload: IngestPayload,
): Promise<IngestResult> {
  const response = await fetch(`${apiBase}/api/ingest`, {
    body: JSON.stringify(payload),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    method: "POST",
    signal: AbortSignal.timeout(UPLOAD_LIMIT_MS),
  });

  if (response.status === 401) {
    throw new NeedsReauth();
  }

  if (response.status === 429) {
    const retryAfterSec = Number(response.headers.get("retry-after") ?? "60");
    throw new RateLimited(Number.isFinite(retryAfterSec) ? retryAfterSec : 60);
  }

  if (response.status === 409) {
    const retryAfterSec = Number(response.headers.get("retry-after") ?? "");
    const body = await response.json().catch(() => null);
    const code =
      body && typeof body.error === "string" ? body.error : "ingest_conflict";
    const lastAcceptedWindowEnd =
      body && typeof body.lastAcceptedWindowEnd === "string"
        ? body.lastAcceptedWindowEnd
        : undefined;
    throw new IngestConflict(
      code,
      Number.isFinite(retryAfterSec) ? retryAfterSec : undefined,
      lastAcceptedWindowEnd,
    );
  }

  if (!response.ok) {
    const text = await refusalText(response);
    // Without a plan the server sends one sentence for the user to read.
    if (response.status === 403) {
      const { error, detail } = parseBody(text);
      if (error === "billing_required" && typeof detail === "string") throw new PlanRequired(detail);
    }
    throw failed("ingest", response, text);
  }

  return readAnswer(response, ingestResponseSchema);
}

const detailResponseSchema = z.object({ correctedDays: z.number() });

// Sends the price detail of usage that was uploaded without it. Returns how many
// days got a corrected cost.
export async function postMissingDetail(
  apiBase: string,
  token: string,
  // uploads: the ids of the uploads that these pieces complete.
  payload: { machineId: string; pieces: DetailPiece[]; uploads?: string[]; windowEnd: string },
): Promise<number> {
  const response = await fetch(`${apiBase}/api/ingest/detail`, {
    body: JSON.stringify(payload),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    method: "POST",
    signal: AbortSignal.timeout(UPLOAD_LIMIT_MS),
  });
  if (!response.ok) throw failed("price detail", response);
  return (await readAnswer(response, detailResponseSchema)).correctedDays;
}

// Read-only probe of what the server already has for this account/machine, used to
// reconcile a possibly-stale local watermark before declaring "nothing to sync".
// Reuses the NeedsReauth / RateLimited contract so callers funnel a rejected token
// into the same re-auth path as ingest. The server reads many receipts to answer detail,
// others (what other computers uploaded since) and allUploads, so only a sync asks for them.
export async function getCoverage(
  apiBase: string,
  token: string,
  machineId: string,
  { allUploads = false, detail = false, limitMs = ANSWER_LIMIT_MS, others = false } = {},
): Promise<Coverage> {
  const response = await fetch(
    `${apiBase}/api/coverage?machineId=${encodeURIComponent(machineId)}${allUploads ? "&allUploads" : ""}${detail ? "&detail" : ""}${others ? "&others" : ""}`,
    {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
      signal: AbortSignal.timeout(limitMs),
    },
  );

  if (response.status === 401) {
    throw new NeedsReauth();
  }

  if (response.status === 429) {
    const retryAfterSec = Number(response.headers.get("retry-after") ?? "60");
    throw new RateLimited(Number.isFinite(retryAfterSec) ? retryAfterSec : 60);
  }

  if (!response.ok) throw failed("coverage", response, await refusalText(response));

  return {
    ...await readAnswer(response, coverageResponseSchema),
    serverNow: Date.parse(response.headers.get("date") ?? ""),
  };
}

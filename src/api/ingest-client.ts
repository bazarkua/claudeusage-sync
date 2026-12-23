import { z } from "zod";

import type { IngestPayload } from "../aggregate/payload.js";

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

const coverageResponseSchema = z.object({
  accountWindowEnd: z.string().nullable(),
  hasData: z.boolean(),
  machineWindowEnd: z.string().nullable(),
  machineBatchId: z.string().nullish(),
  machineWindowKey: z.string().nullish(),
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
    const text = await response.text().catch(() => "");
    // Without a plan the server sends one sentence for the user to read.
    if (response.status === 403) {
      const { error, detail } = parseBody(text);
      if (error === "billing_required" && typeof detail === "string") throw new Error(detail);
    }
    throw new Error(`ingest failed: ${response.status} ${text}`);
  }

  return ingestResponseSchema.parse(await response.json());
}

// Read-only probe of what the server already has for this account/machine, used to
// reconcile a possibly-stale local watermark before declaring "nothing to sync".
// Reuses the NeedsReauth / RateLimited contract so callers funnel a rejected token
// into the same re-auth path as ingest.
export async function getCoverage(
  apiBase: string,
  token: string,
  machineId: string,
): Promise<Coverage> {
  const response = await fetch(
    `${apiBase}/api/coverage?machineId=${encodeURIComponent(machineId)}`,
    {
      headers: { authorization: `Bearer ${token}` },
      method: "GET",
    },
  );

  if (response.status === 401) {
    throw new NeedsReauth();
  }

  if (response.status === 429) {
    const retryAfterSec = Number(response.headers.get("retry-after") ?? "60");
    throw new RateLimited(Number.isFinite(retryAfterSec) ? retryAfterSec : 60);
  }

  if (!response.ok) {
    throw new Error(
      `coverage failed: ${response.status} ${await response.text().catch(() => "")}`,
    );
  }

  return {
    ...coverageResponseSchema.parse(await response.json()),
    serverNow: Date.parse(response.headers.get("date") ?? ""),
  };
}

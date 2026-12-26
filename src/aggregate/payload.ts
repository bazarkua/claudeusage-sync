import { createHash } from "node:crypto";
import { detectOs } from "../auth/machine.js";
import { recordWatermarkKey } from "../parse/dedupe.js";
import { computeHoursActive, groupByLocalDay } from "../parse/hours.js";
import type { RawRecord } from "../parse/jsonl.js";
import { priceDetail, type PriceDetail } from "./price-detail.js";

export type IngestPayload = {
  cliVersion: string;
  dailyBuckets: Array<{
    date: string;
    hoursActive: number;
    perModel: Record<
      string,
      PriceDetail & {
        cacheCreateTokens: number;
        cacheReadTokens: number;
        firstMessageAt: string;
        hoursActive: number;
        inputTokens: number;
        lastMessageAt: string;
        messageCount: number;
        outputTokens: number;
        sessionCount: number;
      }
    >;
    sessionCount: number;
  }>;
  // Set for usage that is older than the end of the last upload, see log-folders.ts.
  earlier?: true;
  machineId: string;
  os: "darwin" | "linux" | "win32";
  schema: 1;
  sessionCount: number;
  trigger?: "auto" | "manual";
  windowEnd: string;
  windowEndKey?: string;
  previousBatchId?: string | null;
  windowStart: string;
};

type MutableModelBucket =
  Omit<IngestPayload["dailyBuckets"][number]["perModel"][string], keyof PriceDetail> & {
    records: RawRecord[];
    sessions: Set<string>;
  };

function emptyPayload(cliVersion: string, machineId: string): IngestPayload {
  const now = new Date().toISOString();

  return {
    cliVersion,
    dailyBuckets: [],
    machineId,
    os: detectOs(),
    schema: 1,
    sessionCount: 0,
    windowEnd: now,
    windowStart: now,
  };
}

// The active hours that new records add to a day. The server adds up what it gets, so this is the time
// of the whole day without the time that was sent before. The new records alone would leave out the
// pause between the last message of one upload and the first of the next.
function addedHours(records: RawRecord[], sent: RawRecord[]): number {
  return Math.round((computeHoursActive([...sent, ...records]) - computeHoursActive(sent)) * 100) / 100;
}

// The totals of new records for each day and model. sent holds the messages that were uploaded before.
export function buildPayload(
  records: RawRecord[],
  cliVersion: string,
  machineId: string,
  sent: RawRecord[] = [],
): IngestPayload {
  if (records.length === 0) {
    return emptyPayload(cliVersion, machineId);
  }

  const byDay = groupByLocalDay(records);
  const sentByDay = groupByLocalDay(sent);
  const sessions = new Set<string>();
  let minTimestamp = Number.POSITIVE_INFINITY;
  let maxTimestamp = Number.NEGATIVE_INFINITY;

  const dailyBuckets = Array.from(byDay.entries())
    .map(([date, dayRecords]) => {
      const perModel: Record<string, MutableModelBucket> = Object.create(null);
      const daySessions = new Set<string>();
      const sentOfDay = sentByDay.get(date) ?? [];

      for (const record of dayRecords) {
        const timestampMs = new Date(record.timestamp).getTime();
        minTimestamp = Math.min(minTimestamp, timestampMs);
        maxTimestamp = Math.max(maxTimestamp, timestampMs);

        if (record.sessionId) {
          sessions.add(record.sessionId);
          daySessions.add(record.sessionId);
        }

        const model = perModel[record.model] ?? {
          cacheCreateTokens: 0,
          cacheReadTokens: 0,
          firstMessageAt: record.timestamp,
          hoursActive: 0,
          inputTokens: 0,
          lastMessageAt: record.timestamp,
          messageCount: 0,
          outputTokens: 0,
          records: [],
          sessionCount: 0,
          sessions: new Set<string>(),
        };

        model.cacheCreateTokens += record.cacheCreateTokens;
        model.cacheReadTokens += record.cacheReadTokens;
        model.inputTokens += record.inputTokens;
        model.outputTokens += record.outputTokens;
        if (!record.continuation) model.messageCount += 1;
        model.records.push(record);

        if (record.sessionId) {
          model.sessions.add(record.sessionId);
        }

        if (record.timestamp < model.firstMessageAt) {
          model.firstMessageAt = record.timestamp;
        }

        if (record.timestamp > model.lastMessageAt) {
          model.lastMessageAt = record.timestamp;
        }

        perModel[record.model] = model;
      }

      const finalPerModel: IngestPayload["dailyBuckets"][number]["perModel"] =
        Object.create(null);

      for (const [modelId, model] of Object.entries(perModel)) {
        finalPerModel[modelId] = {
          ...priceDetail(model.records),
          cacheCreateTokens: model.cacheCreateTokens,
          cacheReadTokens: model.cacheReadTokens,
          firstMessageAt: model.firstMessageAt,
          hoursActive: addedHours(model.records, sentOfDay.filter(record => record.model === modelId)),
          inputTokens: model.inputTokens,
          lastMessageAt: model.lastMessageAt,
          messageCount: model.messageCount,
          outputTokens: model.outputTokens,
          sessionCount: model.sessions.size,
        };
      }

      return {
        date,
        hoursActive: addedHours(dayRecords, sentOfDay),
        perModel: finalPerModel,
        sessionCount: daySessions.size,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    cliVersion,
    dailyBuckets,
    machineId,
    os: detectOs(),
    schema: 1,
    sessionCount: sessions.size,
    windowEnd: new Date(maxTimestamp).toISOString(),
    windowEndKey: hashWatermark(latestWatermark(records).lastSyncMessageId!),
    windowStart: new Date(minTimestamp).toISOString(),
  };
}

export function hashWatermark(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function latestWatermark(
  records: RawRecord[],
): { lastSyncAt?: string; lastSyncMessageId?: string } {
  let latest: RawRecord | null = null;

  for (const record of records) {
    if (!latest) {
      latest = record;
      continue;
    }

    if (record.timestamp > latest.timestamp) {
      latest = record;
      continue;
    }

    if (
      record.timestamp === latest.timestamp &&
      recordWatermarkKey(record) > recordWatermarkKey(latest)
    ) {
      latest = record;
    }
  }

  return latest
    ? {
        lastSyncAt: latest.timestamp,
        lastSyncMessageId: recordWatermarkKey(latest),
      }
    : {};
}

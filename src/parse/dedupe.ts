import type { RawRecord } from "./jsonl.js";

export function recordWatermarkKey(record: RawRecord): string {
  return `${record.messageId}:${record.requestId}`;
}

export function dedupe(records: Iterable<RawRecord>): RawRecord[] {
  const best = new Map<string, RawRecord>();

  for (const record of records) {
    const key = recordWatermarkKey(record);
    const previous = best.get(key);

    if (!previous || record.outputTokens > previous.outputTokens) {
      best.set(key, record);
    }
  }

  return Array.from(best.values()).sort(compareRecords);
}

// Time order. Messages of the same millisecond are in the order of their keys, which must be the order
// that the checkpoint compares them in (splitRecords, latestWatermark). localeCompare has another one.
export function compareRecords(a: RawRecord, b: RawRecord): number {
  if (a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
  const [first, second] = [recordWatermarkKey(a), recordWatermarkKey(b)];
  return first < second ? -1 : first > second ? 1 : 0;
}

export function detectOutputTokenUndercount(records: RawRecord[]): boolean {
  if (records.length === 0) {
    return false;
  }

  const suspicious = records.filter(
    (record) => record.outputTokens === 1 && record.stopReason === null,
  ).length;

  return suspicious / records.length > 0.5;
}

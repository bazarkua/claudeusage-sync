import { toLocalDateKey } from "../parse/hours.js";
import type { RawRecord } from "../parse/jsonl.js";

type TokenCounts = Pick<RawRecord,
  "cacheCreate1hTokens" | "cacheCreateTokens" | "cacheReadTokens" | "inputTokens" | "outputTokens">;

// The tokens of one model on one day that do not cost the model's normal price:
// cache writes for one hour, requests with a long prompt, and fast mode.
export type PriceDetail = {
  cacheCreate1hTokens: number;
  fast?: TokenCounts;
  longPrompt?: TokenCounts;
};

export type DetailPiece = PriceDetail & { date: string; firstMessageAt: string; lastMessageAt: string; modelId: string };

function sumTokens(records: RawRecord[]): TokenCounts {
  const total = { cacheCreate1hTokens: 0, cacheCreateTokens: 0, cacheReadTokens: 0, inputTokens: 0, outputTokens: 0 };
  for (const record of records) {
    total.cacheCreate1hTokens += record.cacheCreate1hTokens;
    total.cacheCreateTokens += record.cacheCreateTokens;
    total.cacheReadTokens += record.cacheReadTokens;
    total.inputTokens += record.inputTokens;
    total.outputTokens += record.outputTokens;
  }
  return total;
}

export function priceDetail(records: RawRecord[]): PriceDetail {
  const fast = records.filter(record => record.fast);
  const longPrompt = records.filter(record => record.longPrompt);
  return {
    cacheCreate1hTokens: sumTokens(records).cacheCreate1hTokens,
    ...(fast.length ? { fast: sumTokens(fast) } : {}),
    ...(longPrompt.length ? { longPrompt: sumTokens(longPrompt) } : {}),
  };
}

const PIECE_MS = 15 * 60_000;

// The price detail of messages that were uploaded without it, given in time order.
// The date is this computer's date now, and the server tries it first. When the
// computer was in another time zone then, the server finds the day by the times.
// Every time zone starts its day on a quarter of an hour, so a piece within one
// quarter is never on two days.
export function detailPieces(records: RawRecord[]): DetailPiece[] {
  const groups = new Map<string, RawRecord[]>();
  for (const record of records) {
    if (!record.cacheCreate1hTokens && !record.fast && !record.longPrompt) continue;
    const key = `${Math.floor(Date.parse(record.timestamp) / PIECE_MS)} ${record.model}`;
    const group = groups.get(key);
    if (group) group.push(record);
    else groups.set(key, [record]);
  }
  return [...groups.values()].map(group => ({
    ...priceDetail(group),
    date: toLocalDateKey(new Date(group[0].timestamp)),
    firstMessageAt: group[0].timestamp,
    lastMessageAt: group[group.length - 1].timestamp,
    modelId: group[0].model,
  }));
}

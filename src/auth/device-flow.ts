import chalk from "chalk";
import open from "open";
import { z } from "zod";

import { ANSWER_LIMIT_MS } from "../api/ingest-client.js";
import { readPackageInfo } from "../package.js";
import {
  computeHostnameHash,
  detectOs,
  getMachineId,
} from "./machine.js";
import { startSpinner } from "../spinner.js";

const startResponseSchema = z.object({
  deviceCode: z.string(),
  expiresIn: z.number().int().positive(),
  interval: z.number().positive(),
  userCode: z.string(),
  verificationUri: z.string().url(),
  verificationUriComplete: z.string().url(),
});

const pollResponseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("slow_down") }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("approved"),
    token: z.string().regex(/^cu_live_[a-f0-9]{48}$/),
    userId: z.string(),
    username: z.string().nullable(),
  }),
]);

const packageInfo = readPackageInfo(import.meta.url);

// The token plus the identity of the account it belongs to. Callers need the
// identity (not just the token) so the config they write later always records
// which account the stored token authenticates as — see the re-auth paths in
// runSync, which can switch accounts mid-sync.
export type DeviceIdentity = {
  token: string;
  userId: string;
  username: string | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runDeviceFlow(apiBase: string): Promise<DeviceIdentity> {
  const startResponse = await fetch(`${apiBase}/api/cli/auth/start`, {
    body: JSON.stringify({
      cliVersion: packageInfo.version,
      hostnameHash: computeHostnameHash(),
      machineId: getMachineId(false),
      os: detectOs(),
    }),
    headers: { "content-type": "application/json" },
    method: "POST",
    signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
  });

  if (!startResponse.ok) {
    throw new Error(`device auth start failed: ${startResponse.status}`);
  }

  const start = startResponseSchema.parse(await startResponse.json());

  console.log("");
  console.log(chalk.bold("authorize this device — open this link:"));
  console.log(`  ${chalk.hex("#d97757")(start.verificationUriComplete)}`);
  console.log("");
  console.log(
    chalk.gray(
      "it should open in your browser automatically. if it didn't, copy the link above.",
    ),
  );
  console.log(
    `${chalk.gray("on another device? go to")} ${start.verificationUri} ${chalk.gray(
      "and enter code",
    )} ${chalk.bold(start.userCode)}`,
  );
  console.log("");

  await open(start.verificationUriComplete).catch(() => undefined);

  const spinner = startSpinner("waiting for browser approval...");
  let intervalMs = Math.max(1000, start.interval * 1000);
  const expiresAt = Date.now() + start.expiresIn * 1000;

  while (Date.now() < expiresAt) {
    await sleep(intervalMs);

    const pollResponse = await fetch(`${apiBase}/api/cli/auth/poll`, {
      body: JSON.stringify({ deviceCode: start.deviceCode }),
      headers: { "content-type": "application/json" },
      method: "POST",
      signal: AbortSignal.timeout(ANSWER_LIMIT_MS),
    });
    const parsed = pollResponseSchema.safeParse(
      await pollResponse.json().catch(() => ({})),
    );

    if (!parsed.success) {
      spinner.fail("unexpected server response");
      throw new Error("bad poll response");
    }

    if (parsed.data.status === "pending") {
      continue;
    }

    if (parsed.data.status === "slow_down") {
      intervalMs = Math.min(intervalMs * 2, 30_000);
      continue;
    }

    if (parsed.data.status === "denied") {
      spinner.fail("denied in the browser");
      throw new Error("device authorization denied");
    }

    if (parsed.data.status === "expired") {
      spinner.fail("approval code expired");
      throw new Error("device authorization expired");
    }

    spinner.succeed(
      `authorized as ${chalk.hex("#d97757")(
        parsed.data.username ?? parsed.data.userId,
      )}`,
    );
    return {
      token: parsed.data.token,
      userId: parsed.data.userId,
      username: parsed.data.username,
    };
  }

  spinner.fail("approval timed out");
  throw new Error("device authorization timed out");
}

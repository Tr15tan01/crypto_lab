import { NextResponse, type NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { appEnv, authEnv } from "@/lib/env";
import { getCollections } from "@/lib/mongodb/collections";
import { logger } from "@/lib/logger";
import { evaluateAlerts } from "@/services/alerts/alerts-service";
import { maybeCreateScheduledSnapshot } from "@/services/portfolio/snapshots";
import { evaluateDueResearch } from "@/services/research/research-service";
import { evaluateCheckpoints, evaluateDuePredictions } from "@/services/predictions/prediction-service";
import { syncDueTraders } from "@/services/traders/trader-service";
import { evaluateRunPicks, trainIfDue } from "@/services/learning/learning-service";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(req: NextRequest): boolean {
  const secret = appEnv().CRON_SECRET;
  if (!secret) return false;
  const header = req.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Scheduled maintenance (Vercel Cron or any external scheduler):
 * portfolio snapshot (if due), alert evaluation, AI prediction evaluation, tracked-trader sync,
 * and the daily retrain of the learning model.
 * Protected by CRON_SECRET; disabled when the secret is not set.
 */
export async function GET(req: NextRequest) {
  if (!authorized(req)) {
    return NextResponse.json({ error: { code: "UNAUTHORIZED", message: "Unauthorized" } }, { status: 401 });
  }
  const { users, jobState } = await getCollections();
  const admin = await users.findOne({ email: authEnv().ADMIN_EMAIL });
  if (!admin) return NextResponse.json({ data: { skipped: "administrator has not signed in yet" } });
  const userId = admin._id.toString();
  const otherUsers = await users.find({ role: "user" }, { projection: { _id: 1 } }).toArray();
  const userIds = [userId, ...otherUsers.map((u) => u._id.toString())];

  const result: Record<string, unknown> = {};
  const run = async (name: string, fn: () => Promise<unknown>) => {
    try {
      result[name] = await fn();
      await jobState.updateOne({ _id: `cron:${name}` }, { $set: { lastRunAt: new Date(), lastStatus: "ok" } }, { upsert: true });
    } catch (err) {
      result[name] = { error: true };
      logger.error("cron.job_failed", { job: name, error: err });
      await jobState.updateOne(
        { _id: `cron:${name}` },
        { $set: { lastRunAt: new Date(), lastStatus: "error", lastError: err instanceof Error ? err.message.slice(0, 200) : "error" } },
        { upsert: true },
      );
    }
  };

  // Per-user jobs run for every account; one user's failure does not stop the others.
  const perUser: Array<[string, (id: string) => Promise<unknown>]> = [
    ["snapshot", (id) => maybeCreateScheduledSnapshot(id)],
    ["alerts", (id) => evaluateAlerts(id, { force: true })],
    ["research_evaluation", (id) => evaluateDueResearch(id, 20)],
    ["prediction_evaluation", (id) => evaluateDuePredictions(id, 20)],
    ["prediction_checkpoints", (id) => evaluateCheckpoints(id, 30)],
  ];
  for (const [name, fn] of perUser) {
    await run(name, async () => {
      const out: unknown[] = [];
      for (const id of userIds) out.push(await fn(id).catch((err) => { logger.error("cron.user_job_failed", { job: name, error: err }); return { error: true }; }));
      return userIds.length === 1 ? out[0] : out;
    });
  }
  await run("model_pick_evaluation", () => evaluateRunPicks(3));
  await run("trader_sync", async () => {
    const out: unknown[] = [];
    for (const id of userIds) out.push(await syncDueTraders(id, 5).catch((err) => { logger.error("cron.user_job_failed", { job: "trader_sync", error: err }); return { error: true }; }));
    return userIds.length === 1 ? out[0] : out;
  });
  // Last: the daily model retrain loads ~100 histories, so it runs after the quick jobs.
  await run("learning", () => trainIfDue(userId));
  return NextResponse.json({ data: result });
}

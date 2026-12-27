import { SQL } from "bun";
import type { TransactionRunner } from "@absolutejs/reliability";
import type { NotificationPolicy } from "./preferences";
import {
  createPostgresDispatchLedger,
  digest,
  DISPATCH_SCHEMA_SQL,
  type DispatchProtection,
  type DispatchRecord,
} from "./protection";

/** The tables an app's sends are recorded in. Safe to apply again. */
export const APP_DISPATCH_SCHEMA_SQL =
  DISPATCH_SCHEMA_SQL +
  `
CREATE TABLE IF NOT EXISTS absolute_dispatch_results(id text PRIMARY KEY, result text NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
`;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GRANT_MS = 2 * MINUTE;
const SENDER = "app-dispatch";
const SCHEMA_LOCK = "absolutejs.dispatch.app-schema";

/** How a provider behaves when a send is repeated. */
export type AppDispatchProvider = {
  /** How long the provider answers a repeated key with its first answer
   *  instead of sending again. Left out, it does not, and a send nobody heard
   *  back about waits for a person. */
  remembersKeyForMs?: number;
};

/** Providers whose own client makes one request per send. Resend keeps a key
 *  for 24 hours; four hours are left as a margin. */
const PROVIDERS: Readonly<Record<string, AppDispatchProvider>> = {
  postmark: {},
  resend: { remembersKeyForMs: 20 * HOUR },
  telnyx: {},
  twilio: {},
};

export type HeldSend = {
  /** The send, as Dispatch names it. Never the recipient or the text. */
  id: string;
  startedAt: number;
};

export type AppProtection = DispatchProtection & {
  /** Sends nobody heard back about. They may or may not have arrived. */
  held(): Promise<HeldSend[]>;
  /** Lets a held send go out again. Look it up at the provider first: if it
   *  did arrive, sending again reaches the person twice. */
  release(
    id: string,
    review: { actor: string; evidence: string; reason: string },
  ): Promise<void>;
};

const bunRunner = (sql: SQL): TransactionRunner => ({
  transaction: (run) =>
    sql.begin((tx) =>
      run({
        query: async (text, values = []) => {
          const rows: Record<string, unknown>[] = await tx.unsafe(text, [
            ...values,
          ]);
          return { rows: [...rows] };
        },
      }),
    ),
});

const statusOf = (error: unknown) => {
  if (!(error instanceof Object)) return undefined;
  const status: unknown =
    Reflect.get(error, "status") ?? Reflect.get(error, "statusCode");
  return typeof status === "number" ? status : undefined;
};
/** The provider answered no, so nothing was sent. A timeout, a conflict with a
 *  request still under way or a broken provider leaves the send unclear. */
const refused = (error: unknown) => {
  const status = statusOf(error);
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    ![408, 409, 425].includes(status)
  );
};

/**
 * What `createDispatcher` needs to send an app's own email and texts, kept in
 * the app's PostgreSQL. A message goes out once however often it is asked for,
 * by any number of servers. Send with `tenant: "app"` and a key that names the
 * event, such as `v1:welcome:<user id>`.
 *
 * It is for one app sending through its own provider account. Hosts that send
 * for several customers, and push, need a `DispatchProtection` of their own.
 */
export const createAppProtection = (options: {
  /** The app's PostgreSQL. */
  connectionString: string;
  /** Asked right before each send, for messages a person can opt out of.
   *  Left out, every message is one the app must send, like a receipt. */
  mayReceive?: NotificationPolicy["verify"];
  /** Providers beyond Postmark, Resend, Telnyx and Twilio. Name one only if
   *  its client makes a single request per send. */
  providers?: Readonly<Record<string, AppDispatchProvider>>;
}): AppProtection => {
  if (!options.connectionString?.trim())
    throw new Error(
      "Sending needs the app's PostgreSQL to record what went out. Set DATABASE_URL.",
    );
  const account = "app";
  const tenant = "app";
  const providers = { ...PROVIDERS, ...options.providers };
  const sql = new SQL(options.connectionString, {
    idleTimeout: 20,
    max: 3,
    // Transaction poolers hand each transaction another connection.
    prepare: false,
  });
  const direct = bunRunner(sql);
  let ready: Promise<void> | undefined;
  const prepare = () => {
    ready ??= sql
      .begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${SCHEMA_LOCK}))`;
        await tx.unsafe(APP_DISPATCH_SCHEMA_SQL).simple();
      })
      .then(
        () => undefined,
        (error: unknown) => {
          ready = undefined;
          throw error;
        },
      );
    return ready;
  };
  const runner: TransactionRunner = {
    transaction: async (run) => {
      await prepare();
      return direct.transaction(run);
    },
  };
  const ledger = createPostgresDispatchLedger({
    account,
    results: {
      load: async (id) => {
        const [row] = await sql`
          SELECT result FROM absolute_dispatch_results WHERE id = ${id}`;
        if (!row) throw new Error("The result of a send is missing");
        const record: DispatchRecord = JSON.parse(String(row.result));
        return record;
      },
      save: async (id, record) => {
        await sql`
          INSERT INTO absolute_dispatch_results(id, result)
          VALUES (${id}, ${JSON.stringify(record)})`;
      },
    },
    runner,
    tenant,
    verifyReview: async ({ decision }) => decision === "no-effect",
  });

  const findHeld = async (id: string | null) => {
    await prepare();
    const rows: Record<string, unknown>[] = await sql`
      SELECT event_id, review_id, created_at_ms FROM absolute_ai_tool_calls
      WHERE provider = 'ai-tool' AND stream_id = ${stream}
        AND (${id}::text IS NULL OR event_id = ${id})
        AND completed_at_ms IS NULL AND review_id IS NOT NULL
        AND (lease_until_ms IS NULL OR lease_until_ms <= ${Date.now()})
      ORDER BY created_at_ms LIMIT 200`;
    return rows.map((row) => ({
      id: String(row.event_id),
      reviewId: String(row.review_id),
      startedAt: Number(row.created_at_ms),
    }));
  };
  // The name the ledger files this app's sends under.
  const stream = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify([tenant, "dispatch.v1:" + digest(account)]))
    .digest("hex");
  const release: AppProtection["release"] = async (id, review) => {
    const [send] = await findHeld(id);
    if (!send) throw new Error("No held send has that id");
    await ledger.resolve({
      actor: review.actor,
      businessKey: id,
      decision: "no-effect",
      evidence: review.evidence,
      reason: review.reason,
      reviewId: send.reviewId,
    });
  };

  /* Repeating a send is safe only while every provider it could go through
   * still remembers its key. */
  const repeatWhileRemembered = async (id: string, request: unknown) => {
    const [send] = await findHeld(id);
    if (!send) return;
    const names: unknown =
      request instanceof Object ? Reflect.get(request, "providers") : [];
    const kept = (Array.isArray(names) ? names : []).map(
      (name) => providers[String(name)]?.remembersKeyForMs ?? 0,
    );
    if (!kept.length || Date.now() - send.startedAt >= Math.min(...kept))
      return;
    await release(id, {
      actor: SENDER,
      evidence: "The provider still remembers this key",
      reason: "It answers a repeated key without sending again.",
    });
  };

  return {
    account,
    // Starts every key. A new one would let old messages go out again.
    cutover: "v1",
    held: async () =>
      (await findHeld(null)).map(({ id, startedAt }) => ({ id, startedAt })),
    ledger: {
      durable: true,
      execute: async (request, run) => {
        try {
          return await ledger.execute(request, run);
        } catch (error) {
          // Never hide why the send failed behind the bookkeeping.
          if (refused(error))
            await release(request.approval.businessKey, {
              actor: SENDER,
              evidence: `The provider answered ${statusOf(error)}`,
              reason: "The provider refused it, so nothing was sent.",
            }).catch(() => undefined);
          throw error;
        }
      },
    },
    preferences: { verify: options.mayReceive ?? (async () => true) },
    release,
    tenant,
    // The app decided to send by calling the dispatcher: once, this exact text.
    approve: async ({ businessKey, fingerprint, request }) => {
      await repeatWhileRemembered(businessKey, request);
      return {
        account,
        authorizationId: crypto.randomUUID(),
        businessKey,
        expiresAt: Date.now() + GRANT_MS,
        fingerprint,
        tenant,
      };
    },
    authorize: async (attempt) =>
      attempt.account === account && attempt.tenant === tenant,
    retriesDisabled: async ({ provider }) => Object.hasOwn(providers, provider),
    // The provider's own answer is the proof: it names what it accepted.
    verifyAcceptance: async (attempt, receipt) =>
      receipt.provider === attempt.provider && Boolean(receipt.id),
  };
};

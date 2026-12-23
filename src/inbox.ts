import {
  createPostgresWebhookInboxStore,
  deliverWebhookClaim,
  WEBHOOK_INBOX_POSTGRES_SCHEMA,
  type TransactionRunner,
  type WebhookIdentity,
  type SqlClient,
} from "@absolutejs/reliability";
import { digest } from "./protection";

export type DispatchScope = {
  tenant: string;
  account: string;
  stream: string;
  provider: string;
};
export type DispatchEnvelope = {
  id: string;
  value: unknown;
  receivedTime?: boolean;
  order?: { key: string; status: string };
};
export type DispatchReview = {
  eventId: string;
  reviewId: string;
  actor: string;
  reason: string;
  evidence: string;
  decision: "confirm" | "no-effect";
};
type Permission = DispatchScope & {
  action: "admit" | "execute" | "inspect" | "review";
  event?: unknown;
  review?: DispatchReview;
};
type Handler = (value: any, check: () => Promise<void>) => Promise<void> | void;
export type DispatchInbox = {
  readonly scope: Readonly<DispatchScope>;
  admit(
    provider: string,
    account: string,
    events: DispatchEnvelope[],
    inline?: Handler,
    transition?: (previous: string, next: string) => boolean,
  ): Promise<("accepted" | "duplicate" | "stale")[]>;
  drain(provider: string, handler: Handler, limit?: number): Promise<number>;
  pending(): Promise<{ eventId: string; reviewId: string; value: unknown }[]>;
  resolve(review: DispatchReview): Promise<void>;
};
export type DispatchIntake =
  | { synthetic: true; managed?: never }
  | { synthetic?: false; managed: DispatchInbox };
function valid(v: unknown): asserts v {
  if (!v) throw Error("Invalid or unauthorized Dispatch inbox operation");
}
const text = (v: unknown) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= 1024;
export function dispatchInbox(options: DispatchIntake, provider: string) {
  if (options.synthetic === true && !options.managed) return;
  const m = options.managed;
  valid(
    !options.synthetic &&
      m?.scope.provider === provider &&
      [m.scope.account, m.scope.tenant, m.scope.stream].every(text) &&
      typeof m.admit === "function" &&
      typeof m.drain === "function",
  );
  return m;
}
const isolate = (s: string) =>
  s.replaceAll("absolute_webhook_inbox", "absolute_dispatch_inbox");
export const DISPATCH_INBOX_SCHEMA_SQL =
  isolate(WEBHOOK_INBOX_POSTGRES_SCHEMA) +
  `
CREATE TABLE IF NOT EXISTS absolute_dispatch_private (
 stream_id text NOT NULL,event_id text NOT NULL, sealed text NOT NULL,
 PRIMARY KEY(stream_id,event_id));
CREATE TABLE IF NOT EXISTS absolute_dispatch_status (
 stream_id text NOT NULL,subject text NOT NULL,status text NOT NULL,event_id text NOT NULL,
 PRIMARY KEY(stream_id,subject));`;
type Fence = { fingerprint: string; subject: string | null };
const runnerFor = (tx: SqlClient): TransactionRunner => ({
  transaction: (fn) =>
    fn({
      query: (q, v) =>
        tx.query(isolate(q).replaceAll("::jsonb", "::text::jsonb"), v),
    }),
});
export type DispatchCodec = {
  seal(binding: string, json: string): Promise<string>;
  open(binding: string, sealed: string): Promise<string>;
};
export function createPostgresDispatchInbox(options: {
  recordStop?: (input: {
    scope: DispatchScope;
    eventId: string;
    event: unknown;
  }) => Promise<boolean>;
  scope: DispatchScope;
  runner: TransactionRunner;
  codec: DispatchCodec;
  authorize: (input: Permission) => Promise<boolean>;
  verifyReview: (
    review: DispatchReview,
    context: DispatchScope,
    event: unknown,
  ) => Promise<boolean>;
}): DispatchInbox {
  const { runner, codec, authorize, verifyReview } = options;
  const { provider, tenant, account, stream } = options.scope;
  valid(
    [provider, tenant, account, stream].every(text) &&
      [codec?.seal, codec?.open, authorize, verifyReview].every(
        (x) => typeof x === "function",
      ),
  );
  const scope = Object.freeze({ provider, tenant, account, stream });
  const streamId = digest(scope);
  const allow = async (
    action: Permission["action"],
    event?: unknown,
    review?: DispatchReview,
  ) =>
    valid(
      (await authorize(
        structuredClone({ ...scope, action, event, review }),
      )) === true,
    );
  const build = (tx: SqlClient) =>
    createPostgresWebhookInboxStore<Fence>(runnerFor(tx));
  const store = createPostgresWebhookInboxStore<Fence>({
    transaction: (fn) =>
      runner.transaction((tx) => runnerFor(tx).transaction(fn)),
  });
  const filter = { provider, streamId };
  const wipe = async (tx: SqlClient, id: string) => {
    await tx.query(
      "DELETE FROM absolute_dispatch_private WHERE stream_id=$1 AND event_id=$2",
      [streamId, id],
    );
  };
  const fingerprint = (e: DispatchEnvelope) => {
    const x = structuredClone(e);
    if (x.receivedTime) delete (x.value as Record<string, unknown>).occurredAt;
    return digest(x);
  };
  const read = async (key: WebhookIdentity, f: Fence) => {
    valid(key.provider === provider && key.streamId === streamId);
    const sealed = await runner.transaction(
      async (tx) =>
        (
          await tx.query(
            "SELECT sealed FROM absolute_dispatch_private WHERE stream_id=$1 AND event_id=$2",
            [streamId, key.eventId],
          )
        ).rows[0]?.sealed,
    );
    valid(typeof sealed === "string");
    const event = JSON.parse(
      await codec.open(digest([streamId, key.eventId, f.fingerprint]), sealed),
    ) as DispatchEnvelope;
    valid(
      digest(event.id) === key.eventId && fingerprint(event) === f.fingerprint,
    );
    return event.value;
  };
  const execute = async (
    handler: Handler,
    claim: {
      event: WebhookIdentity & { payload: Fence; occurredAt: number };
      token: string;
    },
  ) => {
    const key = claim.event,
      f = key.payload;
    await deliverWebhookClaim(
      {
        ...store,
        markExecuting: (k, t) => store.markExecuting(k, t),
        quarantine: (k, t) => store.quarantine(k, t),
        complete: (k, t, now) =>
          runner.transaction(async (tx) => {
            await build(tx).complete(k, t, now);
            await wipe(tx, k.eventId);
          }),
      },
      claim,
      async () => {
        const value = await read(key, f);
        const check = () => allow("execute", value);
        await check();
        if (f.subject) {
          const latest = await runner.transaction(
            async (tx) =>
              (
                await tx.query(
                  "SELECT event_id FROM absolute_dispatch_status WHERE stream_id=$1 AND subject=$2",
                  [streamId, f.subject],
                )
              ).rows[0],
          );
          valid(latest);
          if (latest.event_id !== key.eventId) return;
        }
        await handler(structuredClone(value), check);
      },
    );
  };
  const admit: DispatchInbox["admit"] = async (
    p,
    a,
    batch,
    inline,
    transition,
  ) => {
    valid(
      p === provider &&
        account === a &&
        batch.length > 0 &&
        batch.length <= 500,
    );
    const events = JSON.parse(JSON.stringify(batch)) as DispatchEnvelope[];
    valid(new Set(events.map((e) => e.id)).size === events.length);
    const staged: {
      e: DispatchEnvelope;
      eventId: string;
      payload: Fence;
      sealed: string;
    }[] = [];
    for (const e of events) {
      valid(
        text(e.id) &&
          e.value &&
          (!e.order ||
            (transition && text(e.order.key) && text(e.order.status))),
      );
      await allow("admit", e.value);
      const event = e.value as {
        kind?: string;
        action?: string;
        optOutType?: string;
      };
      if (
        event?.kind === "consent" &&
        (event.action === "revoke" || event.optOutType === "STOP")
      )
        valid(
          (await options.recordStop?.({
            scope,
            eventId: e.id,
            event: structuredClone(event),
          })) === true,
        );
      const eventId = digest(e.id),
        payload = {
          fingerprint: fingerprint(e),
          subject: e.order ? digest(e.order.key) : null,
        };
      const binding = digest([streamId, eventId, payload.fingerprint]);
      const json = JSON.stringify(e),
        sealed = await codec.seal(binding, json);
      valid(
        typeof sealed === "string" &&
          sealed.length > 0 &&
          sealed !== json &&
          (await codec.open(binding, sealed)) === json,
      );
      staged.push({ e, eventId, payload, sealed });
    }
    const outcomes = await runner.transaction(async (tx) => {
      const scoped = build(tx);
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        streamId,
      ]);
      const out: ("accepted" | "duplicate" | "stale")[] = [];
      for (const { e, eventId, payload, sealed } of staged) {
        const claim = await scoped.enqueue({
          ...filter,
          eventId,
          payload,
          occurredAt: Date.now(),
        });
        if (claim.disposition !== "accepted") {
          out.push("duplicate");
          continue;
        }
        if (e.order) {
          const prev = (
            await tx.query(
              "SELECT status FROM absolute_dispatch_status WHERE stream_id=$1 AND subject=$2",
              [streamId, payload.subject],
            )
          ).rows[0];
          if (prev && !transition!(String(prev.status), e.order.status)) {
            await tx.query(
              "UPDATE absolute_dispatch_inbox SET completed_at_ms=$3 WHERE stream_id=$1 AND event_id=$2",
              [streamId, eventId, Date.now()],
            );
            out.push("stale");
            continue;
          }
          await tx.query(
            "INSERT INTO absolute_dispatch_status VALUES($1,$2,$3,$4) ON CONFLICT(stream_id,subject) DO UPDATE SET event_id=EXCLUDED.event_id,status=EXCLUDED.status",
            [streamId, payload.subject, e.order.status, eventId],
          );
        }
        await tx.query(
          "INSERT INTO absolute_dispatch_private VALUES ($1,$2,$3)",
          [streamId, eventId, sealed],
        );
        out.push("accepted");
      }
      return out;
    });
    if (inline)
      for (const [i, row] of staged.entries()) {
        if (outcomes[i] !== "accepted") continue;
        const claim = await store.accept({
          ...filter,
          eventId: row.eventId,
          payload: row.payload,
          occurredAt: Date.now(),
        });
        if (claim.token)
          await execute(inline, { event: claim.event, token: claim.token });
      }
    return outcomes;
  };
  return {
    scope,
    admit,
    async drain(p, handler, limit = 50) {
      valid(
        p === provider &&
          Number.isSafeInteger(limit) &&
          limit >= 1 &&
          limit <= 500,
      );
      await allow("execute");
      let count = 0;
      for (; count < limit; count++) {
        const [claim] = await store.claimPending({ ...filter, limit: 1 });
        if (!claim) break;
        await execute(handler, claim);
      }
      return count;
    },
    async pending() {
      await allow("inspect");
      const out = [];
      for (const { event, reviewId } of await store.listIndeterminate(filter))
        out.push({
          eventId: event.eventId,
          reviewId,
          value: await read(event, event.payload),
        });
      return out;
    },
    async resolve(input) {
      const r = structuredClone(input);
      valid(
        [r.eventId, r.reviewId, r.actor, r.reason, r.evidence].every(text) &&
          ["confirm", "no-effect"].includes(r.decision),
      );
      await allow("review", undefined, r);
      const row = (await store.listIndeterminate(filter)).find(
        (x) => x.reviewId === r.reviewId && x.event.eventId === r.eventId,
      );
      valid(row);
      const value = await read(row.event, row.event.payload);
      valid(
        (await verifyReview(
          structuredClone(r),
          scope,
          structuredClone(value),
        )) === true,
      );
      await allow("review", value, r);
      await runner.transaction(async (tx) => {
        await build(tx).resolve(row.event, {
          actor: r.actor,
          reason: JSON.stringify([r.reason, r.evidence, r.decision]),
          reviewId: r.reviewId,
          decision: r.decision === "confirm" ? "confirm" : "replay",
        });
        if (r.decision === "confirm") await wipe(tx, r.eventId);
      });
    },
  };
}

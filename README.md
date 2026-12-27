# @absolutejs/dispatch

## Breaking migration to 0.11

Stop all old writers. Inventory the old operation table with dispatch-push-postgres, retain every old key in quarantine and investigate outstanding deliveries offline. There is no safe conversion to an approved recipient list. Never mint new keys for old work. Provision a fresh reviewed key prefix (for example v11) per cutover, reserve it exclusively for new operations and never change it on retry. Upgrade all adapters together with one shared instance of Dispatch. Direct vendor calls reject without a one-use permit. Only use synthetic mode with offline mocks.

Apply DISPATCH_SCHEMA_SQL. Keep result objects encrypted in protected host storage across restarts, including frozen rosters. Supply a dedicated account per stable sending authority. Keep its identity across credentials and route changes.

```ts
const ledger = createPostgresDispatchLedger({
  tenant,
  account,
  runner,
  results,
  verifyReview,
});
const protection: DispatchProtection = {
  tenant,
  account,
  ledger,
  cutover: "v11",
  approve,
  authorize,
  retriesDisabled,
  verifyAcceptance,
};
```

- Resolve tenant and account from trusted host identity. The host supplies tenant and idempotencyKey on every message (target tenant on fanout), including manifest tools. Reject caller-chosen business keys. Use plain JSON and omit absent fields. The provider receives an opaque, scoped key.
- authorize checks current access to the exact request before admission and replay. approve must load a durable, unexpired grant for tenant, account, businessKey and fingerprint and return those fields plus authorizationId and expiresAt in epoch milliseconds. Reject unreviewed cutovers. Record this binding for recovery. A roster and each recipient require separate grants. Verify the selected device, route and current permission again in authorize for each attempt. Keep credentials and route configuration immutable for that binding.
- retriesDisabled must verify single-attempt SDK and transport configuration on each route. Disable automatic retries, redirects and middleware replay. Reject unknown settings. For AWS SDK v3 set maxAttempts to 1. Configure provider-specific keyed stores where required. Only a trusted adapter proving a definitive refusal may return true from isFailoverEligible. Timeouts and status codes alone cannot establish this.
- verifyAcceptance checks the exact account, provider, request, authorizationId, attempt and receipt against independent evidence. Track final delivery via authenticated callbacks separately. Live push reports accepted. Synthetic tests retain the legacy delivered count. Replays recover the original receipt, so deduplicate metrics by operation.
- Restrict ledger.pending() and ledger.resolve() to authorized operators. Require verifyReview to independently verify the stopped worker, tenant, account, review ID, operator, reason and evidence. Confirm only the original DispatchRecord including its businessKey, fingerprint, authorizationId, attempt and verified receipt. For a lost roster require the exact protected roster or verify no send and review new authorization. A no-effect decision requires affirmative proof and a fresh grant ID. Never clear an unknown by timeout. Keep result and replay records for the entire reuse horizon.

Provider-agnostic outbound message dispatcher for the AbsoluteJS
ecosystem.

**Docs:** [absolutejs.com/documentation/dispatch](https://absolutejs.com/documentation/dispatch)

**What it is.** One factory (`createDispatcher`) returning a
`Dispatcher` with three channels (`email` / `messaging` / `push`). Adapters
plug into each channel. The substrate around the adapters — metrics,
OTel, audit emission, error handling — is uniform.

**What it solves.** Every package that needs to send a transactional
message currently brings its own SMTP / SMS / push client.
`@absolutejs/auth`'s magic-link routes assume the host emails the
token. `@absolutejs/sync-pack-digest` explicitly says "_Host-supplied
email sender. The pack does NOT own transport_". The control plane
needs invoice-failed / quota-warning emails. Centralizing through one
dispatcher means each consumer plugs into one place.

## Install

```sh
bun add @absolutejs/dispatch
# Plus one or more adapter siblings:
bun add @absolutejs/dispatch-resend       # Resend (email)
bun add @absolutejs/dispatch-postmark     # Postmark (email)
bun add @absolutejs/dispatch-twilio       # Twilio messaging
bun add @absolutejs/dispatch-telnyx       # Telnyx messaging
# ...etc
```

## Usage

```ts
import { createDispatcher } from "@absolutejs/dispatch";
import { createResendAdapter } from "@absolutejs/dispatch-resend";
import { Resend } from "resend";

const resend = new Resend(process.env.RESEND_KEY!);

const dispatcher = createDispatcher({
  protection,
  email: createResendAdapter({ client: resend }),
  defaultFrom: { email: "no-reply@acme.io" },
});

await dispatcher.email({
  to: "alice@example.com",
  subject: "Welcome to Acme",
  text: "Hi Alice, click here to verify: ...",
  tenant: "tenant-A",
  idempotencyKey: "v11:welcome:42",
});
```

## Sending from your own app

For an app that sends its own email and texts through its own provider account,
`createAppProtection` supplies everything `protection` asks for. It records each
send in the app's PostgreSQL and creates its tables on first use.

```ts
import { createDispatcher } from "@absolutejs/dispatch";
import { createAppProtection } from "@absolutejs/dispatch/app";
import { createResendAdapter } from "@absolutejs/dispatch-resend";
import { Resend } from "resend";

const protection = createAppProtection({
  connectionString: process.env.DATABASE_URL ?? "",
});
const dispatcher = createDispatcher({
  protection,
  email: createResendAdapter({ client: new Resend(process.env.RESEND_KEY) }),
  defaultFrom: { email: "hello@acme.io" },
});

await dispatcher.email({
  tenant: "app",
  idempotencyKey: `v1:welcome:${user.id}`,
  to: user.email,
  subject: "Welcome to Acme",
  text: "Hi Alice",
});
```

- `tenant` is always `"app"`. The key starts with `v1:` and names the event, so
  asking twice sends once, from any server and after a restart. Other text under
  a used key is refused.
- If the provider refuses, the same send can be tried again.
- If it never answers, the message may have arrived. Resend is asked again under
  the same key for 20 hours, which cannot send twice. Any other provider's send
  waits: `protection.held()` lists them, and `protection.release(id, review)`
  lets one go out again after you looked it up at the provider.
- `mayReceive` is asked right before each send. Use it for anything a person can
  opt out of.
- Postmark, Resend, Telnyx and Twilio work as they are. Name another one in
  `providers` only if its client makes a single request per send.
- The record holds no recipient and no text.

Push, and hosts that send for several customers, need a `DispatchProtection` of
their own, as described above.

## API

### `createDispatcher(options)`

```ts
type DispatcherOptions = {
  email?: EmailAdapter;
  messaging?: MessagingAdapter;
  push?: PushAdapter;
  policies?: readonly DispatchPolicy[];
  defaultFrom?: { email?: string; messaging?: MessagingEndpoint };
  onError?: (error: unknown, channel: DispatchChannel, message) => void;
  tracerProvider?: TracerProvider; // OTel
  audit?: AuditLike; // @absolutejs/audit instance
};
```

Returns `{ email, messaging, push, metrics }`. Calling a channel without an
adapter throws `DispatchUnsupportedError`.

### `dispatcher.email(message)` / `.messaging(message)` / `.push(message)`

```ts
type EmailMessage = {
  to: string | ReadonlyArray<string>;
  from?: string;
  subject: string;
  text?: string;
  html?: string;
  replyTo?: string;
  cc?: string | ReadonlyArray<string>;
  bcc?: string | ReadonlyArray<string>;
  headers?: Record<string, string>;
  tenant?: string;
  metadata?: Record<string, unknown>; // adapter-specific extras
};

type MessagingMessage = {
  to: { address: string; transport: "sms" | "mms" | "rcs" | "whatsapp" };
  from?: { address: string; transport: "sms" | "mms" | "rcs" | "whatsapp" };
  content:
    | { kind: "text"; text: string }
    | {
        kind: "media";
        mediaUrls: readonly string[];
        text?: string;
        subject?: string;
      }
    | {
        kind: "template";
        id: string;
        variables?: Readonly<Record<string, string>>;
      }
    | {
        kind: "rich";
        text: string;
        title?: string;
        mediaUrl?: string;
        actions?: readonly MessagingAction[];
      };
  fallbacks?: readonly {
    transport: "sms" | "mms" | "whatsapp";
    from?: MessagingEndpoint;
    content?: MessagingContent;
  }[];
  sendAt?: string;
  idempotencyKey?: string;
  privacy?: {
    addressRetention?: "obfuscate" | "retain";
    contentRetention?: "discard" | "retain";
  };
  consent?: {
    programId: string;
    purpose: string;
  };
  extensions?: Readonly<Record<string, unknown>>;
  tenant?: string;
  metadata?: Record<string, unknown>;
};

type PushMessage = {
  to: string; // device token OR topic
  title?: string;
  body: string;
  idempotencyKey?: string;
  actions?: ReadonlyArray<{ id: string; label: string; deepLink?: string }>;
  badge?: number;
  deepLink?: string;
  sound?: string;
  data?: Record<string, unknown>;
  tenant?: string;
  metadata?: Record<string, unknown>;
};
```

### Production push lifecycle

`createPushLifecycle()` owns the provider-neutral device layer above APNs,
FCM, and Web Push: tenant-isolated registration, user/device/topic targeting, bounded
concurrency, retries, invalid-token retirement, and idempotent fanout. Resolve
the adapter per subscription to support tenant-specific credentials.

```ts
import { createPushLifecycle } from "@absolutejs/dispatch";
import { createPostgresPushSubscriptionStore } from "@absolutejs/dispatch-push-postgres";

const push = createPushLifecycle({
  adapterFor: ({ platform, tenant }) => adapters.forTenant(tenant, platform),
  protection,
  store: createPostgresPushSubscriptionStore(transactionRunner),
});

await push.register({
  deviceId: "iphone-15",
  platform: "apns",
  tenant: "acme",
  token,
  topics: ["incidents"],
  userId: "user-42",
});

// Authenticated apps use server-issued installation identities. Pass this
// lifecycle directly as Auth's push registrar; ownership is checked on every
// native-token or browser-subscription rotation and removal.
const installation = await push.registerInstallation({
  platform: "apns",
  tenant: "acme",
  token,
  topics: ["incidents"],
  userId: "user-42",
});

await push.registerInstallation({
  platform: "webpush",
  subscription: {
    endpoint: "https://push.example/subscription-id",
    keys: { auth: "browser-auth-key", p256dh: "browser-public-key" },
  },
  tenant: "acme",
  topics: ["incidents"],
  userId: "user-42",
});

await push.send(
  { tenant: "acme", topic: "incidents" },
  {
    body: "Database latency is elevated",
    deepLink: "absolute://incidents/42",
    idempotencyKey: "v11:incident-42:opened",
    sound: "default",
    title: "Production alert",
  },
);
```

Ambiguous provider failures are recorded as `indeterminate` instead of being
silently retried after a lease expires. This prevents a crashed worker from
double-delivering a notification whose provider acknowledgement was lost.

Returns `MessagingDispatchResult { id?, provider, at, delivery }`. The
`delivery` record carries the requested and actual transports plus normalized
primary/fallback attempts. Throws on adapter
failure; `onError` fires before re-throw.

### Fail over to another messaging provider

Configure an ordered list of backup adapters when constructing the dispatcher. Each adapter decides which of its own errors proves that the provider declined the send for a route-specific reason. Older adapters can receive fallback sends and stop the chain if they throw.

```ts
const dispatch = createDispatcher({
  protection,
  messaging: twilio,
  messagingFailover: {
    backups: [
      { adapter: telnyx, when: (message) => message.to.transport === "sms" },
    ],
  },
});
```

Dispatch authorizes each provider before contacting it. Timeouts, unknown outcomes and policy denials stop routing. The result identifies the accepting provider and lists the contacted providers in `providerAttempts`. Per-message `fallbacks` still configure transport changes within an adapter.

Live failover uses the same protected ledger as direct sends. Reconcile unknown attempts before resubmission.

### Pre-send authorization policies

Policies run in order before the adapter or vendor receives a message and may
perform durable asynchronous lookups. `@absolutejs/compliance` supplies a
messaging-consent policy.

```ts
const dispatcher = createDispatcher({
  protection,
  policies: [messagingConsentPolicy],
  messaging,
});

await dispatcher.messaging({
  content: { kind: "text", text: "Database latency is elevated" },
  consent: { programId: "acme-alerts", purpose: "incident-alerts" },
  to: { address: "+12025550100", transport: "sms" },
});
```

### `dispatcher.metrics()`

```ts
{
  sent: number;
  failed: number;
  byChannel: {
    email: {
      sent, failed;
    }
    messaging: {
      sent, failed;
    }
    push: {
      sent, failed;
    }
  }
}
```

## Substrate pattern

### OpenTelemetry

When `tracerProvider` is set, every send emits a
`dispatch.<channel>.send` span (`dispatch.email.send`, etc.) with:

- `abs.tenant` (when `message.tenant` is supplied)
- `dispatch.channel` (`email` / `messaging` / `push`)
- `dispatch.provider` (the adapter name, updated to the result provider on success)
- `dispatch.recipient_count` (addresses are intentionally excluded from spans)
- `dispatch.message_id` (when the adapter returns one)

Updating the provider from the result keeps broker/delegating adapters
observable without leaking their routing implementation.

Status `OK` on success; `ERROR` + `recordException` on failure.

### Audit emission

When `audit` is supplied (any `@absolutejs/audit` `Audit` instance),
every send emits a `dispatch.<channel>.<outcome>` event:

- `kind`: `dispatch.email.sent` / `dispatch.email.failed` (etc.)
- `actor`: `message.tenant` (when set), else `'system'`
- `target`: the recipient
- `metadata`: `{ channel, provider, messageId?, error? }`

Audit emission is fire-and-forget — if your audit sink fails, the
dispatch still succeeds. Failed audit observations count toward dispatch_audit and emit a generic warning. With Audit 0.3 await audit.close() at shutdown and handle the drain failure separately. Never repeat a confirmed send to repair its audit record. For durable evidence stage an intent through the Audit outbox in your transaction.

The audit dep is **optional** — `@absolutejs/audit` is a peer-dep with
`peerDependenciesMeta.optional: true`, so consumers without it
installed just pass `audit: undefined`.

## Health checks

`@absolutejs/dispatch/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createDispatchHealthChecks } from "@absolutejs/dispatch/health";

const checker = createHealthChecker({
  checks: createDispatchHealthChecks({ group: "Messages" }),
});
```

| Check                                                   | Audience | Warns                                                                | Fails                                                                                                           |
| ------------------------------------------------------- | -------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `dispatch_email`, `dispatch_messaging`, `dispatch_push` | public   | 1% of a provider's sends failed, or one hasn't answered for a minute | 3 in a row or half of them; at once for a refused key, a used-up allowance, an unapproved sender or no provider |
| `dispatch_delivery`                                     | public   | 20% of accepted messages never arrived, in the last hour             | half of them                                                                                                    |
| `dispatch_failover`                                     | team     | the main provider turned messages away and a backup sent them        | 3 in a row                                                                                                      |
| `dispatch_push_devices`                                 | team     | the subscription store failed                                        | 3 in a row                                                                                                      |
| `dispatch_push_tokens`                                  | team     | half of the devices were refused and switched off, in the last hour  | 90%                                                                                                             |
| `dispatch_receipts`                                     | team     | the claim or idempotency store failed, or a send can't be confirmed  | 3 in a row                                                                                                      |
| `dispatch_policies`                                     | team     | a policy threw (a policy that says no never counts)                  | 3 in a row                                                                                                      |
| `dispatch_audit`                                        | team     | the audit sink failed                                                | 3 in a row                                                                                                      |

Sends record as they run. `dispatch_delivery` needs one line in the handler for
your provider's events:

```ts
import { recordMessagingDelivery } from "@absolutejs/dispatch/health";

const onEvent = (event: MessagingEvent) => {
  recordMessagingDelivery(event);
  // ...
};
```

Quiet is never broken. One person's wrong address, opt-out or removed app never
counts. Content a provider rejects (other 4xx answers) only warns, after 6 in a
row. Shares need at least 5 sends, or 20 messages or devices. Messages never
hold recipients, content or error text.

A failure's meaning comes from the provider's answer: its status and the codes
in its text. An adapter that knows its provider's codes better can say so: set
`dispatchFailure` on the error it throws to `"person"` (one person's address,
number or device) or to a failure kind (`credentials`, `allowance`, `sender`,
`not-configured`, `busy`, `timeout`, `down`, `refused`, `error`), and the check
takes it at its word. It is a plain property (typed `DispatchFailureHint`), so
an adapter needs nothing new from this package and older versions ignore it.

Options: `windowMs` (5 min), `failAfter` (3), `warnShare`
(`{ sends: 0.01, delivery: 0.2 }`), `stuckAfterMs` (1 min), `graceMs` (2 min
after start, while a failing check passes with `observed.wouldBe`), `exclude`
and `describe`. The log is per process: each instance reports what it saw
itself.

## Bundled adapters

These ship in core for tests + dev. Production deployments use the
sibling vendor adapters.

### `memoryEmailAdapter({ max?, idGenerator? })`

In-process FIFO tail. `inspect()` returns captured messages oldest-
first; `clear()` empties. Useful for asserting "did we email Alice
when she signed up?" in tests without a real SMTP server.

### `memoryMessagingAdapter({ max? })` / `memoryPushAdapter({ max? })`

Same shape, same usage.

### `consoleEmailAdapter({ stream? })` / `consoleMessagingAdapter` / `consolePushAdapter`

JSON-per-line to stdout (or stderr). Useful for `bun --watch` dev so
you can see exactly what would be sent without burning provider
credits.

## What this package does NOT do

- **Template rendering.** Messages are pre-rendered. Pair with
  `@react-email`, `mjml`, `handlebars`, or whatever you like.
- **Per-recipient rate limiting.** Compose with
  `@absolutejs/rate-limit` for "max 5 magic-links per email per hour"
  gating.
- **Bounce / complaint handling.** Each provider's SDK exposes
  webhooks for these.
- **Scheduling / queueing.** For delayed sends use `@absolutejs/queue`
  with a handler that calls `dispatcher.email(...)`.

## License

[BSL-1.1](./LICENSE) with a Tier-A carveout: you can't use this to
operate a hosted message-dispatch / transactional-email / SMS / push
SaaS that competes with hosted offerings (Resend, Postmark, SendGrid,
Mailgun, AWS SES managed, Twilio, Vonage, Pushwoosh, OneSignal, FCM
managed, Knock). You CAN use it as one piece of your own application
(including your own SaaS). Auto-converts to Apache 2.0 on 2030-05-30.

## Historical 0.10 migration (superseded)

Use Reliability 0.2 for keyed provider failover. Keep scope, tenant and key stable and nonblank. Set `messagingFailover.idempotency.leaseMs` to a positive whole number covering the entire route (default 60000 ms). Custom stores must atomically fence expired tokens, record execution before sending and preserve uncertain outcomes. Reconcile indeterminate sends with the provider before taking further action. Update webhook adapters and migrate the shared inbox before restarting workers.

## Managed inbound events in 0.11.1

Apply DISPATCH_INBOX_SCHEMA_SQL in a new migration. Stop old intake and
workers together. Quarantine old rows, including ambiguous starts. Use the
Twilio importer only with independent pending evidence. Reconcile older
successful events and reject replay of pre-cutover traffic at authorization.
Use a separate database role for these tables. Back up the codec keys.

```ts
const managed = createPostgresDispatchInbox({
  scope: { provider, tenant, account, stream },
  runner,
  codec,
  authorize,
  verifyReview,
});
```

Supply an authenticated encryption codec that binds each object to the
provided binding and retains older keys for reads. Set a trusted fixed scope
per endpoint and worker. Bind accounts to verified provider credentials.
Authorize each admission, execution, inspection and review against current
host permissions. Admission receives the normalized event. Worker admission
can also run without an event. Only pass verified envelopes to admit.
Never expose this trusted backend API directly to network callers.

Intake commits the complete batch before optional inline execution. Workers
use the same Reliability start marker. A handler or completion failure
leaves protected work for pending() and resolve(). Review requires evidence
of a stopped worker and the exact outcome including all consent mutations.
Confirm with original evidence or require verified no effect before allowing
a new execution. Keep grant and review evidence outside message bodies.
Use opaque actor and evidence references. Completion deletes protected
content atomically and preserves the replay fingerprint. Keep the dedicated
tables out of generic inbox sweeping jobs.

Apply DISPATCH_CAPTURE_SQL for createPostgresDispatchCapture(runner, codec).
Keep this protected mapping for as long as provider lookup or recovery is
possible. Use a distinct provider account scope. Persist the original grant
and request for reviewed lookup. No response ID means no automated recovery.

## Native push cutover in 0.12

Stop old writers and isolate legacy receipts. Use a fresh cutover key namespace and one runtime copy of Dispatch 0.12. Apply DISPATCH_SCHEMA_SQL, DISPATCH_CAPTURE_SQL, PUSH_ACK_SCHEMA_SQL and the push-postgres 0.5 subscription schema. Keep historical subscriptions for inventory. Re-register each installation through a trusted endpoint after proving ownership and token binding. Pass the adapter's nativeRoute as route. Route strings are fcm:PROJECT or apns:TEAM:BUNDLE:production (or sandbox). Never assign a route to an old token by inference. Use separate lifecycle instances for separately authorized provider accounts.

Configure protection.native.capture with createPostgresDispatchCapture(runner, codec) and native.verifyRegistration with a live host verifier for the exact input. Use protected result storage and retain each exact DispatchAttempt received by authorize in protected host storage before allowing dispatch. The adapter rechecks permission and the device revision after credential acquisition. A committed change cannot recall a request already on the wire. For explicitly approved FCM direct audiences, supply native.authorizeAudience. Fanout accepts device tokens only. Provider validation is separate from delivery.

Keep retriesDisabled and verifyAcceptance enabled. In verifyAcceptance compare the receipt against the protected capture loaded for the exact attempt. An authenticated matching response means acceptance. No ID, ambiguous response or lost outcome means review. Never automatically resubmit. Use recoverNativePush(protection, attempt, store) for separately authorized reconciliation. It reads protected evidence and conditionally retires only that registration on definitive invalidation, without sending. Reconcile an interrupted outer ledger through audited review before closing the operation.

For device delivery, pass the opaque absolutePushReceipt from notification data and a stable non-secret evidence reference to the function returned by createPostgresPushAcknowledgements({runner, protection, verifyDevice}). Resolve the original attempt from trusted storage. The host must independently authenticate the device and bind its evidence to the exact accepted attempt, tenant, route, registration revision and receipt. The reference alone is not authentication. The first verified acknowledgement is durable and duplicates return its time. Topic and condition sends cannot establish per-device delivery.

### 0.13 registration cutover

Stop all old writers and inventory legacy subscriptions offline. Require reviewed removal and fresh credentials for unbound rows. Use a transactional store enforcing stable owner, installation, route and credential history. Pass the returned subscription revision as `expectedRevision` on every rotation and removal. Configure `protection.native.verifyRegistration` and `verifyRemoval` to check the authenticated device, tenant, account, route and live permission for each operation. Never accept a route from a browser. On conflict stop and reconcile the original installation. Changing platforms requires removal and a new credential.

Web Push uses the same protected capture and device acknowledgement contract as APNs and FCM. Use the PWA adapter with a verified installation and fanout even for a single device. A 201 with a validated resource reference establishes acceptance only. Review missing evidence and resume conditional retirement from captured 404 or 410 evidence. Never log endpoint URLs or keys.

### Migrating to 0.14

Stop old workers and quarantine queued work. Use a fresh cutover namespace.
Before enqueue, construct notificationRequest(account, channel, message, registration)
and persist approval of its operation and fingerprint with the verified purpose,
owners, destination permissions and current preference revisions. For fanout use
fanoutMessage per subscription with its exact registration ID and revision.
Configure protection.preferences.verify against those immutable approvals.
Return true only after checking every current owner, permission and revision.
A denial ends that key with DispatchSuppressedError or a suppressed device outcome.
Use a fresh approval and operation even after re-enrollment. Provider scheduling,
opaque audiences and transport fallbacks must move to the host queue.
Custom adapters must consumeDispatchPermit synchronously and await
recheckDispatchPermit immediately before the single network request.
Set recordStop on PostgreSQL inboxes to durably suppress verified destinations
before acknowledgement. Custom inboxes must enforce the same order. Treat START
as evidence only. Provider acceptance remains separate from delivery.

Use lookupEmailReceipt with the original provider, exact message including sender defaults, and a separate live read authorization. Missing evidence requires reconciliation. This never sends or claims work.

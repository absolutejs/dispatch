// Read configuration and message shapes without calling a provider or store.
const from = "@absolutejs/dispatch";
const targets = [
  { from, name: "memoryEmailAdapter" },
  { from, name: "memoryPushAdapter" },
  { from, name: "memoryMessagingAdapter" },
  { from, name: "createDispatcher", methods: ["email", "messaging", "push"] },
  {
    from,
    name: "createPushLifecycle",
    methods: [
      "register",
      "registerInstallation",
      "remove",
      "removeInstallation",
      "send",
    ],
  },
  {
    from,
    name: "createPostgresDispatchInbox",
    methods: ["admit", "drain", "resolve"],
  },
];
function inspectDispatch(r, { absent, unknown }) {
  const { get, call, errors, pending, prod, warnings } = r;
  const { method, name } = call;
  if (name.startsWith("memory")) {
    if (get("$self") !== absent && !r.object("$self")) return;
    r.limit("max", 0);
    if (name === "memoryEmailAdapter") r.callback("idGenerator", true);
    return;
  }
  const inbox = name === "createPostgresDispatchInbox";
  function choice(key, values) {
    const value = get(key);
    if (value === unknown) pending.add(key);
    else if (!values.includes(value)) errors.add("Check " + key);
  }
  function text(value, label) {
    if (value === unknown) pending.add(label);
    else if (typeof value !== "string" || !value.trim())
      errors.add("Supply nonblank " + label);
  }
  function list(key) {
    const rows = call.members(key, "list");
    if (!rows) {
      if (get(key) === unknown && !call.objectLiteral(key)) pending.add(key);
      else errors.add("Supply a list for " + key);
    } else if (!rows.length) errors.add("Supply at least one " + key);
    else for (const item of rows) text(item.literal("$self"), key);
  }
  if (method && inbox && method !== "resolve") {
    r.text("$self");
    const provider = call.receiverLiteral("scope.provider");
    if (
      typeof provider === "string" &&
      typeof get("$self") === "string" &&
      provider !== get("$self")
    )
      errors.add("Match the inbox provider scope");
    if (method === "drain") {
      const handler = call.argumentCallback(1);
      if (handler === unknown) pending.add("handler");
      else if (handler !== true) errors.add("Provide a drain handler");
      const count = call.argumentLiteral(2);
      if (count === unknown) pending.add("limit");
      else if (
        count !== absent &&
        (!Number.isSafeInteger(count) || count < 1 || count > 500)
      )
        errors.add("Use a drain limit from 1 to 500");
    } else {
      const account = call.argumentLiteral(1),
        expected = call.receiverLiteral("scope.account");
      text(account, "account");
      if (
        typeof expected === "string" &&
        typeof account === "string" &&
        expected !== account
      )
        errors.add("Match the inbox account scope");
      const events = call.argumentMembers(2, "$self", "list");
      if (!events) {
        if (call.argumentLiteral(2) === unknown) pending.add("events");
        else errors.add("Supply an event batch");
      } else {
        if (!events.length || events.length > 500)
          errors.add("Admit 1 to 500 events");
        const ids = new Set();
        for (const event of events) {
          const id = event.literal("id");
          text(id, "event id");
          if (typeof id === "string" && ids.has(id))
            errors.add("Use distinct event ids");
          ids.add(id);
          if (event.literal("value") === absent)
            errors.add("Supply the event value");
        }
      }
    }
    return;
  }
  if (!r.object("$self")) return;
  if (inbox) {
    if (method === "resolve") {
      for (const key of ["eventId", "reviewId", "actor", "reason", "evidence"])
        r.text(key);
      choice("decision", ["confirm", "no-effect"]);
    } else {
      for (const key of ["provider", "tenant", "account", "stream"])
        r.text("scope." + key);
      r.methods("runner", "transaction");
      r.methods("codec", "seal", "open");
      r.callback("authorize");
      r.callback("verifyReview");
      r.callback("recordStop", true);
    }
    return;
  }
  if (!method) {
    const synthetic = get("synthetic");
    if (synthetic !== absent) choice("synthetic", [true, false]);
    if (synthetic === true) {
      if (prod) errors.add("Synthetic dispatch is for offline fixtures");
      if (get("protection") !== absent)
        errors.add("Do not mix synthetic and protected dispatch");
    } else if (synthetic !== unknown || get("protection") !== absent) {
      if (r.object("protection")) {
        for (const field of ["tenant", "account", "cutover"])
          r.text("protection." + field);
        for (const field of [
          "approve",
          "authorize",
          "retriesDisabled",
          "verifyAcceptance",
          "preferences.verify",
        ])
          r.callback("protection." + field);
        choice("protection.ledger.durable", [true]);
      }
    }
    r.callback("clock", true);
    if (name === "createDispatcher") {
      r.callback("onError", true);
      const channels = ["email", "messaging", "push"];
      if (channels.every((c) => get(c) === absent))
        warnings.add("Configure a delivery adapter");
      for (const field of channels)
        if (get(field) !== absent && !call.factory(field)?.name)
          r.methods(field, "send");
      if (
        get("messagingFailover") !== absent &&
        r.object("messagingFailover")
      ) {
        r.required("messaging");
        const backups = call.members("messagingFailover.backups", "list");
        if (!backups && get("messagingFailover.backups") === unknown)
          pending.add("backups");
        else if (!backups?.length) errors.add("Provide failover backups");
        if (get("messagingFailover.idempotency") !== absent)
          r.text("messagingFailover.idempotency.scope");
      }
    } else {
      r.callback("adapterFor");
      for (const key of [
        "idGenerator",
        "isInvalidTokenError",
        "isRetryableError",
        "retryDelay",
      ])
        r.callback(key, true);
      r.limit("concurrency");
      r.limit("maxAttempts");
      r.range("maxAttempts", 100);
      if (call.factory("store")?.name !== "memoryPushSubscriptionStore")
        r.methods("store", "list", "remove", "upsert", "disable");
      if (get("claimStore") !== absent) {
        if (synthetic !== true && synthetic !== unknown)
          errors.add("Migrate legacy fanout claims before protected delivery");
        if (call.factory("claimStore")?.name !== "memoryPushFanoutClaimStore")
          r.methods("claimStore", "claim", "complete", "fail");
      }
    }
    return;
  }
  const synthetic = call.receiverLiteral("synthetic");
  const protectedMode = synthetic !== true && synthetic !== unknown;
  if (name === "createDispatcher") {
    if (call.receiverLiteral(method) === absent)
      errors.add("Configure the requested delivery channel");
    if (protectedMode) {
      r.text("tenant");
      r.text("idempotencyKey");
    } else r.optionalText("idempotencyKey");
    if (method === "email") {
      if (call.isArray("to")) list("to");
      else r.text("to");
      r.text("subject");
      if (get("text") === absent && get("html") === absent)
        warnings.add("Confirm the email body is supplied");
    } else if (method === "push") {
      r.text("to");
      r.text("body");
    } else {
      r.text("to.address");
      r.text("to.transport");
      choice("content.kind", ["template", "text", "media", "rich"]);
      const kind = get("content.kind");
      if (kind === "template") r.text("content.id");
      if (kind === "media") list("content.mediaUrls");
      if (kind === "rich" || kind === "text") r.text("content.text");
    }
    return;
  }
  r.text("tenant");
  if (method === "send") {
    if (get("subscriptionIds") !== absent) list("subscriptionIds");
    else if (get("topic") !== absent) r.text("topic");
    else if (get("deviceId") !== absent) r.text("deviceId");
    else r.text("userId");
    text(call.argumentLiteral(1, "body"), "body");
    if (protectedMode)
      text(call.argumentLiteral(1, "idempotencyKey"), "idempotencyKey");
    return;
  }
  if (method === "remove") {
    r.text("id");
    if (protectedMode)
      errors.add("Use removeInstallation with protected delivery");
    return;
  }
  r.text("userId");
  if (method === "removeInstallation") {
    r.text("installationId");
    if (protectedMode) r.text("expectedRevision");
    return;
  }
  if (method === "register") r.text("deviceId");
  choice("platform", ["apns", "fcm", "webpush"]);
  const platform = get("platform");
  if (platform === "webpush") {
    r.text("subscription.keys.auth");
    r.text("subscription.keys.p256dh");
    r.text("subscription.endpoint");
    r.endpoint("subscription.endpoint");
    const url = get("subscription.endpoint");
    if (typeof url === "string" && !/^https:\/\//i.test(url))
      errors.add("Use HTTPS for web push");
  } else if (platform === "apns" || platform === "fcm") r.text("token");
  if (protectedMode) {
    r.text("route");
    const route = get("route");
    if (
      typeof platform === "string" &&
      typeof route === "string" &&
      (!route.startsWith(platform + ":") ||
        !route.slice(platform.length + 1).trim())
    )
      errors.add("Match the route prefix to the platform");
    if (get("id") !== absent || get("installationId") !== absent)
      r.text("expectedRevision");
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "dispatch diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectDispatch);
  },
};

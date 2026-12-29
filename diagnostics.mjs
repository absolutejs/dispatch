// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createDispatcher",
    from: "@absolutejs/dispatch",
    fields: { synthetic: "boolean", onError: "function", clock: "function" },
  },
  {
    name: "createPostgresDispatchInbox",
    from: "@absolutejs/dispatch",
    fields: {
      recordStop: "function",
      authorize: "function",
      verifyReview: "function",
    },
  },
  {
    name: "createPushLifecycle",
    from: "@absolutejs/dispatch",
    fields: {
      synthetic: "boolean",
      adapterFor: "function",
      clock: "function",
      concurrency: "number",
      idGenerator: "function",
      isInvalidTokenError: "function",
      isRetryableError: "function",
      maxAttempts: "number",
      retryDelay: "function",
    },
  },
];
function inspectDispatch(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      ["concurrency", "maxAttempts"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
  }

  if (
    review.prod &&
    target.fields.synthetic &&
    call.literal("synthetic") === true
  )
    review.warnings.add("Review synthetic dispatch wiring in production");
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

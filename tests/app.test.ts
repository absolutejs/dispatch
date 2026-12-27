import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { createDispatcher, type EmailMessage } from "../src";
import { createAppProtection } from "../src/app";

const url = process.env.DISPATCH_TEST_DATABASE_URL ?? "";
const key = () => `v1:${crypto.randomUUID()}`;
const unclear = () => new Error("socket closed");
const answered = (status: number) => Object.assign(Error("no"), { status });

/** One running server of the app, sending through a stand-in provider. */
const server = (
  provider: string,
  answers: (() => Error | undefined)[] = [],
  options: Partial<Parameters<typeof createAppProtection>[0]> = {},
) => {
  const sent: EmailMessage[] = [];
  const protection = createAppProtection({
    connectionString: url,
    ...options,
  });
  const dispatcher = createDispatcher({
    email: {
      name: provider,
      send: async (message) => {
        sent.push(message);
        const error = answers.shift()?.();
        if (error) throw error;
        return { at: Date.now(), id: crypto.randomUUID(), provider };
      },
    },
    onError: () => {},
    protection,
  });
  const email = (idempotencyKey: string, text = "hello") =>
    dispatcher.email({
      idempotencyKey,
      subject: "Welcome",
      tenant: "app",
      text,
      to: "person@example.test",
    });
  return { email, protection, sent };
};

test("needs a database", () => {
  expect(() => createAppProtection({ connectionString: "" })).toThrow(
    "DATABASE_URL",
  );
});

describe.skipIf(!url)("an app's own sends", () => {
  let db: SQL;
  beforeAll(() => {
    db = new SQL(url, { max: 1 });
  });
  afterAll(() => db.close());

  test("servers starting together both get their tables", async () => {
    const servers = Array.from({ length: 4 }, () => server("resend"));
    const receipts = await Promise.all(
      servers.map(({ email }) => email(key())),
    );
    expect(receipts.every(({ id }) => Boolean(id))).toBe(true);
  });

  test("a message goes out once, also after a restart", async () => {
    const one = key();
    const first = server("resend");
    const receipt = await first.email(one);
    const restarted = server("resend");
    expect(await restarted.email(one)).toEqual(receipt);
    expect(first.sent).toHaveLength(1);
    expect(restarted.sent).toHaveLength(0);
  });

  test("two servers asked at once send it once", async () => {
    const one = key();
    const servers = [server("resend"), server("resend")];
    await Promise.allSettled(servers.map(({ email }) => email(one)));
    expect(servers.flatMap(({ sent }) => sent)).toHaveLength(1);
  });

  test("a key names one message: other text under it is refused", async () => {
    const one = key();
    const app = server("resend");
    await app.email(one);
    await expect(app.email(one, "something else")).rejects.toThrow();
    expect(app.sent).toHaveLength(1);
  });

  test("a clear no can be tried again", async () => {
    const one = key();
    const app = server("twilio", [() => answered(422)]);
    await expect(app.email(one)).rejects.toThrow();
    expect(await app.email(one)).toMatchObject({ provider: "twilio" });
    expect(app.sent).toHaveLength(2);
  });

  test("Resend is asked again under the same key when it never answered", async () => {
    const one = key();
    const app = server("resend", [unclear]);
    await expect(app.email(one)).rejects.toThrow();
    await app.email(one);
    const [before, after] = app.sent.map((mail) => mail.idempotencyKey);
    expect(before).toBeTruthy();
    expect(after).toBe(before);
  });

  test("but not once Resend may have forgotten the key", async () => {
    const one = key();
    const app = server("resend", [unclear]);
    await expect(app.email(one)).rejects.toThrow();
    await db`
      UPDATE absolute_ai_tool_calls
      SET created_at_ms = created_at_ms - ${21 * 60 * 60 * 1000}
      WHERE event_id = ${app.sent[0]?.idempotencyKey ?? ""}`;
    await expect(app.email(one)).rejects.toThrow();
    expect(app.sent).toHaveLength(1);
  });

  test("a provider with no memory holds an unclear send for a person", async () => {
    for (const failure of [unclear, () => answered(503), () => answered(409)]) {
      const one = key();
      const app = server("postmark", [failure]);
      await expect(app.email(one)).rejects.toThrow();
      await expect(app.email(one)).rejects.toThrow();
      expect(app.sent).toHaveLength(1);
      const id = app.sent[0]?.idempotencyKey ?? "";
      const held = await app.protection.held();
      expect(held.map((send) => send.id)).toContain(id);
      await app.protection.release(id, {
        actor: "owner",
        evidence: "Not in the provider's activity",
        reason: "It never arrived",
      });
      await app.email(one);
      expect(app.sent).toHaveLength(2);
      expect(
        (await app.protection.held()).map((send) => send.id),
      ).not.toContain(id);
    }
  });

  test("a provider nobody vouched for sends nothing", async () => {
    const app = server("homemade");
    await expect(app.email(key())).rejects.toThrow();
    expect(app.sent).toHaveLength(0);
    const named = server("homemade", [], { providers: { homemade: {} } });
    await named.email(key());
    expect(named.sent).toHaveLength(1);
  });

  test("a person who opted out gets nothing", async () => {
    const app = server("resend", [], { mayReceive: async () => false });
    await expect(app.email(key())).rejects.toThrow(/suppressed/i);
    expect(app.sent).toHaveLength(0);
  });

  test("the record never holds the recipient or the text", async () => {
    await server("resend").email(key(), "a private sentence");
    const rows = await db`
      SELECT result AS kept FROM absolute_dispatch_results
      UNION ALL SELECT payload::text FROM absolute_ai_tool_calls`;
    const kept = JSON.stringify(rows);
    expect(kept).not.toContain("person@example.test");
    expect(kept).not.toContain("private sentence");
  });
});

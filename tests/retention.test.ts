import { expect, test } from "bun:test";
import {
  memoryEmailAdapter,
  memoryMessagingAdapter,
  memoryPushAdapter,
} from "../src";
for (const factory of [
  memoryEmailAdapter,
  memoryMessagingAdapter,
  memoryPushAdapter,
]) {
  test(
    factory.name + " rejects invalid retention bounds before any send",
    () => {
      for (const max of [-1, 0.5, NaN, Infinity])
        expect(() => factory({ max })).toThrow("max");
    },
  );
}
test("zero retention still acknowledges a synthetic send without keeping the message", async () => {
  const adapter = memoryEmailAdapter({ max: 0 });
  expect(
    (
      await adapter.send({
        to: "fixture@example.test",
        subject: "Test",
        text: "test",
      })
    ).provider,
  ).toBe("memory");
  expect(adapter.inspect()).toHaveLength(0);
});

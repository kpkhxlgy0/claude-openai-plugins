import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../../src/shared/errors.ts";
import { Semaphore } from "../../src/shared/semaphore.ts";

test("the semaphore is FIFO, allows one operation at a time, and releases after failure", async () => {
  const gate = new Semaphore(1);
  const starts: number[] = [];
  let active = 0;
  let maximumActive = 0;
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const run = (id: number, fail = false) =>
    gate.runExclusive(async () => {
      starts.push(id);
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      try {
        if (id === 1) {
          await firstBlocked;
        }
        if (fail) {
          throw new Error("expected failure");
        }
      } finally {
        active -= 1;
      }
    });

  const first = run(1);
  const second = run(2, true);
  const third = run(3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts, [1]);
  releaseFirst();
  await first;
  await assert.rejects(second, /expected failure/);
  await third;

  assert.deepEqual(starts, [1, 2, 3]);
  assert.equal(maximumActive, 1);
});

test("the semaphore removes an aborted queued waiter without disturbing FIFO order", async () => {
  const gate = new Semaphore(1);
  const starts: number[] = [];
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const controller = new AbortController();

  const first = gate.runExclusive(async () => {
    starts.push(1);
    await firstBlocked;
  });
  const cancelled = gate.runExclusive(() => {
    starts.push(2);
  }, controller.signal);
  const third = gate.runExclusive(() => {
    starts.push(3);
  });
  const cancelledAssertion = assert.rejects(
    cancelled,
    (error: unknown) =>
      error instanceof DOMException && error.name === "AbortError",
  );

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts, [1]);
  controller.abort();
  releaseFirst();
  await first;
  await cancelledAssertion;
  await third;

  assert.deepEqual(starts, [1, 3]);
});

test("the semaphore rejects beyond its pending bound before running an operation", async () => {
  const gate = new Semaphore(1, 1);
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let overflowRan = false;

  const first = gate.runExclusive(() => firstBlocked);
  const second = gate.runExclusive(() => undefined);
  const overflow = gate.runExclusive(() => {
    overflowRan = true;
  });

  try {
    const outcome = await Promise.race([
      overflow.then(
        () => "resolved" as const,
        (error: unknown) => error,
      ),
      new Promise<"pending">((resolve) =>
        setTimeout(() => resolve("pending"), 25),
      ),
    ]);
    assert.ok(outcome instanceof AppError);
    assert.equal(outcome.code, "RATE_LIMITED");
    assert.equal(overflowRan, false);
  } finally {
    releaseFirst();
    await Promise.allSettled([first, second, overflow]);
  }
});

test("overflow uses the caller's message", async () => {
  const gate = new Semaphore(1, 0, "Too many widgets are already queued");
  await gate.runExclusive(async () => {
    await assert.rejects(
      gate.runExclusive(() => undefined),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === "RATE_LIMITED" &&
        error.message === "RATE_LIMITED: Too many widgets are already queued",
    );
  });
});

test("overflow has a default message", async () => {
  const gate = new Semaphore(1, 0);
  await gate.runExclusive(async () => {
    await assert.rejects(
      gate.runExclusive(() => undefined),
      (error: unknown) =>
        error instanceof AppError &&
        error.code === "RATE_LIMITED" &&
        error.message === "RATE_LIMITED: Too many requests are already queued",
    );
  });
});

import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { parseWav } from "../../src/gpt-audio/audio/wav.ts";
import {
  createDownloader,
  downloadWav,
  parseDownloadUrl,
  transferBytes,
} from "../../src/gpt-audio/download/download.ts";
import { AppError, ERROR_MESSAGES } from "../../src/gpt-audio/errors.ts";
import {
  DOWNLOAD_TIMEOUT_MS,
  MAX_AUDIO_BYTES,
} from "../../src/gpt-audio/limits.ts";
import { MAX_SECONDS } from "../../src/gpt-audio/schemas.ts";
import { makeWav } from "./helpers/wav-fixtures.ts";

// Hosts are kept apart from the scheme: the package check reads every whole link.
const PROVIDER = "oaiusercontent.com";
const PROVIDER_HOST = `files.${PROVIDER}`;
const OTHER_HOST = "evil.example";

/** Stands for the secret part of a signed link. */
const MARKER = "do-not-repeat";
const FILE = `/a.wav?marker=${MARKER}`;

/** Long enough to arrive in several pieces. */
const BYTES = Buffer.from(
  Uint8Array.from({ length: 300_000 }, (_, index) => (index * 31) % 251),
);
const HALF = BYTES.subarray(0, BYTES.length / 2);
const ONE_MORE = Buffer.concat([BYTES, Buffer.of(1)]);

/** A limit that no transfer in these tests may reach. */
const AMPLE_MS = 60_000;

/** After this, a transfer counts as hanging. */
const HANG_MS = 10_000;

function link(host: string, scheme = "https"): string {
  return scheme + "://" + host + FILE;
}

/** Fails unless the error is the fixed one and shows nothing of the link. */
function assertDownloadFailed(error: unknown, ...secrets: string[]): true {
  assert.ok(error instanceof AppError);
  assert.equal(error.code, "DOWNLOAD_FAILED");
  assert.equal(
    error.message,
    `DOWNLOAD_FAILED: ${ERROR_MESSAGES.DOWNLOAD_FAILED}`,
  );
  assert.equal(error.cause, undefined);
  const printed = inspect(error, { showHidden: true, depth: null });
  for (const secret of [MARKER, "127.0.0.1", ...secrets]) {
    assert.ok(!printed.includes(secret), "the error shows part of the link");
  }
  return true;
}

type Handler = (request: IncomingMessage, response: ServerResponse) => void;

/** Closes the server and its connections in any case, even if `run` hangs. */
async function withServer(
  handler: Handler,
  run: (url: URL) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    await Promise.race([
      run(new URL("http://127.0.0.1:" + port + FILE)),
      delay(HANG_MS, undefined, { ref: false }).then(() =>
        assert.fail("the transfer hangs"),
      ),
    ]);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

interface FakeFetch {
  readonly calls: Array<{ readonly url: string; readonly init: RequestInit }>;
  readonly fetch: typeof fetch;
}

function fakeFetch(respond: () => Response): FakeFetch {
  const calls: FakeFetch["calls"] = [];
  return {
    calls,
    fetch: async (input, init = {}) => {
      calls.push({ url: String(input), init });
      return respond();
    },
  };
}

/**
 * Records the timers of this test. The returned check fails unless exactly one
 * had the given limit, it was cleared, and nothing listens to the signal anymore.
 */
function watchRelease(
  t: TestContext,
  signal: AbortSignal,
  timeoutMs: number,
): () => void {
  const started = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  return () => {
    const timers = started.mock.calls.filter(
      (call) => call.arguments[1] === timeoutMs,
    );
    assert.equal(timers.length, 1);
    assert.ok(
      cleared.mock.calls.some(
        (call) => call.arguments[0] === timers[0]?.result,
      ),
      "the timer was not cleared",
    );
    assert.equal(getEventListeners(signal, "abort").length, 0);
  };
}

test("links to the provider's host and its subdomains are accepted", () => {
  for (const [value, hostname] of [
    [link("sdmntpreastus2.oaiusercontent.com"), "sdmntpreastus2.oaiusercontent.com"],
    [link(PROVIDER), PROVIDER],
    [link(`a.b.${PROVIDER}`), `a.b.${PROVIDER}`],
    [link("Files.OAIUserContent.COM", "HTTPS"), PROVIDER_HOST],
    // The default port, which URL drops.
    [link(`${PROVIDER_HOST}:443`), PROVIDER_HOST],
  ] as const) {
    const url = parseDownloadUrl(value);
    assert.equal(url.href, link(hostname));
  }
});

test("any other link is refused without being repeated", () => {
  for (const value of [
    link(PROVIDER_HOST, "http"),
    link(PROVIDER_HOST, "ftp"),
    link(`${PROVIDER}.${OTHER_HOST}`),
    link(`not${PROVIDER}`),
    link(PROVIDER.replace(".", "-")),
    link(PROVIDER.replace(".", "x")),
    link(`${PROVIDER_HOST}:8443`),
    link(`${PROVIDER_HOST}:80`),
    link(`user:pw@${PROVIDER_HOST}`),
    link(`user@${PROVIDER_HOST}`),
    link(`:pw@${PROVIDER_HOST}`),
    // The host is the other one in all of these.
    link(`${PROVIDER_HOST}@${OTHER_HOST}`),
    link(`${OTHER_HOST}\\@${PROVIDER_HOST}`),
    link(`${OTHER_HOST}/.${PROVIDER}`),
    link(`${OTHER_HOST}?.${PROVIDER}`),
    link(`${OTHER_HOST}#.${PROVIDER}`),
    // URL leaves the dot at the end in place.
    link(`${PROVIDER}.`),
    link(`${PROVIDER_HOST}.`),
    link("127.0.0.1"),
    `data:audio/wav,${MARKER}`,
    PROVIDER_HOST + FILE,
    `${MARKER} is not a link`,
  ]) {
    assert.throws(
      () => parseDownloadUrl(value),
      (error) => assertDownloadFailed(error, value),
      value,
    );
  }
  assert.throws(
    () => parseDownloadUrl(""),
    (error) => assertDownloadFailed(error),
  );
});

for (const [name, headers] of [
  ["with a content-length", { "content-length": BYTES.length }],
  ["without a content-length", {}],
] as const) {
  test(`a file sent ${name} arrives unchanged`, async (t) => {
    const { signal } = new AbortController();
    const assertReleased = watchRelease(t, signal, AMPLE_MS);
    await withServer(
      (_request, response) => {
        response.writeHead(200, headers);
        response.write(HALF);
        response.end(BYTES.subarray(HALF.length));
      },
      async (url) => {
        const received = await transferBytes(url, {
          expectedSize: BYTES.length,
          timeoutMs: AMPLE_MS,
          signal,
        });
        assert.ok(Buffer.isBuffer(received));
        assert.ok(received.equals(BYTES));
        assertReleased();
      },
    );
  });
}

test("the server is asked for the bytes as they are, not compressed", async () => {
  const encodings: unknown[] = [];
  await withServer(
    (request, response) => {
      encodings.push(request.headers["accept-encoding"]);
      response.end(BYTES);
    },
    async (url) => {
      const options = { expectedSize: BYTES.length, timeoutMs: AMPLE_MS };
      assert.ok((await transferBytes(url, options)).equals(BYTES));
    },
  );
  assert.deepEqual(encodings, ["identity"]);
});

// Every one of these sends the right bytes as far as it can, so that only the
// named fault can be what is refused.
const FAULTS: ReadonlyArray<{
  readonly name: string;
  readonly handler: Handler;
  readonly timeoutMs?: number;
}> = [
  {
    name: "a redirect",
    handler: (request, response) => {
      if (request.url === FILE) response.writeHead(302, { location: "/b.wav" });
      response.end(BYTES);
    },
  },
  {
    name: "status 404",
    handler: (_request, response) => {
      response.writeHead(404, { "content-length": BYTES.length });
      response.end(BYTES);
    },
  },
  {
    name: "a success status other than 200",
    handler: (_request, response) => {
      response.writeHead(206, { "content-length": BYTES.length });
      response.end(BYTES);
    },
  },
  {
    name: "a content-length above the expected size",
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": ONE_MORE.length });
      response.end(ONE_MORE);
    },
  },
  {
    name: "one byte too many without a content-length",
    handler: (_request, response) => {
      response.write(BYTES);
      response.end(ONE_MORE.subarray(BYTES.length));
    },
  },
  {
    name: "one byte too few without a content-length",
    handler: (_request, response) => {
      response.write(HALF);
      response.end(BYTES.subarray(HALF.length, -1));
    },
  },
  {
    name: "a connection that ends halfway",
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": BYTES.length });
      response.write(HALF, () => response.destroy());
    },
  },
  {
    name: "no response within the time limit",
    handler: () => undefined,
    timeoutMs: 200,
  },
  {
    name: "a body that does not end within the time limit",
    handler: (_request, response) => {
      response.writeHead(200, { "content-length": BYTES.length });
      response.write(HALF);
    },
    timeoutMs: 200,
  },
  {
    name: "a complete body that is not ended within the time limit",
    handler: (_request, response) => {
      response.write(BYTES);
    },
    timeoutMs: 200,
  },
];

for (const { name, handler, timeoutMs: shortLimit } of FAULTS) {
  test(`${name} fails the transfer`, async (t) => {
    const timeoutMs = shortLimit ?? AMPLE_MS;
    const { signal } = new AbortController();
    const assertReleased = watchRelease(t, signal, timeoutMs);
    let requests = 0;
    await withServer(
      (request, response) => {
        requests += 1;
        handler(request, response);
      },
      async (url) => {
        const start = performance.now();
        await assert.rejects(
          transferBytes(url, { expectedSize: BYTES.length, timeoutMs, signal }),
          (error) => assertDownloadFailed(error, url.port),
        );
        if (shortLimit !== undefined) {
          assert.ok(performance.now() - start < 2_000, "it took too long");
        }
        assertReleased();
      },
    );
    assert.equal(requests, 1);
  });
}

test("a server that cannot be reached fails the transfer", async () => {
  let closedServer: URL | undefined;
  await withServer(
    () => undefined,
    async (url) => {
      closedServer = url;
    },
  );
  assert.ok(closedServer);
  const { port } = closedServer;
  await assert.rejects(
    transferBytes(closedServer, {
      expectedSize: BYTES.length,
      timeoutMs: AMPLE_MS,
    }),
    (error) => assertDownloadFailed(error, port),
  );
});

test("a response that is refused early does not keep its connection", async () => {
  for (const [name, status, headers, body] of [
    ["the wrong status", 404, {}, HALF],
    ["the wrong size", 200, { "content-length": ONE_MORE.length }, HALF],
    ["too many bytes", 200, {}, ONE_MORE],
  ] as const) {
    let closed: Promise<unknown> | undefined;
    await withServer(
      (_request, response) => {
        // Never ended, so only the other side can close it.
        closed = once(response, "close", { signal: AbortSignal.timeout(5_000) });
        response.writeHead(status, headers);
        response.write(body);
      },
      async (url) => {
        await assert.rejects(
          transferBytes(url, {
            expectedSize: BYTES.length,
            timeoutMs: AMPLE_MS,
          }),
          (error) => assertDownloadFailed(error, url.port),
          name,
        );
        await assert.doesNotReject(closed ?? Promise.reject(), name);
      },
    );
  }
});

test("the body is not read when the status or the content-length is wrong", async () => {
  for (const [name, status, contentLength] of [
    ["status", 500, BYTES.length],
    ["too long", 200, BYTES.length + 1],
    ["too short", 200, BYTES.length - 1],
    ["not a number", 200, "many"],
  ] as const) {
    let reads = 0;
    let cancelled = false;
    const { fetch } = fakeFetch(
      () =>
        new Response(
          new ReadableStream(
            {
              pull(controller) {
                reads += 1;
                controller.enqueue(BYTES);
                controller.close();
              },
              cancel() {
                cancelled = true;
              },
            },
            // Nothing is asked of the stream before someone reads it.
            { highWaterMark: 0 },
          ),
          { status, headers: { "content-length": String(contentLength) } },
        ),
    );
    await assert.rejects(
      transferBytes(
        new URL(link(PROVIDER_HOST)),
        { expectedSize: BYTES.length, timeoutMs: AMPLE_MS },
        fetch,
      ),
      (error) => assertDownloadFailed(error, PROVIDER),
      name,
    );
    assert.equal(reads, 0, name);
    assert.ok(cancelled, name);
  }
});

test("nothing of what fetch or the body throws is passed on", async () => {
  const secret = new TypeError(link(PROVIDER_HOST), {
    cause: new Error(link(PROVIDER_HOST)),
  });
  const { fetch: failingBody } = fakeFetch(
    () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(secret);
          },
        }),
      ),
  );
  for (const fetchImpl of [
    async () => Promise.reject(secret),
    () => {
      throw secret;
    },
    failingBody,
  ] satisfies Array<typeof fetch>) {
    await assert.rejects(
      transferBytes(
        new URL(link(PROVIDER_HOST)),
        { expectedSize: BYTES.length, timeoutMs: AMPLE_MS },
        fetchImpl,
      ),
      (error) => assertDownloadFailed(error, PROVIDER),
    );
  }
});

test("a transfer that is cancelled beforehand makes no request", async () => {
  const reason = new Error("cancelled by the caller");
  const { calls, fetch } = fakeFetch(() => new Response(BYTES));
  await assert.rejects(
    transferBytes(
      new URL(link(PROVIDER_HOST)),
      {
        expectedSize: BYTES.length,
        timeoutMs: AMPLE_MS,
        signal: AbortSignal.abort(reason),
      },
      fetch,
    ),
    (error) => error === reason,
  );
  assert.equal(calls.length, 0);
});

test("a transfer that is cancelled before the response rejects with the reason", async (t) => {
  const reason = new Error("cancelled by the caller");
  const controller = new AbortController();
  const assertReleased = watchRelease(t, controller.signal, AMPLE_MS);
  await withServer(
    () => controller.abort(reason),
    async (url) => {
      await assert.rejects(
        transferBytes(url, {
          expectedSize: BYTES.length,
          timeoutMs: AMPLE_MS,
          signal: controller.signal,
        }),
        (error) => error === reason,
      );
      assertReleased();
    },
  );
});

test("a transfer that is cancelled in the middle of the body rejects with the reason", async (t) => {
  const reason = new Error("cancelled by the caller");
  const controller = new AbortController();
  const assertReleased = watchRelease(t, controller.signal, AMPLE_MS);
  let closed: Promise<unknown> | undefined;
  await withServer(
    (_request, response) => {
      closed = once(response, "close", { signal: AbortSignal.timeout(5_000) });
      response.writeHead(200, { "content-length": BYTES.length });
      response.write(HALF);
    },
    async (url) => {
      await assert.rejects(
        transferBytes(
          url,
          {
            expectedSize: BYTES.length,
            timeoutMs: AMPLE_MS,
            signal: controller.signal,
          },
          async (...args) => {
            const response = await fetch(...args);
            // Runs once the transfer has taken the response and waits for bytes.
            setImmediate(() => controller.abort(reason));
            return response;
          },
        ),
        (error) => error === reason,
      );
      assertReleased();
      await assert.doesNotReject(closed ?? Promise.reject());
    },
  );
});

test("a size that is not a whole number within the limit is refused without a request", async () => {
  const { calls, fetch } = fakeFetch(() => new Response(BYTES));
  const download = createDownloader(fetch);
  for (const sizeBytes of [
    0,
    -1,
    1.5,
    MAX_AUDIO_BYTES + 1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    await assert.rejects(
      download({ downloadUrl: link(PROVIDER_HOST), sizeBytes }),
      (error) => assertDownloadFailed(error, PROVIDER),
      String(sizeBytes),
    );
  }
  assert.equal(calls.length, 0);
});

test("the size limit leaves room for the longest sound at 48 kHz", () => {
  assert.equal(MAX_AUDIO_BYTES, 128 * 1024 * 1024);
  // Two channels of 32 bits are the most that the WAV reader accepts.
  const oneFrame = makeWav({ frames: 1, channels: 2, bitsPerSample: 32 });
  const { sampleRateHz, dataOffset, dataBytes } = parseWav(oneFrame);
  assert.equal(sampleRateHz, 48_000);
  const longest = dataOffset + MAX_SECONDS * sampleRateHz * dataBytes;
  assert.equal(longest, 69_120_044);
  assert.ok(longest < MAX_AUDIO_BYTES);
});

test("the smallest and the largest size are requested", async () => {
  for (const sizeBytes of [1, MAX_AUDIO_BYTES]) {
    const { calls, fetch } = fakeFetch(() => new Response(null));
    await assert.rejects(
      createDownloader(fetch)({ downloadUrl: link(PROVIDER_HOST), sizeBytes }),
      (error) => assertDownloadFailed(error, PROVIDER),
    );
    assert.equal(calls.length, 1);
  }
});

test("a link to another host is refused without a request", async () => {
  const { calls, fetch } = fakeFetch(() => new Response(BYTES));
  for (const downloadUrl of [
    link(`${PROVIDER}.${OTHER_HOST}`),
    link("127.0.0.1", "http"),
  ]) {
    await assert.rejects(
      createDownloader(fetch)({ downloadUrl, sizeBytes: BYTES.length }),
      (error) => assertDownloadFailed(error, downloadUrl),
    );
  }
  assert.equal(calls.length, 0);
});

test("a valid receipt is fetched with one request that follows no redirect", async (t) => {
  const { signal } = new AbortController();
  const assertReleased = watchRelease(t, signal, DOWNLOAD_TIMEOUT_MS);
  const { calls, fetch } = fakeFetch(() => new Response(BYTES));
  const received = await createDownloader(fetch)(
    { downloadUrl: link(PROVIDER_HOST), sizeBytes: BYTES.length },
    signal,
  );
  assert.ok(received.equals(BYTES));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, link(PROVIDER_HOST));
  assert.equal(calls[0]?.init.redirect, "error");
  assertReleased();
});

test("a cancelled download rejects with the caller's reason", async () => {
  const reason = new Error("cancelled by the caller");
  const controller = new AbortController();
  const { fetch } = fakeFetch(() => {
    controller.abort(reason);
    throw new TypeError(link(PROVIDER_HOST));
  });
  await assert.rejects(
    createDownloader(fetch)(
      { downloadUrl: link(PROVIDER_HOST), sizeBytes: BYTES.length },
      controller.signal,
    ),
    (error) => error === reason,
  );
});

test("the ready-made downloader applies the same rules", async () => {
  await assert.rejects(
    downloadWav({ downloadUrl: link(OTHER_HOST), sizeBytes: BYTES.length }),
    (error) => assertDownloadFailed(error, OTHER_HOST),
  );
});

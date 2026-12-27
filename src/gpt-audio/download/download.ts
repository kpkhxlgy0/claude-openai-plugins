import type { WavReceipt } from "../codex/audit.ts";
import { audioError } from "../errors.ts";
import { DOWNLOAD_TIMEOUT_MS, MAX_AUDIO_BYTES } from "../limits.ts";

const PROVIDER_DOMAIN = "oaiusercontent.com";

export interface TransferOptions {
  readonly expectedSize: number;
  /** For the whole transfer, from the request to the last byte of the body. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type Downloader = (
  receipt: WavReceipt,
  signal?: AbortSignal,
) => Promise<Buffer>;

function isProviderHost(hostname: string): boolean {
  return (
    hostname === PROVIDER_DOMAIN || hostname.endsWith(`.${PROVIDER_DOMAIN}`)
  );
}

/**
 * Accepts only https links to the provider's domain, on the default port and
 * without credentials. A signed link works like a password, so the error does
 * not repeat it.
 */
export function parseDownloadUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // The error of URL holds the whole value.
    throw audioError("DOWNLOAD_FAILED");
  }
  if (
    url.protocol !== "https:" ||
    !isProviderHost(url.hostname) ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw audioError("DOWNLOAD_FAILED");
  }
  return url;
}

/** Undefined when the response is not the expected file. */
async function readExpectedBody(
  { status, headers, body }: Response,
  expectedSize: number,
): Promise<Buffer | undefined> {
  const contentLength = headers.get("content-length");
  if (
    status !== 200 ||
    (contentLength !== null && Number(contentLength) !== expectedSize)
  ) {
    // An unread body would keep the connection open.
    await body?.cancel();
    return undefined;
  }
  const chunks: Uint8Array[] = [];
  let received = 0;
  for await (const chunk of body ?? []) {
    received += chunk.length;
    // Leaving the loop early cancels the body.
    if (received > expectedSize) return undefined;
    chunks.push(chunk);
  }
  return received === expectedSize ? Buffer.concat(chunks, received) : undefined;
}

/**
 * Fetches exactly `expectedSize` bytes without following redirects. Rejects with
 * the signal's reason when cancelled. Every other failure becomes the same fixed
 * error, because what fetch throws may hold the link.
 */
export async function transferBytes(
  url: URL,
  { expectedSize, timeoutMs, signal }: TransferOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  signal?.throwIfAborted();
  // Not AbortSignal.any, which Node 20.0 to 20.2 do not have.
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener("abort", stop, { once: true });
  let bytes: Buffer | undefined;
  try {
    const response = await fetchImpl(url, {
      // So that content-length describes the bytes that are counted.
      headers: { "accept-encoding": "identity" },
      redirect: "error",
      signal: controller.signal,
    });
    bytes = await readExpectedBody(response, expectedSize);
  } catch {
    // Reported below, without what was thrown.
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
  if (bytes !== undefined) return bytes;
  signal?.throwIfAborted();
  throw audioError("DOWNLOAD_FAILED");
}

/** Without `fetchImpl`, the downloader uses the global fetch. */
export function createDownloader(fetchImpl?: typeof fetch): Downloader {
  return async ({ downloadUrl, sizeBytes }, signal) => {
    if (
      !Number.isInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > MAX_AUDIO_BYTES
    ) {
      throw audioError("DOWNLOAD_FAILED");
    }
    return transferBytes(
      parseDownloadUrl(downloadUrl),
      {
        expectedSize: sizeBytes,
        timeoutMs: DOWNLOAD_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
      },
      fetchImpl,
    );
  };
}

export const downloadWav: Downloader = createDownloader();

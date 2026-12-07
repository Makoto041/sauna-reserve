import { describe, it, expect, vi, afterEach } from "vitest";
import * as crypto from "crypto";
import { LineApiError, pushMessage, verifySignature } from "../src/lib/line.js";

const SECRET = "channel-secret";
const BODY = '{"events":[]}';

function sign(secret: string, body: string): string {
  return crypto.createHmac("sha256", secret).update(body).digest("base64");
}

describe("verifySignature", () => {
  it("accepts a correct signature", () => {
    expect(verifySignature(SECRET, sign(SECRET, BODY), BODY)).toBe(true);
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(verifySignature(SECRET, sign("other", BODY), BODY)).toBe(false);
  });

  it("rejects a signature for different content", () => {
    expect(verifySignature(SECRET, sign(SECRET, '{"events":[1]}'), BODY)).toBe(
      false
    );
  });

  it("fails closed when the channel secret is empty", () => {
    // defineSecret().value() returns "" when the secret failed to load. HMACing
    // with an empty key would let anyone who signs with the same empty key
    // through, so an absent secret must reject rather than verify.
    expect(verifySignature("", sign("", BODY), BODY)).toBe(false);
    expect(verifySignature("", sign(SECRET, BODY), BODY)).toBe(false);
  });

  it("returns false rather than throwing on a short signature", () => {
    // Buffer.compare/timingSafeEqual throws on length mismatch, so this used to
    // surface as an exception rather than a clean 401.
    expect(verifySignature(SECRET, "abc", BODY)).toBe(false);
    expect(verifySignature(SECRET, "", BODY)).toBe(false);
    expect(verifySignature(SECRET, "!!!not base64!!!", BODY)).toBe(false);
  });
});

describe("pushMessage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(response: Response) {
    const fetchMock = vi.fn(async () => response);
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  function sentHeaders(fetchMock: ReturnType<typeof stubFetch>) {
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    return init.headers as Record<string, string>;
  }

  it("sends to the push endpoint without a retry key by default", async () => {
    const fetchMock = stubFetch(new Response("{}", { status: 200 }));
    await pushMessage("token", "U1", "hello");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.line.me/v2/bot/message/push");
    expect(JSON.parse(init.body as string)).toEqual({
      to: "U1",
      messages: [{ type: "text", text: "hello" }],
    });
    expect(sentHeaders(fetchMock)).not.toHaveProperty("X-Line-Retry-Key");
  });

  it("passes the retry key so a repeated push is not delivered twice", async () => {
    const fetchMock = stubFetch(new Response("{}", { status: 200 }));
    await pushMessage("token", "U1", "hello", {
      retryKey: "123e4567-e89b-12d3-a456-426614174000",
    });
    expect(sentHeaders(fetchMock)["X-Line-Retry-Key"]).toBe(
      "123e4567-e89b-12d3-a456-426614174000"
    );
  });

  it("exposes the HTTP status of a rejected push", async () => {
    stubFetch(new Response('{"message":"The retry key is already accepted"}', { status: 409 }));
    const failure = await pushMessage("token", "U1", "hello", {
      retryKey: "123e4567-e89b-12d3-a456-426614174000",
    }).catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(LineApiError);
    expect((failure as LineApiError).status).toBe(409);
    // The message format existing callers log is unchanged.
    expect((failure as LineApiError).message).toMatch(/^LINE push failed: 409 - /);
  });

  it("never puts the access token anywhere but the Authorization header", async () => {
    stubFetch(new Response("bad", { status: 500 }));
    const failure = (await pushMessage("secret-token", "U1", "hello").catch(
      (err: unknown) => err
    )) as Error;
    expect(failure.message).not.toContain("secret-token");
  });
});

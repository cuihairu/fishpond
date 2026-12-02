import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import {
  TakeoverDenied,
  TakeoverGate,
  httpTakeoverVerifier,
  type TakeoverVerifier,
} from "./takeover-gate";

const SECRET_TOKEN = "fp_tk_abc123deadbeefsecret";

/** A grant the verifier accepts, expiring `ttlMs` from now. */
function grantView(ttlMs: number): { grantId: string; expiresAt: number } {
  return { grantId: "g-test", expiresAt: Date.now() + ttlMs };
}

/** Expects `open` to deny with the given reason and hides the token. */
async function expectDenied(
  promise: Promise<unknown>,
  reason: TakeoverDenied["reason"],
): Promise<TakeoverDenied> {
  try {
    await promise;
  } catch (err) {
    const denied = err as TakeoverDenied;
    expect(denied).toBeInstanceOf(TakeoverDenied);
    expect(denied.reason).toBe(reason);
    expect(denied.message).not.toContain(SECRET_TOKEN);
    return denied;
  }
  throw new Error("expected the window to be denied");
}

describe("takeover gate", () => {
  it("opens a window for a verified grant", async () => {
    const gate = new TakeoverGate({ verify: async () => grantView(60_000) });
    const window = await gate.open(SECRET_TOKEN);
    expect(window.grantId).toBe("g-test");
    const left = window.remainingMs();
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(60_000);
    // The deadline is floored at zero once passed.
    expect(window.remainingMs(window.expiresAt + 1)).toBe(0);
  });

  it("honors an operator cap that shortens the window", async () => {
    const gate = new TakeoverGate({ verify: async () => grantView(60_000), maxWindowMs: 1_000 });
    const window = await gate.open(SECRET_TOKEN);
    expect(window.remainingMs()).toBeLessThanOrEqual(1_000);
  });

  it("never extends the server expiry with a larger cap", async () => {
    const grant = grantView(60_000);
    const gate = new TakeoverGate({ verify: async () => grant, maxWindowMs: 3_600_000 });
    const window = await gate.open(SECRET_TOKEN);
    expect(window.expiresAt).toBe(grant.expiresAt);
  });

  it("denies an expired grant locally even when the verifier accepted it", async () => {
    const gate = new TakeoverGate({ verify: async () => grantView(-1) });
    const denied = await expectDenied(gate.open(SECRET_TOKEN), "expired");
    expect(denied.message).toContain("expired");
  });

  it("passes through an active verifier rejection", async () => {
    const gate = new TakeoverGate({
      verify: async () => {
        throw new TakeoverDenied("invalid", "verifier answered status 404");
      },
    });
    const denied = await expectDenied(gate.open(SECRET_TOKEN), "invalid");
    expect(denied.message).toContain("404");
  });

  it("fails closed when the verifier fails unexpectedly", async () => {
    const gate = new TakeoverGate({
      verify: async () => {
        throw new TypeError("verifier bug");
      },
    });
    const denied = await expectDenied(gate.open(SECRET_TOKEN), "unavailable");
    expect(denied.message).toContain("unexpectedly");
  });

  it("never names the presented token in any denial", async () => {
    const denying: TakeoverVerifier = async () => {
      throw new TakeoverDenied("invalid", "rejected");
    };
    const failing: TakeoverVerifier = async () => {
      throw new Error(`exploded around ${SECRET_TOKEN}`);
    };
    // An unexpected verifier error must not leak its own message if it
    // contains the token — the gate wraps it behind a generic denial.
    const wrapped = await expectDenied(new TakeoverGate({ verify: failing }).open(SECRET_TOKEN), "unavailable");
    expect(wrapped.message).not.toContain(SECRET_TOKEN);
    await expectDenied(new TakeoverGate({ verify: denying }).open(SECRET_TOKEN), "invalid");
    const expired = new TakeoverGate({ verify: async () => grantView(-1) });
    await expectDenied(expired.open(SECRET_TOKEN), "expired");
  });
});

describe("http takeover verifier", () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const token = req.headers["x-takeover-token"];
      const respond = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (req.method !== "POST" || req.url !== "/takeover/verify") {
        respond(404, { detail: "not found" });
        return;
      }
      if (token === "fp_tk_good") {
        respond(200, { grant_id: "g-fix", session_id: "s-1", expires_at: Date.now() + 30_000 });
        return;
      }
      if (token === "fp_tk_malformed") {
        respond(200, { detail: "strange body" });
        return;
      }
      respond(404, { detail: "not found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("maps the verify contract to a grant view", async () => {
    const verify = httpTakeoverVerifier(baseUrl);
    const grant = await verify("fp_tk_good");
    expect(grant.grantId).toBe("g-fix");
    expect(grant.expiresAt).toBeGreaterThan(Date.now());
  });

  it("counts an unknown token as an active rejection", async () => {
    const verify = httpTakeoverVerifier(baseUrl);
    try {
      await verify("fp_tk_unknown");
      throw new Error("expected rejection");
    } catch (err) {
      const denied = err as TakeoverDenied;
      expect(denied).toBeInstanceOf(TakeoverDenied);
      expect(denied.reason).toBe("invalid");
      expect(denied.message).toContain("404");
      expect(denied.message).not.toContain("fp_tk_unknown");
    }
  });

  it("counts a malformed success body as an active rejection", async () => {
    const verify = httpTakeoverVerifier(baseUrl);
    try {
      await verify("fp_tk_malformed");
      throw new Error("expected rejection");
    } catch (err) {
      expect((err as TakeoverDenied).reason).toBe("invalid");
    }
  });

  it("counts a dead verifier as unavailable", async () => {
    const verify = httpTakeoverVerifier("http://127.0.0.1:1");
    try {
      await verify("fp_tk_good");
      throw new Error("expected rejection");
    } catch (err) {
      expect((err as TakeoverDenied).reason).toBe("unavailable");
    }
  });
});

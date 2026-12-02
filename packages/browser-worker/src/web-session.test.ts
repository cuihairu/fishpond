import { describe, expect, it } from "vitest";
import {
  AuthorizedWebSession,
  BrowserWorker,
  MockPageProvider,
  RemotePageProvider,
  ResourceQueue,
  TakeoverDenied,
  TakeoverGate,
  WebSessionRejected,
  browserAvailable,
  textMatches,
  visible,
  type TakeoverVerifier,
  type WebSessionState,
} from "./index";

// Browser-backed tests run where a chromium binary is installed and
// skip where it is not — the same skip pattern the rest of this
// package uses (CI installs no browsers).
const suite = (await browserAvailable()) ? describe : describe.skip;

const LOGIN_PAGE = [
  "<html><head><title>authorized console</title></head><body>",
  '<span data-testid="login-marker">welcome back</span>',
  '<input data-testid="reply">',
  '<button data-testid="send" onclick="document.querySelector(\'[data-testid=sent]\').textContent = \'sent: \' + document.querySelector(\'[data-testid=reply]\').value">send</button>',
  '<span data-testid="sent"></span>',
  "</body></html>",
].join("");

const PROVIDER = MockPageProvider.withFixtures([["login", LOGIN_PAGE]]);

function makeWorker(): BrowserWorker {
  return new BrowserWorker({
    workerId: "wkr-f033",
    provider: PROVIDER,
    queue: new ResourceQueue({ maxConcurrent: 1 }),
  });
}

const EMPTY_STATE: WebSessionState = { cookies: [], origins: [] };
const LOGIN_PROBE = {
  target: "login",
  condition: visible('[data-testid="login-marker"]'),
};

/** An inline verifier over a fixed token table (contract covered in takeover-gate tests). */
const verifier: TakeoverVerifier = async (token) => {
  if (token === "fp_tk_good") {
    return { grantId: "g-comp", expiresAt: Date.now() + 60_000 };
  }
  throw new TakeoverDenied("invalid", "verifier answered status 404");
};

suite("authorized web sessions and page regression (F033)", () => {
  it("authorizes a session whose probe holds and runs gated operations on it", async () => {
    const worker = makeWorker();
    try {
      const browser = await worker.sharedBrowser();
      const session = await AuthorizedWebSession.open(browser, PROVIDER, EMPTY_STATE, LOGIN_PROBE);
      try {
        expect(session.probe.ok).toBe(true);
        expect(session.target).toBe("login");
        const outcome = await session.run({
          name: "reply",
          pre: [visible('[data-testid="send"]')],
          post: [textMatches('[data-testid="sent"]', /sent: kui/)],
          run: async (page) => {
            await page.fill('[data-testid="reply"]', "kui");
            await page.click('[data-testid="send"]');
            return page.textContent('[data-testid="sent"]');
          },
        });
        expect(outcome.ok).toBe(true);
        expect(outcome.value).toBe("sent: kui");
      } finally {
        await session.close();
      }
    } finally {
      await worker.stop();
    }
  });

  it("rejects a session whose probe fails, closes the context and hides the credential", async () => {
    const worker = makeWorker();
    try {
      const browser = await worker.sharedBrowser();
      const secretState: WebSessionState = {
        cookies: [],
        origins: [
          {
            origin: "https://fixture.invalid",
            localStorage: [{ name: "session", value: "supersecretcookievalue" }],
          },
        ],
      };
      try {
        await AuthorizedWebSession.open(browser, PROVIDER, secretState, {
          target: "login",
          condition: visible('[data-testid="missing"]'),
        });
        throw new Error("expected the session to be rejected");
      } catch (err) {
        const rejected = err as WebSessionRejected;
        expect(rejected).toBeInstanceOf(WebSessionRejected);
        // The failure names the probe and the target — never the
        // credential document that was installed into the context.
        expect(rejected.message).toContain("session probe failed");
        expect(rejected.message).toContain("login");
        expect(rejected.message).toContain("missing");
        expect(rejected.message).not.toContain("supersecretcookievalue");
      }
      // Fail-closed: no half-open contexts survive a rejection.
      expect(browser.contexts()).toHaveLength(0);
    } finally {
      await worker.stop();
    }
  });

  it("closes the context when serving the probe target fails", async () => {
    const worker = makeWorker();
    try {
      const browser = await worker.sharedBrowser();
      const deadProvider = new RemotePageProvider({ baseUrl: "http://127.0.0.1:1" });
      try {
        await AuthorizedWebSession.open(browser, deadProvider, EMPTY_STATE, {
          target: "login",
          condition: visible('[data-testid="login-marker"]'),
        });
        throw new Error("expected open to fail");
      } catch (err) {
        expect(err).not.toBeInstanceOf(WebSessionRejected);
      }
      expect(browser.contexts()).toHaveLength(0);
    } finally {
      await worker.stop();
    }
  });

  it("runs operations inside a verified takeover window and denies without one", async () => {
    const worker = makeWorker();
    const gate = new TakeoverGate({ verify: verifier });
    try {
      const browser = await worker.sharedBrowser();
      const session = await AuthorizedWebSession.open(browser, PROVIDER, EMPTY_STATE, LOGIN_PROBE);
      try {
        const window = await gate.open("fp_tk_good");
        expect(window.grantId).toBe("g-comp");
        expect(window.remainingMs()).toBeGreaterThan(0);
        const outcome = await session.run({
          name: "gated-reply",
          post: [textMatches('[data-testid="sent"]', /sent: gated/)],
          run: async (page) => {
            await page.fill('[data-testid="reply"]', "gated");
            await page.click('[data-testid="send"]');
            return page.textContent('[data-testid="sent"]');
          },
        });
        expect(outcome.ok).toBe(true);

        // Without a verified grant there is no window — the gate
        // denies before any operation could run.
        const denied = await gate.open("fp_tk_revoked").then(
          () => null,
          (err) => err as TakeoverDenied,
        );
        expect(denied).toBeInstanceOf(TakeoverDenied);
        expect(denied?.reason).toBe("invalid");
        expect(denied?.message).not.toContain("fp_tk_revoked");
      } finally {
        await session.close();
      }
    } finally {
      await worker.stop();
    }
  });
});

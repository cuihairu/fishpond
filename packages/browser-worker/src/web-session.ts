/**
 * Authorized web sessions (F033): the browser-form operation face for
 * an operator-authorized session.
 *
 * Authorization flow: the operator supplies the session state
 * (Playwright storageState — cookies + origin storage; a credential
 * document that is never logged and never kept on the session), the
 * session installs it into a fresh context, serves the probe target
 * through the configured provider, and requires a named validity
 * probe (an F023 condition) to hold — anything else rejects the
 * session and closes the context (fail-closed).
 *
 * Real mode composes with RemotePageProvider (F044): the probe target
 * lives on an operator-configured origin, and no platform URL, cookie
 * or selector ships in this package — CI runs against mock fixtures
 * only (the red line: Mock is the only CI target).
 *
 * Takeover-bounded execution composes with TakeoverGate: open a
 * window with a verified grant, then run operations inside it.
 */
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import type { Condition, ConditionOutcome } from "./conditions";
import type { PageProvider } from "./page-provider";
import type { OperationOptions, OperationOutcome } from "./page-object";
import { runOperation } from "./page-object";

/**
 * Operator-supplied authorized session state (cookies + origin
 * storage). Treated as a credential: it must never reach logs, error
 * messages or evidence. The string form is a Playwright storage-state
 * file path; the object form is preferred (no filesystem coupling).
 */
export type WebSessionState = NonNullable<BrowserContextOptions["storageState"]>;

/** Names the session-validity probe: what to serve and what must hold. */
export interface SessionProbe {
  /** Provider target served before the probe runs. */
  readonly target: string;
  /** The condition that must hold for the session to count authorized. */
  readonly condition: Condition;
}

/** The session's validity probe did not hold; the context was closed. */
export class WebSessionRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebSessionRejected";
  }
}

/** One authorized web session: a storage-state-bound context + page. */
export class AuthorizedWebSession {
  private constructor(
    private readonly context: BrowserContext,
    /** The authorized page (probe already held on it). */
    readonly page: Page,
    /** The probe outcome that authorized the session (named). */
    readonly probe: ConditionOutcome,
    /** The target the session was probed on. */
    readonly target: string,
  ) {}

  /**
   * Opens an authorized session: install `state`, serve `probe.target`
   * through `provider`, require `probe.condition`. Rejection closes
   * the context before propagating — no half-open sessions.
   */
  static async open(
    browser: Browser,
    provider: PageProvider,
    state: WebSessionState,
    probe: SessionProbe,
  ): Promise<AuthorizedWebSession> {
    const context = await browser.newContext({ storageState: state });
    try {
      const page = await context.newPage();
      await provider.serve(page, probe.target);
      const held = await probe.condition.check(page);
      if (!held) {
        throw new WebSessionRejected(
          `session probe failed: ${probe.condition.name} on ${probe.target}`,
        );
      }
      const outcome: ConditionOutcome = { name: probe.condition.name, ok: true };
      return new AuthorizedWebSession(context, page, outcome, probe.target);
    } catch (err) {
      await context.close().catch(() => undefined);
      throw err;
    }
  }

  /** Runs a gated, evidence-collecting operation over the page. */
  run<R>(options: OperationOptions<R>): Promise<OperationOutcome<R>> {
    return runOperation(this.page, options);
  }

  /** Closes the authorized context (idempotent). */
  async close(): Promise<void> {
    await this.context.close().catch(() => undefined);
  }
}

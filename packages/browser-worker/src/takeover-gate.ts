/**
 * Takeover gate (F033): the fail-closed authorization window that
 * brackets any operation on a live session behind a takeover grant.
 *
 * The control plane (F034) issues short-lived `fp_tk_` grants — at
 * most one live grant per session, server TTL capped at 900s, verify
 * is a holder-only path (X-Takeover-Token header, no bearer). The
 * gate turns a verified grant into a bounded window. Denial is
 * fail-closed: an actively rejected token, an expired grant (checked
 * locally even when the verifier accepted), or a verifier that cannot
 * answer all deny the window. Errors may name grant ids, statuses and
 * deadlines — the presented token never appears in any message.
 */
export type TakeoverDeniedReason = "invalid" | "expired" | "unavailable";

/** Denial of a takeover window; the presented token is never included. */
export class TakeoverDenied extends Error {
  /** Why the window was denied (diagnostics switch, not a secret). */
  readonly reason: TakeoverDeniedReason;

  constructor(reason: TakeoverDeniedReason, message: string, options?: { cause?: unknown }) {
    super(`takeover denied (${reason}): ${message}`, options);
    this.name = "TakeoverDenied";
    this.reason = reason;
  }
}

/** What a successful verification yields — server-controlled facts. */
export interface TakeoverGrantView {
  /** The grant's server id (safe to log; not a credential). */
  readonly grantId: string;
  /** Epoch ms. The server's expiry, honored verbatim — never extended. */
  readonly expiresAt: number;
}

/**
 * Verifies a presented token. Rejection of any kind denies the
 * window: throw `TakeoverDenied` for an active rejection
 * (`invalid`) or a verifier that cannot answer (`unavailable`);
 * any other error is treated as `unavailable` by the gate.
 */
export type TakeoverVerifier = (token: string) => Promise<TakeoverGrantView>;

/**
 * Adapter over the control plane's verify contract (F034): POST
 * /takeover/verify with the X-Takeover-Token header, no bearer.
 * Non-2xx or a body without a numeric `expires_at` counts as an
 * active rejection; a transport failure counts as unavailable.
 */
export function httpTakeoverVerifier(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): TakeoverVerifier {
  return async (token: string): Promise<TakeoverGrantView> => {
    let response: Response;
    try {
      response = await fetchImpl(new URL("/takeover/verify", baseUrl).toString(), {
        method: "POST",
        headers: { "x-takeover-token": token },
      });
    } catch (err) {
      throw new TakeoverDenied("unavailable", "verifier request failed", { cause: err });
    }
    if (!response.ok) {
      throw new TakeoverDenied("invalid", `verifier answered status ${response.status}`);
    }
    const body = (await response.json().catch(() => undefined)) as
      | { grant_id?: unknown; expires_at?: unknown }
      | undefined;
    if (typeof body?.expires_at !== "number") {
      throw new TakeoverDenied("invalid", "verifier response is not a grant");
    }
    return {
      grantId: typeof body.grant_id === "string" ? body.grant_id : "unknown",
      expiresAt: body.expires_at,
    };
  };
}

/** One verified, time-bounded execution window. */
export interface TakeoverWindow {
  /** The grant's server id (diagnostics only). */
  readonly grantId: string;
  /** Epoch ms the window closes at (server expiry, possibly capped). */
  readonly expiresAt: number;
  /** Milliseconds left before the deadline, floored at zero. */
  remainingMs(now?: number): number;
}

export interface TakeoverGateOptions {
  /** The verifier every window must pass through. */
  readonly verify: TakeoverVerifier;
  /** Optional operator cap; may shorten a window, never extend it. */
  readonly maxWindowMs?: number;
}

/**
 * Verify-before-use gate over takeover grants. Opening is the only
 * entry: there is no way to reach a window without a grant the
 * verifier accepted and that has not expired.
 */
export class TakeoverGate {
  private readonly options: TakeoverGateOptions;

  constructor(options: TakeoverGateOptions) {
    this.options = options;
  }

  /** Verifies `token` and opens the bounded window, or denies. */
  async open(token: string): Promise<TakeoverWindow> {
    let grant: TakeoverGrantView;
    try {
      grant = await this.options.verify(token);
    } catch (err) {
      if (err instanceof TakeoverDenied) {
        throw err;
      }
      throw new TakeoverDenied("unavailable", "verifier failed unexpectedly", { cause: err });
    }
    const now = Date.now();
    if (grant.expiresAt <= now) {
      throw new TakeoverDenied(
        "expired",
        `grant expired at ${new Date(grant.expiresAt).toISOString()}`,
      );
    }
    const expiresAt =
      this.options.maxWindowMs !== undefined
        ? Math.min(grant.expiresAt, now + this.options.maxWindowMs)
        : grant.expiresAt;
    return {
      grantId: grant.grantId,
      expiresAt,
      remainingMs: (at: number = Date.now()) => Math.max(0, expiresAt - at),
    };
  }
}

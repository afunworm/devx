// SSO via the OIDC device authorization grant (RFC 8628), brokered by the server:
//   client → POST /api/sso/start → server asks the IdP for a device code → client shows URL + code
//   client → POST /api/sso/poll (repeat) → server polls the IdP token endpoint → verifies the id_token → device token
// The client never talks to the IdP; the client id (and optional secret) stay on the server.
import { constants, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey, type KeyObject } from "node:crypto";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string | null;
}

interface Discovery {
  issuer: string;
  device_authorization_endpoint?: string;
  token_endpoint: string;
  jwks_uri: string;
}

export interface IdClaims {
  iss: string;
  sub: string;
  [claim: string]: unknown;
}

export class SsoError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface Pending {
  deviceCode: string;
  deviceName: string;
  expires: number;
  interval: number;
  /** In performance.now(), which a corrected clock doesn't move. */
  nextPoll: number;
}

const b64url = (s: string) => Buffer.from(s, "base64url");

export class SsoBroker {
  private discovery: Discovery | null = null;
  private jwks = new Map<string, KeyObject>();
  private jwksFetched = 0;
  private pending = new Map<string, Pending>();

  constructor(
    readonly settings: OidcSettings,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async request(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (err) {
      const why = (err as { cause?: { code?: string } }).cause?.code ?? (err as Error).message;
      throw new SsoError(`The server can't reach the SSO provider (${why}). Try again, or use a password: press Enter while it waits for SSO`, 502);
    }
  }

  private async discover(): Promise<Discovery> {
    if (this.discovery) return this.discovery;
    const res = await this.request(`${this.settings.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new SsoError(`SSO provider discovery failed (HTTP ${res.status})`, 502);
    const d = (await res.json()) as Discovery;
    if (!d.device_authorization_endpoint) throw new SsoError("The SSO provider doesn't support the device code flow (no device_authorization_endpoint)", 501);
    this.discovery = d;
    return d;
  }

  /** What's wrong with the provider's address, if anything. */
  async check(): Promise<string | null> {
    try {
      await this.discover();
      return null;
    } catch (err) {
      return err instanceof SsoError ? err.message.replace(/ Try again, or use a password:.*/, "") : "its answer isn't what an SSO provider sends";
    }
  }

  private form(extra: Record<string, string>): URLSearchParams {
    const p = new URLSearchParams({ client_id: this.settings.clientId, ...extra });
    if (this.settings.clientSecret) p.set("client_secret", this.settings.clientSecret);
    return p;
  }

  private sweep() {
    const now = Date.now();
    for (const [h, p] of this.pending) if (p.expires < now) this.pending.delete(h);
  }

  async start(deviceName: string) {
    this.sweep();
    if (this.pending.size > 100) throw new SsoError("Too many SSO logins in progress", 429);
    const d = await this.discover();
    const res = await this.request(d.device_authorization_endpoint!, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: this.form({ scope: "openid profile email" }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await res.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_url?: string;
      verification_uri_complete?: string;
      expires_in?: number;
      interval?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !j.device_code || !j.user_code) throw new SsoError(`SSO provider refused: ${j.error_description ?? j.error ?? res.status}`, 502);
    const handle = randomBytes(24).toString("base64url");
    const interval = Math.max(1, j.interval ?? 5);
    const expiresIn = j.expires_in ?? 600;
    this.pending.set(handle, { deviceCode: j.device_code, deviceName, expires: Date.now() + expiresIn * 1000, interval, nextPoll: 0 });
    return {
      handle,
      userCode: j.user_code,
      verificationUri: j.verification_uri ?? j.verification_url ?? "",
      verificationUriComplete: j.verification_uri_complete ?? null,
      interval,
      expiresIn,
    };
  }

  /** null = still waiting; claims = approved; throws when denied or expired. */
  async poll(handle: string): Promise<{ status: "pending"; interval: number } | { status: "ok"; claims: IdClaims; deviceName: string }> {
    const p = this.pending.get(handle);
    if (!p || p.expires < Date.now()) {
      this.pending.delete(handle);
      throw new SsoError("This SSO login expired. Start again.", 410);
    }
    if (performance.now() < p.nextPoll) return { status: "pending", interval: p.interval };
    p.nextPoll = performance.now() + p.interval * 1000;
    const d = await this.discover();
    const res = await this.request(d.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: this.form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: p.deviceCode }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string; error_description?: string };
    if (j.error === "authorization_pending") return { status: "pending", interval: p.interval };
    if (j.error === "slow_down") {
      p.interval += 5;
      return { status: "pending", interval: p.interval };
    }
    this.pending.delete(handle);
    if (j.error === "access_denied") throw new SsoError("SSO login was denied", 403);
    if (j.error === "expired_token") throw new SsoError("This SSO login expired. Start again.", 410);
    if (!res.ok || !j.id_token) throw new SsoError(`SSO provider error: ${j.error_description ?? j.error ?? res.status}`, 502);
    return { status: "ok", claims: await this.verifyIdToken(j.id_token), deviceName: p.deviceName };
  }

  private async key(kid: string | undefined): Promise<KeyObject | undefined> {
    const pick = () => (kid ? this.jwks.get(kid) : this.jwks.size === 1 ? [...this.jwks.values()][0] : undefined);
    let k = pick();
    // Unknown kid: the IdP may have rotated keys. Refetch, at most once a minute.
    if (!k && Date.now() - this.jwksFetched > 60_000) {
      const d = await this.discover();
      const res = await this.request(d.jwks_uri, { signal: AbortSignal.timeout(10_000) });
      const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid?: string; use?: string })[] };
      this.jwks.clear();
      keys
        .filter((x) => !x.use || x.use === "sig")
        .forEach((x, i) => this.jwks.set(x.kid ?? `#${i}`, createPublicKey({ key: x, format: "jwk" })));
      this.jwksFetched = Date.now();
      k = pick();
    }
    return k;
  }

  /** Checks signature, issuer, audience and expiry. */
  async verifyIdToken(token: string): Promise<IdClaims> {
    const parts = token.split(".");
    if (parts.length !== 3) throw new SsoError("Malformed id_token", 502);
    const [h, p, s] = parts as [string, string, string];
    const header = JSON.parse(b64url(h).toString("utf8")) as { alg: string; kid?: string };
    const key = await this.key(header.kid);
    if (!key) throw new SsoError("id_token signed with an unknown key", 502);
    const data = Buffer.from(`${h}.${p}`);
    const sig = b64url(s);
    const hash = `sha${header.alg.slice(2) || "256"}`;
    let ok: boolean;
    switch (header.alg) {
      case "RS256":
      case "RS384":
      case "RS512":
        ok = cryptoVerify(hash, data, key, sig);
        break;
      case "PS256":
      case "PS384":
      case "PS512":
        ok = cryptoVerify(hash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig);
        break;
      case "ES256":
      case "ES384":
      case "ES512":
        ok = cryptoVerify(hash, data, { key, dsaEncoding: "ieee-p1363" }, sig);
        break;
      case "EdDSA":
        ok = cryptoVerify(null, data, key, sig);
        break;
      default:
        throw new SsoError(`Unsupported id_token algorithm ${header.alg}`, 502);
    }
    if (!ok) throw new SsoError("id_token signature is invalid", 502);
    const claims = JSON.parse(b64url(p).toString("utf8")) as IdClaims & { aud?: string | string[]; exp?: number };
    const d = await this.discover();
    if (claims.iss !== d.issuer) throw new SsoError("id_token issuer mismatch", 502);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.settings.clientId)) throw new SsoError("id_token audience mismatch", 502);
    if (!claims.exp || claims.exp * 1000 < Date.now() - 60_000) throw new SsoError("id_token expired", 502);
    if (!claims.sub) throw new SsoError("id_token has no subject", 502);
    return claims;
  }
}

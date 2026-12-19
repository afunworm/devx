// A fake OIDC provider for the tests (no network).
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";

export const ISSUER = "https://id.example.test";
export const CLIENT = "devx";

export function fakeIdp() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
  const state = { approved: false, polls: 0, claims: { sub: "sub-mary", preferred_username: "Mary", email: "mary@example.test" } as Record<string, unknown> };
  const jwt = (claims: Record<string, unknown>) => {
    const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "JWT" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({ iss: ISSUER, aud: CLIENT, exp: Math.floor(Date.now() / 1000) + 300, iat: Math.floor(Date.now() / 1000), ...claims })).toString("base64url");
    return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`)
      return json({ issuer: ISSUER, device_authorization_endpoint: `${ISSUER}/device`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` });
    if (url === `${ISSUER}/jwks`) return json({ keys: [jwk] });
    if (url === `${ISSUER}/device`) {
      assert.equal(new URLSearchParams(String(init?.body)).get("client_id"), CLIENT);
      return json({ device_code: "dc-1", user_code: "WXYZ-1234", verification_uri: `${ISSUER}/device`, verification_uri_complete: `${ISSUER}/device?code=WXYZ-1234`, expires_in: 600, interval: 1 });
    }
    if (url === `${ISSUER}/token`) {
      state.polls++;
      const body = new URLSearchParams(String(init?.body));
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
      if (!state.approved) return json({ error: "authorization_pending" }, 400);
      return json({ access_token: "x", id_token: jwt(state.claims), token_type: "Bearer" });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, state, jwt };
}

export const oidc = { issuer: ISSUER, clientId: CLIENT, clientSecret: null, usernameClaim: "preferred_username", autoCreate: false };

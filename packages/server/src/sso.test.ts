// SSO device-code flow against a fake OIDC provider (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CLIENT, fakeIdp, ISSUER, oidc } from "./fakeidp.js";
import { call, start } from "./testkit.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("sso: pending → approved → linked to the existing user → token works", async () => {
  const idp = fakeIdp();
  const s = await start({ oidc }, idp.fetchImpl);
  try {
    s.store.createUser("mary");
    const info = await call(s.base, "GET", "/api/info");
    assert.equal(info.body.sso, true);
    const st = await call(s.base, "POST", "/api/sso/start", { deviceName: "laptop" });
    assert.equal(st.status, 200);
    assert.equal(st.body.userCode, "WXYZ-1234");
    assert.equal((await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle })).body.status, "pending");
    idp.state.approved = true;
    // Polling faster than the interval doesn't hit the IdP
    const pollsBefore = idp.state.polls;
    assert.equal((await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle })).body.status, "pending");
    assert.equal(idp.state.polls, pollsBefore);
    await wait(1100);
    const ok = await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle });
    assert.equal(ok.body.status, "ok", JSON.stringify(ok.body));
    assert.equal(ok.body.user.username, "mary");
    assert.equal(s.store.getUserByName("mary")!.ssoSubject, "sub-mary");
    assert.equal((await call(s.base, "GET", "/api/me", undefined, ok.body.token)).body.user.username, "mary");
    // Handle is used up
    assert.equal((await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle })).status, 410);
  } finally {
    await s.stop();
  }
});

test("sso: unknown user is refused unless auto-create is on; bad signatures fail", async () => {
  const idp = fakeIdp();
  idp.state.approved = true;
  idp.state.claims = { sub: "sub-new", preferred_username: "newbie" };
  const s = await start({ oidc }, idp.fetchImpl);
  s.store.createUser("boss"); // without anyone, it would be a new server
  try {
    const st = await call(s.base, "POST", "/api/sso/start", { deviceName: "x" });
    const r = await call(s.base, "POST", "/api/sso/poll", { handle: st.body.handle });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /No \/dev\/x account for newbie/);
  } finally {
    await s.stop();
  }

  const s2 = await start({ oidc: { ...oidc, autoCreate: true } }, idp.fetchImpl);
  s2.store.createUser("boss");
  try {
    const st = await call(s2.base, "POST", "/api/sso/start", { deviceName: "x" });
    const r = await call(s2.base, "POST", "/api/sso/poll", { handle: st.body.handle });
    assert.equal(r.body.status, "ok");
    assert.equal(r.body.user.username, "newbie");

    // A token signed by someone else
    const { SsoBroker } = await import("./sso.js");
    const broker = new SsoBroker(oidc, idp.fetchImpl);
    const good = idp.jwt({ sub: "x" });
    const [h, p] = good.split(".");
    const forged = `${h}.${Buffer.from(JSON.stringify({ iss: ISSUER, aud: CLIENT, sub: "admin", exp: 9999999999 })).toString("base64url")}.${good.split(".")[2]}`;
    await assert.rejects(broker.verifyIdToken(forged), /signature/);
    void p;
    await assert.rejects(broker.verifyIdToken(idp.jwt({ sub: "x", aud: "someone-else" })), /audience/);
    await assert.rejects(broker.verifyIdToken(idp.jwt({ sub: "x", exp: 1000 })), /expired/);
  } finally {
    await s2.stop();
  }
});

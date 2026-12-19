import { test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, RateLimiter, verifyPassword } from "./auth.js";

test("password hash round-trip", async () => {
  const h = await hashPassword("correct horse");
  assert.match(h, /^scrypt\$/);
  assert.ok(await verifyPassword("correct horse", h));
  assert.ok(!(await verifyPassword("wrong horse", h)));
  assert.ok(!(await verifyPassword("x", "garbage")));
});

test("rate limiter blocks after max failures within the window", () => {
  const r = new RateLimiter(3, 1000);
  for (let i = 0; i < 3; i++) r.fail("k", 0);
  assert.ok(r.blocked("k", 10));
  assert.ok(!r.blocked("k", 1001));
  r.fail("k", 2000);
  r.reset("k");
  assert.ok(!r.blocked("k", 2000));
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

async function helpers() {
  const source = await readFile(new URL("./accountSettings.ts", import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext } }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(output).toString("base64")}`);
}

const profile = (overrides = {}) => ({
  account: { email: "bound@example.com" }, emailVerified: true, hasPassword: true, reauthenticationRequired: false, ...overrides,
});
const scope = { apiEnv: "production", accountId: "account-a" };

test("nickname validation counts Unicode characters and rejects blank or overlong names", async () => {
  const { validateDisplayName } = await helpers();
  assert.equal(validateDisplayName("  Nickname  "), null);
  assert.equal(validateDisplayName("😀".repeat(50)), null);
  assert.match(validateDisplayName("😀".repeat(51)), /50/);
  assert.match(validateDisplayName("   "), /昵称/);
});

test("password confirmation is local and the current password path sends only that proof", async () => {
  const { preparePasswordChange } = await helpers();
  assert.throws(() => preparePasswordChange(profile(), {
    password: "synthetic-new", confirmation: "different", verification: "current_password", currentPassword: "synthetic-current", code: "123456",
  }), /不一致/);
  assert.deepEqual(preparePasswordChange(profile(), {
    password: "synthetic-new", confirmation: "synthetic-new", verification: "current_password", currentPassword: "synthetic-current", code: "123456",
  }), { password: "synthetic-new", currentPassword: "synthetic-current" });
});

test("password maximum length follows UTF-8 bytes and tells users to shorten it", async () => {
  const { preparePasswordChange } = await helpers();
  const change = (password) => preparePasswordChange(profile(), {
    password, confirmation: password, verification: "current_password", currentPassword: "synthetic-current",
  });
  assert.deepEqual(change("密".repeat(24)), { password: "密".repeat(24), currentPassword: "synthetic-current" });
  assert.throws(() => change("密".repeat(25)), /过长.*缩短/);
  assert.throws(() => change("short"), /8/);
});

test("multibyte passwords shorter than eight Unicode characters are rejected even above eight bytes", async () => {
  const { preparePasswordChange } = await helpers();
  const change = (password) => preparePasswordChange(profile(), {
    password, confirmation: password, verification: "current_password", currentPassword: "synthetic-current",
  });
  for (const password of ["密".repeat(3), "😀".repeat(7)]) {
    assert.throws(() => change(password), /至少.*8.*字符/);
  }
  for (const password of ["密".repeat(8), "😀".repeat(8), "12345678"]) {
    assert.deepEqual(change(password), { password, currentPassword: "synthetic-current" });
  }
});

test("first password setup requires a verified bound email and its six-digit code", async () => {
  const { preparePasswordChange } = await helpers();
  const input = { password: "synthetic-new", confirmation: "synthetic-new", verification: "current_password", currentPassword: "ignored", code: "123456" };
  assert.throws(() => preparePasswordChange(profile({ hasPassword: false, emailVerified: false }), input), /绑定|验证/);
  assert.throws(() => preparePasswordChange(profile({ hasPassword: false, account: { email: "" } }), input), /绑定|验证/);
  assert.throws(() => preparePasswordChange(profile({ hasPassword: false }), { ...input, code: "12345" }), /6/);
  assert.deepEqual(preparePasswordChange(profile({ hasPassword: false }), input), { password: "synthetic-new", code: "123456" });
});

test("email-code password changes require a verified address and do not send a current password", async () => {
  const { preparePasswordChange } = await helpers();
  const input = { password: "synthetic-new", confirmation: "synthetic-new", verification: "email_code", currentPassword: "ignored", code: "123456" };
  assert.deepEqual(preparePasswordChange(profile(), input), { password: "synthetic-new", code: "123456" });
  assert.throws(() => preparePasswordChange(profile({ emailVerified: false }), input), /验证/);
});

test("email binding validates the recipient, code and current password without silently merging accounts", async () => {
  const { prepareEmailBinding } = await helpers();
  const input = { email: " New@Example.com ", code: "123456", currentPassword: "synthetic-current" };
  assert.deepEqual(prepareEmailBinding(profile(), input), { email: "new@example.com", code: "123456", currentPassword: "synthetic-current" });
  assert.throws(() => prepareEmailBinding(profile(), { ...input, email: "not-an-address" }), /邮箱/);
  assert.throws(() => prepareEmailBinding(profile(), { ...input, code: "12345" }), /6/);
  assert.throws(() => prepareEmailBinding(profile(), { ...input, currentPassword: "" }), /当前密码/);
  assert.throws(() => prepareEmailBinding(profile({ hasPassword: false, reauthenticationRequired: true }), input), /reauthentication_required/);
});

test("account form guards cancel on close, reopen, account, environment and form-intent changes", async () => {
  const { createAccountFormGuard } = await helpers();
  for (const nextScope of [null, scope, { ...scope, accountId: "account-b" }, { ...scope, apiEnv: "staging" }]) {
    const guard = createAccountFormGuard();
    guard.reset(scope);
    const read = guard.snapshot();
    const pending = guard.begin("old-operation");
    assert.equal(guard.isCurrent(read), false);
    assert.equal(guard.begin("double-click"), null);
    assert.equal(guard.reset(nextScope), "old-operation");
    assert.equal(guard.isCurrent(pending), false);
    assert.equal(guard.finish(pending), false);
    if (nextScope) {
      const newer = guard.begin("new-operation");
      assert.equal(guard.isCurrent(newer), true);
      assert.equal(guard.finish(newer), true);
    }
  }
});

test("binding an email leaves password and registration codes cooling down for the same recipient", async () => {
  const { createAccountCodeCooldown } = await helpers();
  let now = 1000;
  const cooldown = createAccountCodeCooldown(() => now);
  cooldown.start(scope.apiEnv, "New@Example.com");
  assert.equal(cooldown.remaining(scope.apiEnv, "new@example.com"), 60);
  now += 5000;
  const passwordRequest = { ...scope, purpose: "password_set", email: "new@example.com" };
  const registrationRequest = { apiEnv: scope.apiEnv, email: " NEW@Example.com " };
  assert.equal(cooldown.remaining(passwordRequest.apiEnv, passwordRequest.email), 55);
  assert.equal(cooldown.remaining(registrationRequest.apiEnv, registrationRequest.email), 55);
});

test("same-environment accounts share recipient cooldown after switching accounts or reopening a form", async () => {
  const { createAccountCodeCooldown } = await helpers();
  const cooldown = createAccountCodeCooldown(() => 1000);
  cooldown.start(scope.apiEnv, " New@Example.com ");
  const otherAccount = { ...scope, accountId: "account-b" };
  const reopenedForm = { ...scope };
  assert.equal(cooldown.remaining(otherAccount.apiEnv, "new@example.com"), 60);
  assert.equal(cooldown.remaining(reopenedForm.apiEnv, "NEW@example.com"), 60);
});

test("different recipients and environments retain independent deadlines until expiry", async () => {
  const { createAccountCodeCooldown } = await helpers();
  let now = 1000;
  const cooldown = createAccountCodeCooldown(() => now);
  cooldown.start(scope.apiEnv, "new@example.com");
  assert.equal(cooldown.remaining(scope.apiEnv, "another@example.com"), 0);
  assert.equal(cooldown.remaining("staging", "new@example.com"), 0);
  now += 20_000;
  cooldown.start(scope.apiEnv, "another@example.com");
  cooldown.start("staging", "new@example.com");
  assert.equal(cooldown.remaining(scope.apiEnv, "new@example.com"), 40);
  assert.equal(cooldown.remaining(scope.apiEnv, "another@example.com"), 60);
  assert.equal(cooldown.remaining("staging", "new@example.com"), 60);
  now += 39_001;
  assert.equal(cooldown.remaining(scope.apiEnv, "new@example.com"), 1);
  now += 1000;
  assert.equal(cooldown.remaining(scope.apiEnv, "new@example.com"), 0);
  assert.equal(cooldown.remaining(scope.apiEnv, "another@example.com"), 20);
  assert.equal(cooldown.remaining("staging", "new@example.com"), 20);
});

test("shared deadline updates notify registration and security windows and stop after unsubscribe", async () => {
  const { createAccountCodeCooldown } = await helpers();
  let now = 1000;
  const cooldown = createAccountCodeCooldown(() => now);
  const registrationCountdown = [], securityCountdown = [];
  const unsubscribeRegistration = cooldown.subscribe(() => registrationCountdown.push(cooldown.remaining(scope.apiEnv, "new@example.com")));
  const unsubscribeSecurity = cooldown.subscribe(() => securityCountdown.push(cooldown.remaining(scope.apiEnv, "new@example.com")));
  cooldown.start(scope.apiEnv, "new@example.com");
  assert.deepEqual(registrationCountdown, [60]);
  assert.deepEqual(securityCountdown, [60]);
  unsubscribeRegistration();
  now += 10_000;
  cooldown.start(scope.apiEnv, "different@example.com");
  assert.deepEqual(registrationCountdown, [60]);
  assert.deepEqual(securityCountdown, [60, 50]);
  unsubscribeSecurity();
  cooldown.start(scope.apiEnv, "new@example.com");
  assert.deepEqual(securityCountdown, [60, 50]);
});

test("reauthentication returns to the actual newly logged-in account and cancels across environments", async () => {
  const { createAccountReauthenticationGuard } = await helpers();
  const guard = createAccountReauthenticationGuard();
  guard.begin("production");
  assert.deepEqual(guard.complete({ apiEnv: "production", account: { id: "different-real-account" } }), { apiEnv: "production", accountId: "different-real-account" });
  assert.equal(guard.complete({ apiEnv: "production", account: { id: "old-account" } }), null);
  guard.begin("production");
  guard.cancel();
  assert.equal(guard.complete({ apiEnv: "production", account: { id: "old-account" } }), null);
  guard.begin("production");
  assert.equal(guard.complete({ apiEnv: "staging", account: { id: "foreign-account" } }), null);
});

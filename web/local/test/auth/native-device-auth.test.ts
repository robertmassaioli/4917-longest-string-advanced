import assert from "node:assert/strict";
import test from "node:test";
import { SqliteNativeDeviceAuth } from "../../src/auth/native-device-auth.ts";

test("native device authorization issues scoped credentials, rotates refresh tokens, and supports revocation", () => {
  const auth = new SqliteNativeDeviceAuth(":memory:");
  try {
    const request = auth.createAuthorization("Test laptop", 1_000);
    assert.equal(request.expiresIn, 900);
    assert.equal(request.interval, 5);
    assert.match(request.userCode, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(auth.poll(request.deviceCode, 1_000).status, "authorization_pending");
    assert.equal(auth.poll(request.deviceCode, 2_000).status, "slow_down");
    assert.equal(auth.approveUserCode("account-a", ` ${request.userCode.slice(0, 4)}-${request.userCode.slice(4)} `, true, 2_500), true);

    const grant = auth.poll(request.deviceCode, 7_000);
    assert.equal(grant.status, "authorized");
    if (grant.status !== "authorized") return;
    assert.deepEqual(grant.scopes, ["campaign:read", "campaign:lease", "campaign:submit"]);
    assert.deepEqual(auth.accountForAccessToken(grant.accessToken, 7_001), { accountId: "account-a", deviceId: grant.deviceId });
    assert.equal(auth.listDevices("account-b").length, 0);
    assert.equal(auth.listDevices("account-a").length, 1);

    const rotated = auth.refresh(grant.refreshToken, 8_000);
    assert.equal(rotated.status, "authorized");
    if (rotated.status !== "authorized") return;
    assert.notEqual(rotated.refreshToken, grant.refreshToken);
    assert.equal(auth.accountForAccessToken(rotated.accessToken, 8_001)?.accountId, "account-a");
    assert.equal(auth.refresh(grant.refreshToken, 8_002).status, "expired_token");

    assert.equal(auth.revokeDevice("account-b", grant.deviceId, 9_000), false);
    assert.equal(auth.revokeDevice("account-a", grant.deviceId, 9_000), true);
    assert.equal(auth.accountForAccessToken(grant.accessToken, 9_001), undefined);
    assert.equal(auth.accountForAccessToken(rotated.accessToken, 9_001), undefined);
    assert.equal(auth.listDevices("account-a").length, 0);
  } finally { auth.close(); }
});

test("native device approvals are one-use and expire", () => {
  const auth = new SqliteNativeDeviceAuth(":memory:");
  try {
    const expired = auth.createAuthorization("Expired device", 0);
    assert.equal(auth.poll(expired.deviceCode, 900_000).status, "expired_token");

    const denied = auth.createAuthorization("Denied device", 1_000_000);
    assert.equal(auth.approveUserCode("account-a", denied.userCode, false, 1_000_001), true);
    assert.equal(auth.approveUserCode("account-a", denied.userCode, true, 1_000_002), false);
    assert.equal(auth.poll(denied.deviceCode, 1_006_000).status, "access_denied");
  } finally { auth.close(); }
});

test("native access and refresh credentials expire at their exact deadlines", () => {
  const auth = new SqliteNativeDeviceAuth(":memory:");
  try {
    const createdAt = 2_000_000;
    const request = auth.createAuthorization("Expiring test device", createdAt);
    assert.equal(auth.approveUserCode("account-expiry", request.userCode, true, createdAt + 1), true);
    const grant = auth.poll(request.deviceCode, createdAt + 5_000);
    assert.equal(grant.status, "authorized");
    if (grant.status !== "authorized") return;

    const accessExpiresAt = createdAt + 5_000 + 15 * 60_000;
    assert.equal(auth.accountForAccessToken(grant.accessToken, accessExpiresAt - 1)?.accountId, "account-expiry");
    assert.equal(auth.accountForAccessToken(grant.accessToken, accessExpiresAt), undefined);
    assert.equal(auth.refresh(grant.refreshToken, createdAt + 5_000 + 90 * 24 * 60 * 60_000).status, "expired_token");
  } finally { auth.close(); }
});

import type { LocalApiApp, LocalApiOptions } from "../types.ts";
import { HttpError, cookieToken, parseObject, publicRequestOrigin, readJson, requireEmptyForm } from "../http.ts";
import { accountSessionTokenHash } from "../../../../../../shared/account-login.ts";
import Protobuf from "../../../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import { protobufResponse, decodeProtobufRequest } from "../../../../../../shared/protobuf.ts";

export function registerAuthRoutes(app: LocalApiApp, options: LocalApiOptions, maxRequestBytes: number): void {
  app.post("/api/native/device-authorization", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device authorization is unavailable");
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["deviceName"]);
    if (typeof body.deviceName !== "string") throw new HttpError(400, "deviceName must be a string");
    return context.json(options.nativeDeviceAuth.createAuthorization(body.deviceName));
  });

  app.post("/api/native/device-token", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device authorization is unavailable");
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["grantType"], ["deviceCode", "refreshToken"]);
    let result;
    if (body.grantType === "urn:ietf:params:oauth:grant-type:device_code" && typeof body.deviceCode === "string")
      result = options.nativeDeviceAuth.poll(body.deviceCode);
    else if (body.grantType === "refresh_token" && typeof body.refreshToken === "string")
      result = options.nativeDeviceAuth.refresh(body.refreshToken);
    else throw new HttpError(400, "unsupported grant type or missing token");
    if (result.status !== "authorized") {
      const status = result.status === "authorization_pending" || result.status === "slow_down" ? 400 : 400;
      return context.json({ error: result.status }, status);
    }
    return context.json({ accessToken: result.accessToken, refreshToken: result.refreshToken,
      tokenType: "Bearer", expiresIn: result.expiresIn, accountId: result.accountId, deviceId: result.deviceId, scope: result.scopes.join(" ") });
  });

  app.post("/api/native/device-revoke", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device authorization is unavailable");
    const body = parseObject(await readJson(context.req.raw, maxRequestBytes), ["refreshToken"]);
    if (typeof body.refreshToken !== "string" || !body.refreshToken) throw new HttpError(400, "refreshToken is required");
    options.nativeDeviceAuth.revokeRefreshToken(body.refreshToken);
    return context.body(null, 204);
  });

  app.get("/api/native/device/verify", async context => {
    const code = context.req.query("user_code") ?? "";
    const escapedCode = escapeHtml(code);
    const accountId = await authenticatedAccount(context.req.raw, options);
    const content = accountId
      ? `<p>Authorize this desktop or CLI client for campaign work?</p><form method="post" action="/api/native/device/approve"><input type="hidden" name="user_code" value="${escapedCode}"><button name="approved" value="yes">Authorize device</button> <button name="approved" value="no">Deny</button></form>`
      : `<p>Sign in to your 4917 account, then return here and reload this page.</p><p><a href="/login">Sign in</a></p>`;
    context.header("Cache-Control", "no-store");
    return context.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Authorize native device</title><main style="font:16px system-ui;max-width:38rem;margin:4rem auto;padding:1rem"><h1>Authorize native device</h1><p>Device code: <strong>${escapedCode}</strong></p>${content}</main>`);
  });

  app.post("/api/native/device/approve", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device authorization is unavailable");
    const accountId = await authenticatedAccount(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "sign in before authorizing a device");
    const form = await context.req.formData();
    const code = String(form.get("user_code") ?? ""), approved = form.get("approved") === "yes";
    if (!options.nativeDeviceAuth.approveUserCode(accountId, code, approved)) throw new HttpError(410, "device code is invalid, expired, or already used");
    context.header("Cache-Control", "no-store");
    return context.html(`<!doctype html><meta charset="utf-8"><title>Device authorization</title><main style="font:16px system-ui;max-width:38rem;margin:4rem auto;padding:1rem"><h1>${approved ? "Device authorized" : "Authorization denied"}</h1><p>You can return to the native client.</p></main>`);
  });

  app.get("/api/account/native-devices", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device management is unavailable");
    const accountId = await authenticatedAccount(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    return context.json({ devices: options.nativeDeviceAuth.listDevices(accountId) });
  });

  app.post("/api/account/native-devices/:deviceId/revoke", async context => {
    if (!options.nativeDeviceAuth) throw new HttpError(503, "native device management is unavailable");
    const accountId = await authenticatedAccount(context.req.raw, options);
    if (!accountId) throw new HttpError(401, "account sign-in required");
    const revoked = options.nativeDeviceAuth.revokeDevice(accountId, context.req.param("deviceId"));
    if (!revoked) throw new HttpError(404, "active device not found");
    return context.body(null, 204);
  });

  app.post("/api/v1/dev/magic-link", async context => {
    if (!options.emailAuth?.devMagicLinksEnabled || !options.emailAuth.requestDevelopmentMagicLink)
      throw new HttpError(404, "development sign-in links are not available");
    const body = await decodeProtobufRequest(context.req.raw, maxRequestBytes, Protobuf.DevMagicLinkRequest);
    const email = body.getEmail();
    if (!email) throw new HttpError(400, "email is required");
    try {
      const callbackOrigin = publicRequestOrigin(context.req.raw, context.get("requestOrigin"), options.publicOrigin);
      const url = await options.emailAuth.requestDevelopmentMagicLink(email, `${callbackOrigin.origin}/`, context.req.raw.headers);
      return protobufResponse(new Protobuf.DevMagicLinkResponse().setUrl(url));
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new HttpError(400, error.message);
      throw new HttpError(503, "could not create a development sign-in link");
    }
  });

  app.post("/api/account/:provider/link/start", async context => {
    const provider = context.req.param("provider");
    if (provider !== "google" && provider !== "github") throw new HttpError(404, "route not found");
    if (!options.accountAuth) throw new HttpError(503, "account sign-in is not configured");
    const contentType=context.req.header("content-type")?.split(";",1)[0]?.trim().toLowerCase();
    if(contentType!=="application/x-www-form-urlencoded")throw new HttpError(415,"Content-Type must be application/x-www-form-urlencoded");
    await requireEmptyForm(context.req.raw,maxRequestBytes);
    const accountId=await authenticatedAccount(context.req.raw,options);
    if(!accountId)throw new HttpError(401,"sign in before linking a provider");
    try {
      const url=await options.accountAuth.loginForOrigin(context.get("requestOrigin").origin)
        .begin(provider,accountId);
      context.header("Location",url.toString());
      context.header("Set-Cookie","p18_account_link=1; HttpOnly; Secure; SameSite=Lax; Path=/api/account; Max-Age=600");
      return context.body(null,303);
    } catch(error) {
      if(error instanceof HttpError||error instanceof TypeError||error instanceof RangeError)throw error;
      throw new HttpError(503,"provider linking is temporarily unavailable");
    }
  });

  app.post("/api/account/:provider/start", async context => {
    const provider = context.req.param("provider");
    if (provider !== "google" && provider !== "github") throw new HttpError(404, "route not found");
    if (!options.accountAuth) throw new HttpError(503, "account sign-in is not configured");
    try {
      const contentType = context.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (contentType === "application/x-www-form-urlencoded") await requireEmptyForm(context.req.raw, maxRequestBytes);
      else throw new HttpError(415, "Content-Type must be application/x-www-form-urlencoded");
      const authorizationUrl = await options.accountAuth.loginForOrigin(context.get("requestOrigin").origin)
        .begin(provider);
      context.header("Location", authorizationUrl.toString());
      return context.body(null, 303);
    } catch (error) {
      if (error instanceof HttpError || error instanceof TypeError || error instanceof RangeError) throw error;
      throw new HttpError(503, "account sign-in is temporarily unavailable");
    }
  });

  app.get("/api/account/callback/:provider", async context => {
    const provider = context.req.param("provider");
    if (provider !== "google" && provider !== "github") throw new HttpError(404, "route not found");
    if (!options.accountAuth) throw new HttpError(503, "account sign-in is not configured");
    const callbackUrl = new URL(context.req.url);
    const linkFlow=context.req.header("cookie")?.split(";").map(x=>x.trim()).includes("p18_account_link=1")??false;
    const targetAccountId=linkFlow?await authenticatedAccount(context.req.raw,options):undefined;
    try {
      if(linkFlow&&!targetAccountId)throw new TypeError("signed-in account session expired");
      const result = await options.accountAuth.loginForOrigin(callbackUrl.origin).callback(provider, callbackUrl,
        targetAccountId??null);
      if(linkFlow){
        context.header("Set-Cookie","p18_account_link=; HttpOnly; Secure; SameSite=Lax; Path=/api/account; Max-Age=0");
        if(result.mergeToken){
          context.header("Set-Cookie",`p18_merge=${result.mergeToken}; HttpOnly; Secure; SameSite=Strict; Path=/api/account/merge; Max-Age=600`);
          context.header("Location","/api/account/merge/review"); return context.body(null,303);
        }
        context.header("Location","/?providerLinked=1"); return context.body(null,303);
      }
      const tokenHash = accountSessionTokenHash(result.sessionToken);
      if (await options.accountAuth.accounts.accountForSession(tokenHash) !== result.accountId) throw new Error("new account session did not persist");
      context.header("Location", "/");
      context.header("Set-Cookie", `p18_account=${result.sessionToken}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);
      return context.body(null, 303);
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) throw new HttpError(400, "account sign-in could not be completed");
      throw new HttpError(503, "account sign-in could not be completed");
    }
  });

  app.get("/api/account/merge/review",async context=>{
    if(!options.accountAuth)throw new HttpError(503,"account merging is not configured");
    const accountId=await authenticatedAccount(context.req.raw,options);
    const token=cookieToken(context.req.raw,"p18_merge");
    if(!accountId||!token)throw new HttpError(401,"merge review is unavailable; sign in and start again");
    const review=await options.accountAuth.accounts.reviewMerge(accountSessionTokenHash(token),accountId);
    if(!review)throw new HttpError(410,"merge review expired; start again");
    const fromAlias=await options.contributions?.readAlias?.(accountId);
    const mergeAlias=await options.contributions?.readAlias?.(review.mergedAccountId);
    const html=`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Review account merge</title>
      <main style="font:16px system-ui;max-width:38rem;margin:4rem auto;padding:1rem"><h1>Review account merge</h1>
      <p>Your signed-in account <strong>${escapeHtml(fromAlias?.alias||accountId)}</strong> will remain.</p>
      <p>The account verified through <strong>${escapeHtml(review.proof.provider)}</strong> (${escapeHtml(mergeAlias?.alias||review.mergedAccountId)}) will be merged into it.</p>
      <p>Login identities and contribution history move to the signed-in account. This cannot be undone.</p>
      <button id="confirm">Confirm merge</button> <a href="/">Cancel</a><p id="status" role="status"></p></main>
      <script>document.getElementById('confirm').onclick=async()=>{const r=await fetch('/api/account/merge/confirm',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({confirm:true})});document.getElementById('status').textContent=r.ok?'Accounts merged.':'Merge failed; sign in and try again.';if(r.ok)setTimeout(()=>location.assign('/'),1000)};</script>`;
    context.header("Cache-Control","no-store"); return context.html(html);
  });

  app.post("/api/account/merge/confirm",async context=>{
    if(!options.accountAuth)throw new HttpError(503,"account merging is not configured");
    const accountId=await authenticatedAccount(context.req.raw,options);
    const token=cookieToken(context.req.raw,"p18_merge");
    if(!accountId||!token)throw new HttpError(401,"merge review is unavailable; sign in and start again");
    const origin=context.req.header("origin"); if(origin!==new URL(context.req.url).origin)throw new HttpError(403,"request origin is invalid");
    let body:any;try{body=await context.req.json()}catch{throw new HttpError(400,"confirmation is required")}
    if(body?.confirm!==true)throw new HttpError(400,"confirmation is required");
    try{await options.accountAuth.accounts.confirmMerge(accountSessionTokenHash(token),accountId)}
    catch(error){if(error instanceof TypeError||error instanceof RangeError)throw new HttpError(409,"merge review expired or account changed");throw error}
    context.header("Set-Cookie","p18_merge=; HttpOnly; Secure; SameSite=Strict; Path=/api/account/merge; Max-Age=0");
    context.header("Cache-Control","no-store"); return context.body(null,204);
  });

  app.post("/api/v1/account/logout", async context => {
    const accountToken = cookieToken(context.req.raw, "p18_account");
    if (accountToken && options.accountAuth)
      await options.accountAuth.accounts.revokeSession(accountSessionTokenHash(accountToken)).catch(() => false);
    context.header("Set-Cookie", "p18_account=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
    return context.body(null, 204);
  });

  app.get("/api/v1/account/session", async context => {
    const accountToken = cookieToken(context.req.raw, "p18_account");
    const legacyAccount = accountToken && options.accountAuth
      ? await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(accountToken)) : undefined;
    const emailAccount = options.emailAuth ? await options.emailAuth.accountForRequest(context.req.raw.headers) : undefined;
    const accountId = legacyAccount ?? emailAccount;
    const authenticated = !!accountId;
    const robohashId = accountId && options.accountAuth
      ? await options.accountAuth.accounts.robohashIdForAccount(accountId) : undefined;
    const aliasProfile = accountId && options.contributions?.readAlias
      ? await options.contributions.readAlias(accountId) : undefined;
    const user = emailAccount && options.emailAuth?.profileForRequest
      ? await options.emailAuth.profileForRequest(context.req.raw.headers) : undefined;
    const response = new Protobuf.AccountSessionResponse().setAuthenticated(authenticated)
      .setAliasSelected(!!aliasProfile && aliasProfile.alias !== null && aliasProfile.optedIn && !aliasProfile.deleted)
      .setEmailAuthEnabled(!!options.emailAuth)
      .setDevMagicLinksEnabled(options.emailAuth?.devMagicLinksEnabled ?? false);
    if (robohashId) response.setRobohashId(robohashId);
    if (accountId && options.profiles) response.setProfilePrivate(options.profiles.readProfilePrivate(accountId));
    if (aliasProfile?.alias !== null && aliasProfile?.alias !== undefined) response.setAlias(aliasProfile.alias);
    if (user) response.setUser(new Protobuf.SessionUser().setName(user.name).setEmail(user.email));
    return protobufResponse(response, authenticated ? 200 : 401);
  });
}
async function authenticatedAccount(request:Request,options:LocalApiOptions):Promise<string|undefined>{
  const token=cookieToken(request,"p18_account");
  const cookieAccount=token&&options.accountAuth?await options.accountAuth.accounts.accountForSession(accountSessionTokenHash(token)):undefined;
  return cookieAccount??(options.emailAuth?await options.emailAuth.accountForRequest(request.headers):undefined);
}
function escapeHtml(value:string):string{return value.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!))}

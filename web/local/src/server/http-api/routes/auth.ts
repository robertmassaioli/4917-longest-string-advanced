import { createHash } from "node:crypto";
import type { LocalApiApp, LocalApiOptions } from "../types.ts";
import { HttpError, cookieToken, publicRequestOrigin, requireEmptyForm } from "../http.ts";
import { accountSessionTokenHash } from "../../../../../../shared/account-login.ts";
import type { ApplicationPort } from "../../../../../../coordinator/core/application-port.ts";
import Protobuf from "../../../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import { protobufResponse, decodeProtobufRequest } from "../../../../../../shared/protobuf.ts";

export function registerAuthRoutes(app: LocalApiApp, service: ApplicationPort, options: LocalApiOptions, maxRequestBytes: number,
  idFactory: () => string, tokenFactory: () => string): void {
  app.post("/api/v1/guest-session", async context => {
    await decodeProtobufRequest(context.req.raw, maxRequestBytes, Protobuf.GuestSessionRequest);
    const token = tokenFactory();
    if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error("tokenFactory must return a base64url token of at least 32 characters");
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const guest = await service.createGuestSession(tokenHash, idFactory());
    const response = protobufResponse(new Protobuf.GuestSessionResponse()
      .setCreatedAtMs(String(Date.parse(guest.createdAt))), 201);
    response.headers.append("Set-Cookie", `p18_guest=${token}; HttpOnly; SameSite=Lax; Path=/`);
    return response;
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
      const guest=await guestBinding(context.req.raw,service);
      const url=await options.accountAuth.loginForOrigin(context.get("requestOrigin").origin)
        .begin(provider,{...guest,targetAccountId:accountId});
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
      const guest = await guestBinding(context.req.raw, service);
      const authorizationUrl = await options.accountAuth.loginForOrigin(context.get("requestOrigin").origin)
        .begin(provider, guest);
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
    const guest = await guestBinding(context.req.raw, service);
    const linkFlow=context.req.header("cookie")?.split(";").map(x=>x.trim()).includes("p18_account_link=1")??false;
    const targetAccountId=linkFlow?await authenticatedAccount(context.req.raw,options):undefined;
    try {
      if(linkFlow&&!targetAccountId)throw new TypeError("signed-in account session expired");
      const result = await options.accountAuth.loginForOrigin(callbackUrl.origin).callback(provider, callbackUrl,
        {...guest,targetAccountId:targetAccountId??null});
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

async function guestBinding(request: Request, service: ApplicationPort): Promise<{ guestId: string | null; guestSessionTokenHash: string | null }> {
  const token = cookieToken(request);
  if (!token) return { guestId: null, guestSessionTokenHash: null };
  const guestSessionTokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const guestId = await service.guestForTokenHash(guestSessionTokenHash);
  return guestId ? { guestId, guestSessionTokenHash } : { guestId: null, guestSessionTokenHash: null };
}

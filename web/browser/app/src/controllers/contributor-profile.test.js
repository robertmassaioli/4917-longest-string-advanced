import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, CandidateRange, ContributionTotals, ContributorProfileResponse, SetProfileVisibilityResponse } from "../../../protobuf-api.js";
import Protobuf from "../../../../../shared/generated/proto/longest_string/v1/transport_pb.js";
import { createSiteController, validateContributorProfile } from "./site-controller.js";

const { ProfileWeek, ProfileRangeStatus, ProfileFind } = Protobuf;
const ID = "00000000-0000-4000-8000-00000000000a";
const MONDAY = Date.UTC(2027, 0, 11) / 86_400_000;
const totals = (search, validation) => new ContributionTotals().setSearch(String(search)).setValidation(String(validation)).setTotal(String(search + validation));
const proto = (message, status = 200) => new Response(message.serializeBinary(), { status, headers: { "content-type": "application/protobuf" } });

function fullProfile() {
  const response = new ContributorProfileResponse().setSnapshotRefreshedAtMs("1800000000000").setRobohashId(ID).setAlias("Cobalt")
    .setRanked(true).setLifetimeRank(2).setRankedContributors(5).setLifetime(totals(30, 5)).setLast30Days(totals(30, 0))
    .setRanges(new ProfileRangeStatus().setValidated("4").setBeingChecked("1").setUnderReview("0").setNotAccepted("1"))
    .setFirstActiveYearMonth(202612).setRecency(2).setCurrentWinnerCount(1);
  for (let index = 0; index < 26; index++)
    response.addWeekly(new ProfileWeek().setWeekStartDay(MONDAY - (25 - index) * 7).setCredit(totals(index === 25 ? 30 : 0, 0)).setRanges(index === 25 ? 6 : 0));
  response.addFinds(new ProfileFind().setProgramLength(2).setProgram("8A").setCandidateId("5").setOutputLength("44")
    .setSemanticsRevision("sem-v1").setCandidateRange(new CandidateRange().setStartId("0").setEndId("16")).setCurrentWinner(true).setSharedWithOthers(2));
  return response;
}
const objectOf = message => ContributorProfileResponse.deserializeBinary(message.serializeBinary()).toObject();

test("validates a full profile and maps it for the view", () => {
  const profile = validateContributorProfile(objectOf(fullProfile()), ID);
  assert.equal(profile.kind, "full");
  assert.equal(profile.alias, "Cobalt");
  assert.equal(profile.lifetimeRank, 2);
  assert.equal(profile.recency, "this-week");
  assert.equal(profile.weekly.length, 26);
  assert.equal(profile.weekly.at(-1).credit, "30");
  assert.deepEqual(profile.ranges, { validated: "4", beingChecked: "1", underReview: "0", notAccepted: "1" });
  assert.equal(profile.finds[0].currentWinner, true);
  assert.equal(profile.finds[0].sharedWithOthers, 2);
  assert.equal(validateContributorProfile({ ...objectOf(fullProfile()), alias: "" }, ID).alias, null, "an empty alias is an unnamed contributor");
});

test("a private response carries only the avatar seed", () => {
  const body = objectOf(new ContributorProfileResponse().setRobohashId(ID).setIsPrivate(true));
  assert.deepEqual(validateContributorProfile(body, ID), { kind: "private", robohashId: ID });
});

test("rejects malformed profiles instead of rendering part of them", () => {
  const base = objectOf(fullProfile());
  const cases = {
    "another contributor's ID": [{ ...base }, "00000000-0000-4000-8000-00000000000b"],
    "a control character in the alias": [{ ...base, alias: "bad\u0007alias" }, ID],
    "an over-long alias": [{ ...base, alias: "x".repeat(41) }, ID],
    "a non-decimal total": [{ ...base, lifetime: { search: "1.5", validation: "0", total: "1" } }, ID],
    "the wrong number of weeks": [{ ...base, weeklyList: base.weeklyList.slice(1) }, ID],
    "a week that does not start on Monday": [{ ...base, weeklyList: base.weeklyList.map((week, index) => index === 0 ? { ...week, weekStartDay: week.weekStartDay + 1 } : week) }, ID],
    "too many finds": [{ ...base, findsList: Array(17).fill(base.findsList[0]) }, ID],
    "a find outside its range": [{ ...base, findsList: [{ ...base.findsList[0], candidateId: "99" }] }, ID],
    "a rank above the contributor count": [{ ...base, lifetimeRank: 9 }, ID],
  };
  for (const [name, [body, id]] of Object.entries(cases)) assert.equal(validateContributorProfile(body, id), null, name);
});

test("loads profiles, maps HTTP failures to page states and ignores stale responses", async () => {
  const responses = new Map([
    [`/api/v1/contributors/${ID}/profile`, () => proto(fullProfile())],
    ["/api/v1/contributors/00000000-0000-4000-8000-0000000000ff/profile", () => proto(new ApiError().setMessage("profile not found"), 404)],
    ["/api/v1/contributors/00000000-0000-4000-8000-0000000000ee/profile", () => proto(new ApiError().setMessage("not ready"), 503)],
    ["/api/v1/contributors/00000000-0000-4000-8000-0000000000dd/profile", () => proto(new ApiError().setMessage("slow down"), 429)],
  ]);
  const controller = createSiteController({ WorkerImpl: class {}, fetchImpl: async url => {
    assert.ok(responses.has(url), `unexpected request ${url}`);
    return responses.get(url)();
  } });
  await controller.loadContributorProfile(ID);
  assert.equal(controller.getSnapshot().contributorProfile.state, "ready");
  await controller.loadContributorProfile("00000000-0000-4000-8000-0000000000ff");
  assert.equal(controller.getSnapshot().contributorProfile.state, "not-found");
  await controller.loadContributorProfile("00000000-0000-4000-8000-0000000000ee");
  assert.equal(controller.getSnapshot().contributorProfile.state, "not-ready");
  await controller.loadContributorProfile("00000000-0000-4000-8000-0000000000dd");
  assert.match(controller.getSnapshot().contributorProfile.error, /wait a minute/);
  await controller.loadContributorProfile("not-a-uuid");
  assert.equal(controller.getSnapshot().contributorProfile.state, "not-found", "a malformed ID never reaches the server");

  let release;
  const slow = createSiteController({ WorkerImpl: class {}, fetchImpl: async url => {
    if (url.includes(ID)) await new Promise(resolve => { release = resolve; });
    return responses.get(url)();
  } });
  const first = slow.loadContributorProfile(ID);
  await slow.loadContributorProfile("00000000-0000-4000-8000-0000000000ff");
  release();
  await first;
  assert.equal(slow.getSnapshot().contributorProfile.state, "not-found", "the slower, earlier profile does not replace the current one");
});

test("saves the profile privacy setting through the API", async () => {
  const calls = [];
  const controller = createSiteController({ WorkerImpl: class {}, fetchImpl: async (url, init) => {
    calls.push({ url, method: init.method, contentType: init.headers["Content-Type"] });
    return proto(new SetProfileVisibilityResponse().setProfilePrivate(true));
  } });
  const result = await controller.setProfilePrivate(true);
  assert.deepEqual(result, { ok: true, profilePrivate: true });
  assert.equal(controller.getSnapshot().account.profilePrivate, true);
  assert.deepEqual(calls, [{ url: "/api/v1/account/profile-visibility", method: "POST", contentType: "application/protobuf" }]);
});

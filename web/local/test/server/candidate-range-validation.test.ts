import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ApplicationPort } from "../../../../coordinator/core/application-port.ts";
import { CANDIDATE_RANGE_SIZE, assignedPrefixWire, canonicalRangeFindingBytes, parseAssignedInterval, parseCanonicalUnitResult, type AssignedInterval } from "../../../../shared/domain.ts";
import { LocalDomainService } from "../../src/server/local-service.ts";

async function fixture(t: TestContext) {
  const dir=await mkdtemp(join(tmpdir(),"p029-state-machine-")); const dbPath=join(dir,"campaign.sqlite"); const now={value:1000};let n=0;
  const app: ApplicationPort=new LocalDomainService(dbPath,{clock:()=>now.value,idFactory:()=>`job-${++n}`});
  t.after(()=>{app.close();return rm(dir,{recursive:true,force:true});});
  for(const a of ["trusted","worker-a","worker-b","worker-c","worker-d"])app.ensureAccount(a,a==="trusted");
  app.createRange("range"); return {app,now,dbPath};
}
const by=(app:ApplicationPort,role:string)=>app.jobs("range").find(j=>j.role===role)!;
const assigned=(app:ApplicationPort,role:any,account:string,ms=20)=>app.assign("range",role,account,ms);
const send=(app:ApplicationPort,j:any,finding:string,valid=true)=>app.submitValidation(j.jobId,j.generation,finding,valid);
async function rejects(fn:()=>unknown,match:RegExp){assert.throws(fn,match);}

function inspectValidationEvents(dbPath:string):Array<{event_key:string;account_id:string;delta:number;reason:string;policy_version:string}> {
  const db=new Database(dbPath,{readonly:true});
  try{return db.prepare("SELECT event_key,account_id,delta,reason,policy_version FROM validation_events ORDER BY event_key").all() as any;}
  finally{db.close();}
}

function rangeAssignment(jobId:string, generation:number, buildId="build-8"):AssignedInterval {
  return {protocolVersion:3,kind:"assigned-interval",jobId,campaignId:"campaign-42",length:16,
    interval:{startId:"0",endId:CANDIDATE_RANGE_SIZE.toString()},
    lease:{generation:String(generation),token:`token-${jobId}`,expiresAt:new Date(2000).toISOString()},
    evaluator:{semanticsRevision:"sem-3",buildId}};
}

function rangeResult(assignment:AssignedInterval, options:{winnerIds?:string[];bestScore?:string;halted?:string;cycled?:string}={}):Record<string,unknown> {
  const halted=options.halted??"2", cycled=options.cycled??"3";
  const pruned=(CANDIDATE_RANGE_SIZE-BigInt(halted)-BigInt(cycled)).toString();
  return {protocolVersion:3,kind:"unit-result",jobId:assignment.jobId,campaignId:assignment.campaignId,
    leaseGeneration:assignment.lease.generation,evaluator:assignment.evaluator,
    outcomes:{halted,cycled,pruned,errors:"0"},
    winnersByLength:{"16":{bestScore:options.bestScore??"37",winners:(options.winnerIds??["1","2"]).map(id=>({id}))}}};
}

function findingKey(assignment:AssignedInterval, options:Parameters<typeof rangeResult>[1]={}):string {
  return canonicalRangeFindingBytes(rangeResult(assignment,options),assignedPrefixWire(assignment));
}

test("shared native assigned-range canonical fixtures pass the server result validator",async()=>{
  const fixtures=JSON.parse(await readFile(new URL("../../../../shared/fixtures/assigned-range-canonical-v3.json",import.meta.url),"utf8")) as Array<any>;
  assert.equal(fixtures.length,3);
  for(const fixture of fixtures){
    const expected=fixture.result;
    const assignment=parseAssignedInterval({
      protocolVersion:3,kind:"assigned-interval",jobId:expected.jobId,campaignId:expected.campaignId,
      prefix:fixture.prefix,
      lease:{generation:expected.leaseGeneration,token:"token-"+fixture.name,expiresAt:"2030-01-01T00:00:00.000Z"},
      evaluator:expected.evaluator,
    });
    const result=parseCanonicalUnitResult(expected,assignment);
    assert.equal(result.jobId,expected.jobId);
    assert.equal(BigInt(assignment.interval.startId),BigInt("0x"+fixture.prefix)<<36n);
    assert.equal(BigInt(assignment.interval.endId)-BigInt(assignment.interval.startId),CANDIDATE_RANGE_SIZE);
    assert.deepEqual(result.winnersByLength,expected.winnersByLength);
    if(fixture.prefix==="fffffff")assert.equal(assignment.interval.endId,"18446744073709551616");
  }
});

test("trusted primary freezes its trust snapshot and makes a two-trusted replay pair unreachable",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","trusted");assert.equal(app.jobs("range").length,1);assert.equal(p.trusted,true);assert.throws(()=>assigned(app,"replay","worker-a"),/no queued job/);await send(app,p,"answer");assert.equal(app.range("range").state,"accepted");});
test("untrusted primary immediately queues one distinct-account replay; reliability waits for pair acceptance",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a");assert.equal(by(app,"replay").state,"queued");await rejects(()=>assigned(app,"replay","worker-a"),/distinct/);const r=assigned(app,"replay","worker-b");await send(app,r,"same");assert.equal(app.account("worker-b").reliability,5);assert.equal(app.account("worker-b").credit,0);await send(app,p,"same");assert.equal(app.range("range").state,"accepted");assert.equal(app.account("worker-a").credit,1);assert.equal(app.account("worker-b").credit,1);assert.equal(app.account("worker-a").reliability,6);assert.equal(app.account("worker-b").reliability,6);});
test("lease expiry before receipt requeues the same job, advances generation and rejects stale submission",async t=>{const {app,now}=await fixture(t);const p=assigned(app,"primary","worker-a",5);now.value=1006;app.expire(p.jobId,p.generation);await rejects(()=>send(app,p,"late"),/expired|stale/);const next=assigned(app,"primary","worker-b");assert.equal(next.jobId,p.jobId);assert.equal(next.generation,p.generation+1);});
test("on-time receipt closes lease even when adjudication follows the old expiry",async t=>{const {app,now}=await fixture(t);const p=assigned(app,"primary","trusted",5);await send(app,p,"valid");now.value=2000;assert.equal(app.range("range").state,"accepted");assert.throws(()=>app.expire(p.jobId,p.generation),/not expired|stale/);});
test("a trusted reassignment accepts while an already-active replay can still finish",async t=>{const {app,now}=await fixture(t);const first=assigned(app,"primary","worker-a",5);const replay=by(app,"replay");const activeReplay=assigned(app,"replay","worker-b");now.value=first.expiresAt;app.expire(first.jobId,first.generation);const trustedPrimary=assigned(app,"primary","trusted");await send(app,trustedPrimary,"trusted");assert.equal(app.range("range").state,"accepted");assert.equal(app.cleanup("range",true),0);await send(app,activeReplay,"other");assert.equal(app.range("range").state,"accepted");assert.equal(app.account("trusted").credit,1);assert.equal(app.account("worker-b").credit,0);assert.equal(app.jobs("range").find(j=>j.jobId===replay.jobId)?.state,"rejected");});
test("a valid matching active verifier earns its reward after trusted-result corroboration",async t=>{const {app,now}=await fixture(t);const first=assigned(app,"primary","worker-a",5);const activeReplay=assigned(app,"replay","worker-b");now.value=first.expiresAt;app.expire(first.jobId,first.generation);const trustedPrimary=assigned(app,"primary","trusted");await send(app,trustedPrimary,"trusted");assert.equal(app.account("trusted").reliability,6);assert.equal(app.account("worker-b").reliability,5);await send(app,activeReplay,"trusted");assert.equal(app.account("worker-b").credit,1);assert.equal(app.account("worker-b").reliability,6);});
test("two valid discrepant results use trusted precedence without rewarding the rejected result",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","trusted");await send(app,p,"other");assert.equal(app.account("worker-a").reliability,5);await send(app,r,"trusted-answer");assert.equal(app.range("range").state,"accepted");assert.equal(app.account("trusted").credit,1);assert.equal(app.account("trusted").reliability,6);assert.equal(app.account("worker-a").credit,0);assert.equal(app.account("worker-a").reliability,5);assert.equal(app.jobs("range").find(j=>j.jobId===p.jobId)?.state,"rejected");});
test("two untrusted valid disagreements create a third distinct tie-break; two-of-three bonus and outlier penalty apply once",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","worker-b");await send(app,p,"A");assert.equal(app.account("worker-a").reliability,5);await send(app,r,"B");assert.equal(app.account("worker-a").reliability,5);assert.equal(app.account("worker-b").reliability,5);const tie=assigned(app,"tie_break","worker-c");await send(app,tie,"A");assert.equal(app.range("range").state,"accepted");assert.equal(app.account("worker-a").reliability,7);assert.equal(app.account("worker-c").reliability,7);assert.equal(app.account("worker-b").reliability,-5);assert.equal(app.account("worker-a").credit,1);assert.equal(app.account("worker-c").credit,1);});
test("tie-break expiry counts toward the range cycle and reassigns the same tie-break job",async t=>{const {app,now}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","worker-b");await send(app,p,"A");await send(app,r,"B");const tie=assigned(app,"tie_break","worker-c",5);now.value=tie.expiresAt;app.expire(tie.jobId,tie.generation);const replacement=assigned(app,"tie_break","worker-d");assert.equal(replacement.jobId,tie.jobId);assert.equal(replacement.generation,tie.generation+1);assert.equal(app.range("range").expiries,1);});
test("invalid tie-break is penalized and cannot count as a vote",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","worker-b");await send(app,p,"A");await send(app,r,"B");const tie=assigned(app,"tie_break","worker-c");await send(app,tie,"A",false);assert.equal(app.range("range").state,"needs_review");assert.equal(app.jobs("range").filter(j=>j.valid===true).length,2);assert.equal(app.account("worker-c").reliability,4);assert.equal(app.jobs("range").find(j=>j.jobId===tie.jobId)?.state,"failed");});
test("indecisive three-way result enters review with no reward until admin selects a passing job",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","worker-b");await send(app,p,"A");await send(app,r,"B");const tie=assigned(app,"tie_break","worker-c");await send(app,tie,"C");assert.equal(app.range("range").reason,"indecisive");for(const account of ["worker-a","worker-b","worker-c"]){assert.equal(app.account(account).credit,0);assert.equal(app.account(account).reliability,5);}assert.equal(app.cleanup("range",true),0);app.adminSelect("range",tie.jobId);app.adminSelect("range",tie.jobId);assert.equal(app.account("worker-c").credit,1);assert.equal(app.account("worker-c").reliability,6);assert.equal(app.account("worker-a").reliability,5);assert.equal(app.account("worker-b").reliability,5);assert.equal(app.cleanup("range",false),0);assert.equal(app.cleanup("range",true),3);assert.equal(app.rawPresent(tie.jobId),false);});
test("invalid trusted result is penalized once and goes to critical review without a vote",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","trusted");await send(app,p,"bad",false);assert.equal(app.range("range").state,"needs_review");assert.equal(app.range("range").reason,"trusted_result_invalid");assert.equal(app.account("trusted").reliability,4);assert.equal(app.jobs("range").filter(j=>j.valid===false).length,1);});
test("invalid untrusted results never create tie-break votes; penalty and below-zero assignment gate",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","worker-a"),r=assigned(app,"replay","worker-b");await send(app,p,"A",false);await send(app,r,"B");assert.equal(app.jobs("range").some(j=>j.role==="tie_break"),false);assert.equal(app.account("worker-a").reliability,4);});
test("50th expiry pauses assignments and records history across the cycle; admin restart preserves it",async t=>{const {app,now}=await fixture(t);let job=assigned(app,"primary","worker-a",1);for(let i=0;i<50;i++){now.value=job.expiresAt;app.expire(job.jobId,job.generation);if(i<49){job=assigned(app,"primary",["worker-a","worker-b","worker-c","worker-d"][i%4],1);}}assert.equal(app.range("range").expiries,50);assert.equal(app.range("range").state,"needs_review");assert.throws(()=>assigned(app,"primary","worker-a"),/does not accept/);app.adminRejectAllAndRestart("range");assert.deepEqual(app.cycleHistory("range").map(x=>[x.cycle,x.expiries]),[[1,50]]);assert.equal(app.range("range").cycle,2);assert.equal(app.range("range").expiries,0);assert.equal(assigned(app,"primary","worker-a").rangeId,"range");});
test("zero reliability remains eligible and below-zero accounts are blocked",async t=>{const {app}=await fixture(t);app.ensureAccount("zero");let p=assigned(app,"primary","worker-a");for(let i=0;i<6;i++){await send(app,p,"bad",false);if(i<5){app.adminRejectAllAndRestart("range");p=assigned(app,"primary","worker-a");}}assert.equal(app.account("worker-a").reliability,-1);assert.throws(()=>assigned(app,"primary","worker-a"),/below zero/);app.createRange("zero-range");assert.equal(app.assign("zero-range","primary","zero",20).state,"assigned");});

test("LocalDomainService keeps validation state in its SQLite database across reopen",async t=>{const dir=await mkdtemp(join(tmpdir(),"p029-persist-"));const path=join(dir,"campaign.sqlite");let n=0;let app=new LocalDomainService(path,{clock:()=>1000,idFactory:()=>`persist-job-${++n}`});app.ensureAccount("persist");app.createRange("persist-range");const j=app.assign("persist-range","primary","persist",20);app.close();app=new LocalDomainService(path,{clock:()=>1000,idFactory:()=>`persist-job-${++n}`});assert.equal(app.range("persist-range").state,"primary_assigned");assert.equal(app.job(j.jobId).generation,1);app.close();await rm(dir,{recursive:true,force:true});});
test("cleanup waits for terminal adjudication and completed ingestion",async t=>{const {app}=await fixture(t);const p=assigned(app,"primary","trusted");await send(app,p,"ok");assert.equal(app.cleanup("range",false),0);assert.equal(app.rawPresent(p.jobId),true);assert.equal(app.cleanup("range",true),1);});

test("cleanup eligibility survives reopen and bounded batches preserve compact decisions",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"p029-cleanup-"));const path=join(dir,"campaign.sqlite");let n=0;
  let app=new LocalDomainService(path,{clock:()=>1000,idFactory:()=>`cleanup-job-${++n}`});
  app.ensureAccount("cleanup-trusted",true);app.createRange("cleanup-a");app.createRange("cleanup-b");
  const a=app.assign("cleanup-a","primary","cleanup-trusted",20);await app.submitValidation(a.jobId,a.generation,"compact-answer",true);app.markIngestionComplete("cleanup-a");
  const b=app.assign("cleanup-b","primary","cleanup-trusted",20);await app.submitValidation(b.jobId,b.generation,"other-answer",true);app.markIngestionComplete("cleanup-b");
  app.close();
  app=new LocalDomainService(path,{clock:()=>1000,idFactory:()=>`cleanup-job-${++n}`});
  assert.equal(app.cleanupEligible(1),1);assert.equal(app.rawPresent(a.jobId),false);assert.equal(app.rawPresent(b.jobId),true);
  assert.equal(app.cleanupEligible(1),1);assert.equal(app.rawPresent(b.jobId),false);
  assert.equal(app.job(a.jobId).finding,"compact-answer");assert.equal(app.account("cleanup-trusted").credit,2);assert.equal(app.range("cleanup-a").state,"accepted");
  app.close();await rm(dir,{recursive:true,force:true});
});

test("cleanup batch limits are validated",async t=>{const {app}=await fixture(t);assert.throws(()=>app.cleanupEligible(0),/between 1 and 1000/);assert.throws(()=>app.cleanupEligible(1001),/between 1 and 1000/);});

test("one active job per role is reassigned in place and accepted ranges create no later jobs",async t=>{
  const {app}=await fixture(t);
  const primary=assigned(app,"primary","worker-a");
  assert.throws(()=>assigned(app,"primary","worker-b"),/no queued job/);
  const replay=assigned(app,"replay","worker-b");
  assert.throws(()=>assigned(app,"replay","worker-c"),/no queued job/);
  await send(app,primary,"A");
  await send(app,replay,"B");
  const tie=assigned(app,"tie_break","worker-c");
  assert.throws(()=>assigned(app,"tie_break","worker-d"),/no queued job/);
  await send(app,tie,"A");
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.jobs("range").filter(job=>job.role==="primary").length,1);
  assert.equal(app.jobs("range").filter(job=>job.role==="replay").length,1);
  assert.equal(app.jobs("range").filter(job=>job.role==="tie_break").length,1);
  assert.throws(()=>assigned(app,"replay","worker-d"),/does not accept/);
  assert.throws(()=>assigned(app,"tie_break","worker-d"),/does not accept/);
  assert.equal(app.jobs("range").length,3);
});

test("primary, replay and tie-break expiries share the same cycle counter",async t=>{
  const {app,now}=await fixture(t);
  app.ensureAccount("worker-e");
  let primary=assigned(app,"primary","worker-a",2);
  now.value=primary.expiresAt; app.expire(primary.jobId,primary.generation);
  primary=assigned(app,"primary","worker-b");
  await send(app,primary,"A");
  let replay=assigned(app,"replay","worker-c",2);
  now.value=replay.expiresAt; app.expire(replay.jobId,replay.generation);
  replay=assigned(app,"replay","worker-d");
  await send(app,replay,"B");
  let tie=assigned(app,"tie_break","trusted",2);
  now.value=tie.expiresAt; app.expire(tie.jobId,tie.generation);
  tie=assigned(app,"tie_break","worker-e");
  assert.equal(app.range("range").expiries,3);
  await send(app,tie,"A");
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.range("range").expiries,3);
});

test("expiry 49 permits reassignment and replay expiry 50 blocks the next assignment",async t=>{
  const {app,now}=await fixture(t);
  let job=assigned(app,"primary","worker-a",1);
  for(let expiry=1;expiry<=49;expiry++){
    now.value=job.expiresAt;
    const range=app.expire(job.jobId,job.generation);
    assert.equal(range.expiries,expiry);
    if(expiry<49)job=assigned(app,"primary","worker-a",1);
  }
  assert.equal(app.range("range").state,"primary_assigned");
  job=assigned(app,"primary","worker-a",1);
  assert.equal(job.generation,50);
  await send(app,job,"primary-complete");
  const replay=assigned(app,"replay","worker-b",1);
  now.value=replay.expiresAt;
  const capped=app.expire(replay.jobId,replay.generation);
  assert.equal(capped.expiries,50);
  assert.equal(capped.state,"needs_review");
  assert.equal(capped.reason,"expiry_limit");
  assert.equal(app.job(replay.jobId).state,"queued");
  assert.equal(app.job(replay.jobId).generation,1);
  assert.throws(()=>assigned(app,"replay","worker-c"),/does not accept/);
  assert.equal(app.job(replay.jobId).generation,1);
});

test("invalid result penalty is idempotent when the same failed submission is retried",async t=>{
  const {app,dbPath}=await fixture(t);
  const primary=assigned(app,"primary","trusted");
  await send(app,primary,"invalid",false);
  assert.equal((await send(app,primary,"invalid",false)).state,"failed");
  assert.throws(()=>send(app,primary,"different-invalid",false),/different submission/);
  assert.equal(app.account("trusted").reliability,4);
  assert.equal(app.job(primary.jobId).state,"failed");
  assert.deepEqual(inspectValidationEvents(dbPath).map(({event_key,delta,reason})=>({event_key,delta,reason})),[
    {event_key:`invalid:${primary.jobId}`,delta:-1,reason:"individually_invalid"},
  ]);
});

test("validation persistence failure rolls back without applying a worker-invalid penalty",async t=>{
  const {app,dbPath}=await fixture(t);
  const primary=assigned(app,"primary","trusted");
  const db=new Database(dbPath);
  db.exec(`CREATE TRIGGER fail_invalid_event BEFORE INSERT ON validation_events
    WHEN NEW.reason='individually_invalid' BEGIN SELECT RAISE(ABORT,'simulated validation storage failure'); END`);
  db.close();
  assert.throws(()=>send(app,primary,"unrecorded",false),/simulated validation storage failure/);
  assert.equal(app.account("trusted").reliability,5);
  assert.equal(app.job(primary.jobId).state,"assigned");
  assert.equal(app.rawPresent(primary.jobId),false);
  assert.equal(app.range("range").state,"primary_assigned");
  assert.deepEqual(inspectValidationEvents(dbPath),[]);
});

test("canonical range findings ignore worker identity and winner order but retain all result fields",async t=>{
  const primaryAssignment=rangeAssignment("primary-job",1);
  const replayAssignment=rangeAssignment("replay-job",7);
  const canonicalPrimary=findingKey(primaryAssignment,{winnerIds:["1","2"]});
  assert.equal(canonicalPrimary,findingKey(replayAssignment,{winnerIds:["2","1"]}));
  assert.notEqual(canonicalPrimary,findingKey(rangeAssignment("other-evaluator",2,"build-9")));
  const otherCampaignAssignment={...replayAssignment,campaignId:"campaign-43"};
  assert.notEqual(canonicalPrimary,findingKey(otherCampaignAssignment));
  const otherRangeAssignment={...replayAssignment,interval:{startId:CANDIDATE_RANGE_SIZE.toString(),endId:(CANDIDATE_RANGE_SIZE*2n).toString()}};
  assert.notEqual(canonicalPrimary,canonicalRangeFindingBytes(
    rangeResult(otherRangeAssignment,{winnerIds:[(CANDIDATE_RANGE_SIZE+1n).toString(),(CANDIDATE_RANGE_SIZE+2n).toString()]}),
    assignedPrefixWire(otherRangeAssignment)));
  assert.notEqual(canonicalPrimary,findingKey(replayAssignment,{cycled:"4"}));
  assert.notEqual(canonicalPrimary,findingKey(replayAssignment,{winnerIds:["1","3"]}));
  assert.notEqual(canonicalPrimary,findingKey(replayAssignment,{bestScore:"38"}));

  const {app}=await fixture(t);
  const primary=assigned(app,"primary","worker-a");
  const replay=assigned(app,"replay","worker-b");
  await send(app,primary,findingKey(rangeAssignment(primary.jobId,primary.generation),{winnerIds:["1","2"]}));
  await send(app,replay,findingKey(rangeAssignment(replay.jobId,replay.generation),{winnerIds:["2","1"]}));
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.account("worker-a").credit,1);
  assert.equal(app.account("worker-b").credit,1);
});

test("findings from different evaluator builds do not agree; same-build tie-break resolves the pair",async t=>{
  const {app}=await fixture(t);
  const primary=assigned(app,"primary","worker-a");
  const replay=assigned(app,"replay","worker-b");
  await send(app,primary,findingKey(rangeAssignment(primary.jobId,primary.generation,"build-8")));
  await send(app,replay,findingKey(rangeAssignment(replay.jobId,replay.generation,"build-9")));
  assert.equal(by(app,"tie_break").state,"queued");
  const tie=assigned(app,"tie_break","worker-c");
  await send(app,tie,findingKey(rangeAssignment(tie.jobId,tie.generation,"build-8")));
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.account("worker-a").credit,1);
  assert.equal(app.account("worker-c").credit,1);
  assert.equal(app.account("worker-b").credit,0);
});

test("an accepted trusted result cannot create a new replay or tie-break job",async t=>{
  const {app}=await fixture(t);
  const primary=assigned(app,"primary","trusted");
  await send(app,primary,"trusted-finding");
  assert.equal(app.range("range").state,"accepted");
  assert.throws(()=>assigned(app,"replay","worker-a"),/does not accept/);
  assert.throws(()=>assigned(app,"tie_break","worker-b"),/does not accept/);
  assert.deepEqual(app.jobs("range").map(job=>job.role),["primary"]);
});

test("a replay and tie-break agreement is accepted with the primary as the outlier",async t=>{
  const {app}=await fixture(t);
  const primary=assigned(app,"primary","worker-a");
  const replay=assigned(app,"replay","worker-b");
  await send(app,primary,"A");
  await send(app,replay,"B");
  const tie=assigned(app,"tie_break","worker-c");
  await send(app,tie,"B");
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.account("worker-a").credit,0);
  assert.equal(app.account("worker-b").credit,1);
  assert.equal(app.account("worker-c").credit,1);
  assert.equal(app.account("worker-a").reliability,-5);
  assert.equal(app.account("worker-b").reliability,7);
  assert.equal(app.account("worker-c").reliability,7);
});

test("matching primary and replay results accept before any third equal result can be assigned",async t=>{
  const {app}=await fixture(t);
  const primary=assigned(app,"primary","worker-a");
  const replay=assigned(app,"replay","worker-b");
  await send(app,primary,"same");
  await send(app,replay,"same");
  assert.equal(app.range("range").state,"accepted");
  assert.equal(app.account("worker-a").reliability,6);
  assert.equal(app.account("worker-b").reliability,6);
  assert.throws(()=>assigned(app,"tie_break","worker-c"),/does not accept/);
  assert.equal(app.jobs("range").length,2);
});

test("admin rejects missing, invalid, and cross-range selections without changing review",async t=>{
  const {app}=await fixture(t);
  app.createRange("other-range");
  const primary=assigned(app,"primary","worker-a");
  const replay=assigned(app,"replay","worker-b");
  await send(app,primary,"A");
  await send(app,replay,"B");
  const tie=assigned(app,"tie_break","worker-c");
  await send(app,tie,"C");
  assert.equal(app.range("range").reason,"indecisive");
  assert.throws(()=>app.adminSelect("range","missing-job"),/job does not exist/);
  assert.throws(()=>app.adminSelect("other-range",tie.jobId),/passing result for this range/);
  app.createRange("invalid-review");
  const invalidPrimary=app.assign("invalid-review","primary","trusted",20);
  await send(app,invalidPrimary,"invalid",false);
  assert.equal(app.range("invalid-review").state,"needs_review");
  assert.throws(()=>app.adminSelect("invalid-review",invalidPrimary.jobId),/passing result/);
  assert.equal(app.account("worker-a").credit,0);
  assert.equal(app.account("worker-b").credit,0);
  assert.equal(app.account("worker-c").credit,0);
  assert.equal(app.range("range").reason,"indecisive");
  assert.equal(app.range("invalid-review").reason,"trusted_result_invalid");
});

test("reject-all after an indecisive tie-break preserves evidence and expiry history then queues a fresh primary",async t=>{
  const {app,now}=await fixture(t);
  let expiredPrimary=assigned(app,"primary","worker-a",2);
  now.value=expiredPrimary.expiresAt; app.expire(expiredPrimary.jobId,expiredPrimary.generation);
  const primary=assigned(app,"primary","worker-b");
  const replay=assigned(app,"replay","worker-c");
  await send(app,primary,"A");
  await send(app,replay,"B");
  const tie=assigned(app,"tie_break","worker-d");
  await send(app,tie,"C");
  assert.equal(app.range("range").reason,"indecisive");
  assert.equal(app.account("worker-b").credit,0);
  assert.equal(app.account("worker-c").credit,0);
  assert.equal(app.account("worker-d").credit,0);
  const priorJobs=app.jobs("range");
  assert.equal(app.cleanup("range",true),0);
  app.adminRejectAllAndRestart("range");
  assert.equal(app.range("range").cycle,2);
  assert.equal(app.range("range").state,"primary_available");
  assert.equal(app.range("range").expiries,0);
  assert.deepEqual(app.cycleHistory("range").map(({cycle,expiries,decision})=>({cycle,expiries,decision})),[
    {cycle:1,expiries:1,decision:"rejected_all_restart"},
  ]);
  for(const prior of priorJobs){
    const preserved=app.job(prior.jobId);
    assert.equal(preserved.finding,prior.finding);
    assert.equal(preserved.valid,true);
    assert.equal(preserved.state,"rejected");
    assert.equal(app.rawPresent(prior.jobId),true);
  }
  const next=assigned(app,"primary","worker-a");
  assert.notEqual(next.jobId,primary.jobId);
  assert.equal(next.state,"assigned");
});

test("duplicate expiry, submission, adjudication and cleanup calls do not repeat effects",async t=>{
  const {app,now,dbPath}=await fixture(t);
  const first=assigned(app,"primary","trusted",2);
  now.value=first.expiresAt;
  app.expire(first.jobId,first.generation);
  assert.throws(()=>app.expire(first.jobId,first.generation),/not expired or generation is stale/);
  assert.equal(app.range("range").expiries,1);
  const replacement=assigned(app,"primary","trusted");
  await send(app,replacement,"valid");
  assert.equal((await send(app,replacement,"valid")).state,"accepted");
  assert.throws(()=>send(app,replacement,"conflicting-valid"),/different submission/);
  app.adminSelect("range",replacement.jobId);
  app.adminSelect("range",replacement.jobId);
  assert.equal(app.account("trusted").credit,1);
  assert.equal(app.account("trusted").reliability,6);
  assert.equal(app.cleanup("range",true),1);
  assert.equal(app.cleanup("range",true),0);
  const events=inspectValidationEvents(dbPath);
  assert.equal(events.filter(event=>event.reason==="fully_validated_job").length,1);
  assert.equal(new Set(events.map(event=>event.event_key)).size,events.length);
});

test("reliability and negative-outcome event records are unique and carry the exact deltas",async t=>{
  const {app,dbPath}=await fixture(t);

  const invalid=assigned(app,"primary","trusted");
  await send(app,invalid,"invalid",false);
  assert.equal((await send(app,invalid,"invalid",false)).state,"failed");

  app.createRange("trusted-override");
  const primary=app.assign("trusted-override","primary","worker-a",20);
  const replay=app.assign("trusted-override","replay","trusted",20);
  await send(app,primary,"untrusted-finding");
  await send(app,replay,"trusted-finding");
  assert.equal((await send(app,primary,"untrusted-finding")).state,"rejected");

  app.createRange("majority");
  const majorityPrimary=app.assign("majority","primary","worker-b",20);
  const majorityReplay=app.assign("majority","replay","worker-c",20);
  await send(app,majorityPrimary,"A");
  await send(app,majorityReplay,"B");
  const tie=app.assign("majority","tie_break","worker-d",20);
  await send(app,tie,"A");
  assert.equal((await send(app,tie,"A")).state,"accepted");

  const events=inspectValidationEvents(dbPath);
  const keys=events.map(event=>event.event_key);
  assert.equal(new Set(keys).size,keys.length);
  assert.deepEqual(events.filter(event=>event.reason==="individually_invalid").map(({account_id,delta,policy_version})=>({account_id,delta,policy_version})),[
    {account_id:"trusted",delta:-1,policy_version:"credit-reliability-v1"},
  ]);
  assert.equal(events.filter(event=>event.reason==="trusted_override_discrepancy").length,1);
  assert.deepEqual(events.filter(event=>event.reason==="trusted_override_discrepancy").map(({account_id,delta,policy_version})=>({account_id,delta,policy_version})),[
    {account_id:"worker-a",delta:0,policy_version:"negative-outcome-v1"},
  ]);
  assert.equal(events.filter(event=>event.reason==="fully_validated_job").length,3);
  assert.equal(events.filter(event=>event.reason==="three_way_agreement").length,2);
  assert.equal(events.filter(event=>event.reason==="three_way_outlier").length,1);
  assert.deepEqual(events.filter(event=>event.reason==="three_way_outlier").map(({account_id,delta})=>({account_id,delta})),[
    {account_id:"worker-c",delta:-10},
  ]);
});

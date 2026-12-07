import { DeleteItemCommand, GetItemCommand, PutItemCommand, ScanCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { createHash, randomUUID } from "node:crypto";
import type { ContributionEvidence, ContributionIdentity, ContributionSnapshot, ContributionStore, PublicContributionRow, SnapshotOptions } from "../../shared/contribution.ts";
import { CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS, integerAmount, validateEvidence, validateIdentity } from "../../shared/contribution.ts";

export interface DynamoContributionTables { ledger: string; aliases: string; identityLinks: string; suppressed: string; snapshots: string; snapshotBuild: string; }
export interface DynamoContributionStoreOptions { client: { send(command: unknown): Promise<any> }; tables: DynamoContributionTables; }
type Item = Record<string, { S?: string; N?: string; BOOL?: boolean; NULL?: boolean; L?: any[] }>;
const s = (value:string) => ({S:value}); const n = (value:number) => ({N:String(value)});
const str = (item:Item|undefined, key:string) => item?.[key]?.S;
const conflict = (error:unknown) => ["TransactionCanceledException","ConditionalCheckFailedException","TransactionConflictException"].includes(String((error as any)?.name ?? ""));
const DYNAMO_SNAPSHOT_REFRESH_MAX_RECORDS = 500;

/** DynamoDB adapter. Ledger and source-event reservations are atomically written together. */
export class DynamoContributionStore implements ContributionStore {
  readonly #client:DynamoContributionStoreOptions["client"]; readonly #tables:DynamoContributionTables;
  constructor(options:DynamoContributionStoreOptions) {
    if (new Set(Object.values(options.tables)).size !== 6) throw new RangeError("contribution tables must be distinct");
    this.#client=options.client; this.#tables=options.tables;
  }
  async recordPending(e:ContributionEvidence):Promise<"recorded"|"already-recorded"> {
    validateEvidence(e); const key=identityKey(e.contributor); const item=evidenceItem(e,key);
    item.eventKey=s(eventKey("pending",e.eventId)); item.state=s("pending");
    try { await this.#client.send(new PutItemCommand({TableName:this.#tables.ledger,Item:item,ConditionExpression:"attribute_not_exists(eventKey)"})); return "recorded"; }
    catch(error) { if (!conflict(error)) throw error; const prior=await this.#get(this.#tables.ledger,eventKey("pending",e.eventId));
      if (prior && equivalent(prior,e,key)) return "already-recorded";
      const awarded=await this.#get(this.#tables.ledger,eventKey("source",e.eventId));
      if (awarded) { const award=await this.#get(this.#tables.ledger,eventKey("ledger",str(awarded,"ledgerEventId")!));
        if (award && equivalent(award,e,key)) return "already-recorded"; }
      throw new RangeError("pending contribution event ID conflicts with prior evidence",{cause:error}); }
  }
  async award(e:ContributionEvidence,ledgerEventId:string,acceptedPolicyVersion:string):Promise<"awarded"|"already-awarded"> {
    validateEvidence(e); if (!e.assignedWeightVersion || e.assignedAmount===null || e.assurancePolicyVersion!==acceptedPolicyVersion || !e.assuranceEvidenceRefs.length)
      throw new RangeError("award requires preassigned integer weight and accepted assurance evidence");
    integerAmount(e.assignedAmount,true); const key=identityKey(e.contributor); const source=eventKey("source",e.eventId); const ledger=eventKey("ledger",ledgerEventId);
    const pending=await this.#get(this.#tables.ledger,eventKey("pending",e.eventId));
    if(pending&&!equivalent(pending,e,key))throw new RangeError("award evidence conflicts with previously recorded pending work");
    const sourceItem={eventKey:s(source),state:s("source-reservation"),ledgerEventId:s(ledgerEventId),identityKey:s(key),category:s(e.category),amount:s(e.assignedAmount),creditUnitId:s(e.creditUnitId)};
    const creditSlot=eventKey("credit",e.creditUnitId);
    const awardItem={...evidenceItem(e,key),eventKey:s(ledger),state:s("awarded"),ledgerEventId:s(ledgerEventId),sourceEventId:s(e.eventId),amount:s(e.assignedAmount),policyVersion:s(acceptedPolicyVersion)};
    try { await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {Put:{TableName:this.#tables.ledger,Item:sourceItem,ConditionExpression:"attribute_not_exists(eventKey)"}},
      {Put:{TableName:this.#tables.ledger,Item:{eventKey:s(creditSlot),state:s("credit-reservation"),ledgerEventId:s(ledgerEventId),sourceEventId:s(e.eventId),creditUnitId:s(e.creditUnitId)},ConditionExpression:"attribute_not_exists(eventKey)"}},
      {Put:{TableName:this.#tables.ledger,Item:awardItem,ConditionExpression:"attribute_not_exists(eventKey)"}},
      {Delete:{TableName:this.#tables.ledger,Key:{eventKey:s(eventKey("pending",e.eventId))}}},
    ]})); return "awarded"; }
    catch(error) { if (!conflict(error)) throw error; const prior=await this.#get(this.#tables.ledger,source);
      const award=prior?await this.#get(this.#tables.ledger,eventKey("ledger",ledgerEventId)):undefined;
      const slot=await this.#get(this.#tables.ledger,creditSlot);
      if (prior && slot && award && str(prior,"ledgerEventId")===ledgerEventId && str(prior,"identityKey")===key && str(prior,"amount")===e.assignedAmount && str(prior,"category")===e.category && str(slot,"ledgerEventId")===ledgerEventId && equivalent(award,e,key)) return "already-awarded";
      throw new RangeError("ledger event ID or source event ID conflicts with prior award",{cause:error}); }
  }
  async adjust(input:{ledgerEventId:string;sourceEventId:string;adjustmentOf:string;contributor:ContributionIdentity;category:"search"|"validation";amount:string;occurredAtMs:number;evidenceRefs:string[]}):Promise<"recorded"|"already-recorded"> {
    validateIdentity(input.contributor); integerAmount(input.amount); const key=identityKey(input.contributor); const source=eventKey("source",input.sourceEventId); const ledger=eventKey("ledger",input.ledgerEventId);
    const target=await this.#get(this.#tables.ledger,eventKey("ledger",input.adjustmentOf));
    if (!target || str(target,"identityKey")!==key || str(target,"category")!==input.category) throw new RangeError("adjustment target missing or contributor/category mismatch");
    const base={eventKey:s(ledger),state:s("adjustment"),ledgerEventId:s(input.ledgerEventId),sourceEventId:s(input.sourceEventId),adjustmentOf:s(input.adjustmentOf),identityKey:s(key),identityKind:s(input.contributor.kind),category:s(input.category),amount:s(input.amount),occurredAtMs:n(input.occurredAtMs),weightVersion:s(str(target,"weightVersion")??""),policyVersion:s(str(target,"policyVersion")??""),evidenceRefsJson:s(JSON.stringify(input.evidenceRefs))};
    try { await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {Put:{TableName:this.#tables.ledger,Item:{eventKey:s(source),state:s("source-reservation"),ledgerEventId:s(input.ledgerEventId),identityKey:s(key),category:s(input.category),amount:s(input.amount)},ConditionExpression:"attribute_not_exists(eventKey)"}},
      {Put:{TableName:this.#tables.ledger,Item:base,ConditionExpression:"attribute_not_exists(eventKey)"}},
    ]})); return "recorded"; }
    catch(error) { if (!conflict(error)) throw error; const prior=await this.#get(this.#tables.ledger,source); const existing=await this.#get(this.#tables.ledger,ledger);
      if (prior && existing && str(prior,"ledgerEventId")===input.ledgerEventId && str(prior,"identityKey")===key && str(prior,"category")===input.category &&
          str(prior,"amount")===input.amount && str(existing,"adjustmentOf")===input.adjustmentOf && Number(existing.occurredAtMs?.N)===input.occurredAtMs &&
          str(existing,"identityKey")===key && str(existing,"category")===input.category && str(existing,"evidenceRefsJson")===JSON.stringify(input.evidenceRefs)) return "already-recorded";
      throw new RangeError("adjustment event ID conflicts with prior ledger event",{cause:error}); }
  }
  async linkGuestToAccount(guestId:string,accountId:string):Promise<void> {
    const identity={kind:"guest",guestId} as const; const key=identityKey(identity); const item={identityKey:s(key),identityKind:s("guest"),accountId:s(accountId)};
    try { await this.#client.send(new PutItemCommand({TableName:this.#tables.identityLinks,Item:item,ConditionExpression:"attribute_not_exists(identityKey)"})); }
    catch(error) { if (!conflict(error)) throw error; const prior=(await this.#client.send(new GetItemCommand({TableName:this.#tables.identityLinks,Key:{identityKey:s(key)},ConsistentRead:true}))).Item as Item|undefined; if (str(prior,"accountId")!==accountId) throw new RangeError("guest contribution identity is already linked",{cause:error}); }
  }
  async setAlias(accountId:string,alias:string|null,optedIn:boolean):Promise<void> {
    await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {Update:{TableName:this.#tables.aliases,Key:{accountId:s(accountId)},UpdateExpression:"SET alias=:alias,optedIn=:optedIn,deleted=if_not_exists(deleted,:false)",
        ConditionExpression:"attribute_not_exists(deleted) OR deleted=:false",ExpressionAttributeValues:{":alias":alias?s(alias):{NULL:true},":optedIn":{BOOL:optedIn},":false":{BOOL:false}}}},
      {Update:{TableName:this.#tables.snapshots,Key:{snapshotKey:s("version")},UpdateExpression:"ADD version :one",ExpressionAttributeValues:{":one":n(1)}}},
      {Delete:{TableName:this.#tables.snapshots,Key:{snapshotKey:s("public")}}},
    ]}));
  }
  async suppressContributor(identity:ContributionIdentity):Promise<void> {
    validateIdentity(identity); const key=identityKey(identity);
    const items:any[]=[{Put:{TableName:this.#tables.suppressed,Item:{identityKey:s(key),identityKind:s(identity.kind)}}}];
    if(identity.kind==="account") items.push({Put:{TableName:this.#tables.aliases,Item:{accountId:s(identity.accountId),alias:{NULL:true},optedIn:{BOOL:false},deleted:{BOOL:true}}}});
    items.push({Update:{TableName:this.#tables.snapshots,Key:{snapshotKey:s("version")},UpdateExpression:"ADD version :one",ExpressionAttributeValues:{":one":n(1)}}});
    items.push({Delete:{TableName:this.#tables.snapshots,Key:{snapshotKey:s("public")}}});
    await this.#client.send(new TransactWriteItemsCommand({TransactItems:items}));
  }
  async refreshSnapshot(options:SnapshotOptions):Promise<ContributionSnapshot> {
    let meta=await this.#buildMeta();
    if(!meta) {
      const version=await this.#getKey(this.#tables.snapshots,"snapshotKey","version"); const generation=randomUUID();
      const initial:Item={buildKey:s("meta"),generation:s(generation),phase:s("events"),cursorJson:s(""),nowMs:n(options.nowMs),limitRows:n(options.limit??100),
        topRowsJson:s("[]"),expectedVersion:n(Number(version?.version?.N??0)),expiresAt:n(Math.floor(Date.now()/1000)+86400)};
      try { await this.#client.send(new PutItemCommand({TableName:this.#tables.snapshotBuild,Item:initial,ConditionExpression:"attribute_not_exists(buildKey)"})); meta=initial; }
      catch(error) { if(!conflict(error))throw error; meta=await this.#buildMeta(); }
    }
    if(!meta)return (await this.readSnapshot(options.limit??100))??{refreshedAtMs:0,rows:[]};
    let budget=Math.min(CONTRIBUTION_SNAPSHOT_REFRESH_MAX_EVENTS,DYNAMO_SNAPSHOT_REFRESH_MAX_RECORDS);
    while(budget>0 && meta) {
      const phase=str(meta,"phase")!; const cursor=str(meta,"cursorJson"); const exclusiveStartKey=cursor?JSON.parse(cursor):undefined;
      if(phase==="events") {
        const page=await this.#scanPage(this.#tables.ledger,exclusiveStartKey,Math.min(1000,budget));
        for(const event of (page.Items??[]) as Item[]) if(str(event,"state")==="awarded"||str(event,"state")==="adjustment") await this.#addBuildTotal(meta,event);
        budget-=page.ScannedCount??(page.Items??[]).length;
        meta=await this.#advanceBuild(meta,page.LastEvaluatedKey?"events":"owners",page.LastEvaluatedKey?JSON.stringify(page.LastEvaluatedKey):""); continue;
      }
      if(phase==="owners") {
        const page=await this.#scanBuildPage(meta,"total:",exclusiveStartKey,Math.min(1000,budget));
        for(const total of (page.Items??[]) as Item[]) await this.#addAccountTotal(meta,total);
        budget-=page.ScannedCount??(page.Items??[]).length;
        meta=await this.#advanceBuild(meta,page.LastEvaluatedKey?"owners":"rank",page.LastEvaluatedKey?JSON.stringify(page.LastEvaluatedKey):""); continue;
      }
      const page=await this.#scanBuildPage(meta,"account:",exclusiveStartKey,Math.min(1000,budget));
      const top=JSON.parse(str(meta,"topRowsJson")??"[]") as any[];
      for(const row of (page.Items??[]) as Item[]) {
        if(str(row,"kind")!=="account-total")continue;
        top.push({alias:str(row,"alias"),search:str(row,"search"),validation:str(row,"validation"),recentSearch:str(row,"recentSearch"),recentValidation:str(row,"recentValidation")});
        top.sort(compare); if(top.length>Number(meta.limitRows?.N))top.pop();
      }
      budget-=page.ScannedCount??(page.Items??[]).length;
      meta=await this.#advanceBuild(meta,page.LastEvaluatedKey?"rank":"done",page.LastEvaluatedKey?JSON.stringify(page.LastEvaluatedKey):"",JSON.stringify(top));
      if(str(meta,"phase")==="done") { await this.#publishSnapshot(meta); meta=undefined; }
    }
    return (await this.readSnapshot(options.limit??100))??{refreshedAtMs:0,rows:[]};
  }
  async readSnapshot(limit=100):Promise<ContributionSnapshot|undefined> { const item=(await this.#client.send(new GetItemCommand({TableName:this.#tables.snapshots,Key:{snapshotKey:s("public")},ConsistentRead:true}))).Item as Item|undefined; if(!item)return undefined;
    const rows=(JSON.parse(str(item,"rowsJson")!) as PublicContributionRow[]).slice(0,limit).map((r,i)=>({...r,rank:i+1})); return {refreshedAtMs:Number(item.refreshedAtMs?.N),rows}; }
  async #get(tableName:string,eventKey:string):Promise<Item|undefined>{return this.#getKey(tableName,"eventKey",eventKey);}
  async #getKey(tableName:string,keyName:string,key:string):Promise<Item|undefined>{return (await this.#client.send(new GetItemCommand({TableName:tableName,Key:{[keyName]:s(key)},ConsistentRead:true}))).Item as Item|undefined;}
  async #scanPage(tableName:string,cursor:any,limit:number):Promise<any>{return this.#client.send(new ScanCommand({TableName:tableName,Limit:limit,...(cursor?{ExclusiveStartKey:cursor}:{})}));}
  async #scanBuildPage(meta:Item,prefix:string,cursor:any,limit:number):Promise<any>{return this.#client.send(new ScanCommand({TableName:this.#tables.snapshotBuild,Limit:limit,
    FilterExpression:"generation=:generation AND begins_with(buildKey,:prefix)",ExpressionAttributeValues:{":generation":s(str(meta,"generation")!),":prefix":s(`data:${str(meta,"generation")}:${prefix}`)},...(cursor?{ExclusiveStartKey:cursor}:{})}));}
  async #buildMeta():Promise<Item|undefined>{return (await this.#client.send(new GetItemCommand({TableName:this.#tables.snapshotBuild,Key:{buildKey:s("meta")},ConsistentRead:true}))).Item as Item|undefined;}
  async #advanceBuild(meta:Item,phase:string,cursorJson:string,topRowsJson?:string):Promise<Item>{
    const next={...meta,phase:s(phase),cursorJson:s(cursorJson),...(topRowsJson!==undefined?{topRowsJson:s(topRowsJson)}:{})};
    try { await this.#client.send(new PutItemCommand({TableName:this.#tables.snapshotBuild,Item:next,ConditionExpression:"generation=:generation AND phase=:oldPhase AND cursorJson=:oldCursor",
      ExpressionAttributeValues:{":generation":s(str(meta,"generation")!),":oldPhase":s(str(meta,"phase")!),":oldCursor":s(str(meta,"cursorJson")??"")}})); return next; }
    catch(error) { if(!conflict(error))throw error; return (await this.#buildMeta())??next; }
  }
  async #addBuildTotal(meta:Item,event:Item):Promise<void>{
    const key=str(event,"identityKey")!;const buildKey=`data:${str(meta,"generation")}:total:${digest(key)}`;
    const markerKey=`data:${str(meta,"generation")}:event-done:${digest(key+":"+str(event,"sourceEventId"))}`;
    if(await this.#getKey(this.#tables.snapshotBuild,"buildKey",markerKey))return;
    const prior=(await this.#client.send(new GetItemCommand({TableName:this.#tables.snapshotBuild,Key:{buildKey:s(buildKey)},ConsistentRead:true}))).Item as Item|undefined;
    const cutoff=Number(meta.nowMs?.N)-30*86400000;const amount=BigInt(str(event,"amount")!);const category=str(event,"category");
    const values={search:BigInt(str(prior,"search")??"0"),validation:BigInt(str(prior,"validation")??"0"),recentSearch:BigInt(str(prior,"recentSearch")??"0"),recentValidation:BigInt(str(prior,"recentValidation")??"0")};
    if(category==="search"){values.search+=amount;if(Number(event.occurredAtMs?.N)>=cutoff)values.recentSearch+=amount;}
    else{values.validation+=amount;if(Number(event.occurredAtMs?.N)>=cutoff)values.recentValidation+=amount;}
    try { await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {Put:{TableName:this.#tables.snapshotBuild,Item:{buildKey:s(markerKey),generation:s(str(meta,"generation")!),kind:s("event-done"),expiresAt:meta.expiresAt},ConditionExpression:"attribute_not_exists(buildKey)"}},
      {Put:{TableName:this.#tables.snapshotBuild,Item:{buildKey:s(buildKey),generation:s(str(meta,"generation")!),kind:s("identity-total"),identityKey:s(key),identityKind:s(str(event,"identityKind")!),
        search:s(values.search.toString()),validation:s(values.validation.toString()),recentSearch:s(values.recentSearch.toString()),recentValidation:s(values.recentValidation.toString()),expiresAt:meta.expiresAt}}},
    ]})); } catch(error) { if(!conflict(error))throw error; }
  }
  async #addAccountTotal(meta:Item,total:Item):Promise<void>{
    const identity=str(total,"identityKey")!;const ownerMarker=`data:${str(meta,"generation")}:owner-done:${digest(identity)}`;
    if(await this.#getKey(this.#tables.snapshotBuild,"buildKey",ownerMarker))return;
    const suppressed=(await this.#client.send(new GetItemCommand({TableName:this.#tables.suppressed,Key:{identityKey:s(identity)},ConsistentRead:true}))).Item;
    if(suppressed)return;
    const accountId=(await this.#client.send(new GetItemCommand({TableName:this.#tables.identityLinks,Key:{identityKey:s(identity)},ConsistentRead:true}))).Item?.accountId?.S??(str(total,"identityKind")==="account"?identity.slice(8):undefined);
    if(!accountId)return;
    if((await this.#client.send(new GetItemCommand({TableName:this.#tables.suppressed,Key:{identityKey:s(`account:${accountId}`)},ConsistentRead:true}))).Item)return;
    const aliasRow=(await this.#client.send(new GetItemCommand({TableName:this.#tables.aliases,Key:{accountId:s(accountId)},ConsistentRead:true}))).Item as Item|undefined;
    const alias=str(aliasRow,"alias");if(!alias||!aliasRow?.optedIn?.BOOL||aliasRow.deleted?.BOOL)return;
    const buildKey=`data:${str(meta,"generation")}:account:${digest(accountId)}`;
    const prior=(await this.#client.send(new GetItemCommand({TableName:this.#tables.snapshotBuild,Key:{buildKey:s(buildKey)},ConsistentRead:true}))).Item as Item|undefined;
    const vals={search:BigInt(str(prior,"search")??"0")+BigInt(str(total,"search")!),validation:BigInt(str(prior,"validation")??"0")+BigInt(str(total,"validation")!),
      recentSearch:BigInt(str(prior,"recentSearch")??"0")+BigInt(str(total,"recentSearch")!),recentValidation:BigInt(str(prior,"recentValidation")??"0")+BigInt(str(total,"recentValidation")!)};
    try { await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {Put:{TableName:this.#tables.snapshotBuild,Item:{buildKey:s(ownerMarker),generation:s(str(meta,"generation")!),kind:s("owner-done"),expiresAt:meta.expiresAt},ConditionExpression:"attribute_not_exists(buildKey)"}},
      {Put:{TableName:this.#tables.snapshotBuild,Item:{buildKey:s(buildKey),generation:s(str(meta,"generation")!),kind:s("account-total"),accountId:s(accountId),alias:s(alias),
        search:s(vals.search.toString()),validation:s(vals.validation.toString()),recentSearch:s(vals.recentSearch.toString()),recentValidation:s(vals.recentValidation.toString()),expiresAt:meta.expiresAt}}},
    ]})); } catch(error) { if(!conflict(error))throw error; }
  }
  async #publishSnapshot(meta:Item):Promise<void>{
    const version=Number(meta.expectedVersion?.N??0);const rows=(JSON.parse(str(meta,"topRowsJson")??"[]") as any[]).map((r,i)=>({rank:i+1,alias:r.alias,lifetime:values(BigInt(r.search),BigInt(r.validation)),last30Days:values(BigInt(r.recentSearch),BigInt(r.recentValidation))}));
    const condition=version===0?"attribute_not_exists(version)":"version=:version";
    try { await this.#client.send(new TransactWriteItemsCommand({TransactItems:[
      {ConditionCheck:{TableName:this.#tables.snapshots,Key:{snapshotKey:s("version")},ConditionExpression:condition,...(version?{ExpressionAttributeValues:{":version":n(version)}}:{})}},
      {Put:{TableName:this.#tables.snapshots,Item:{snapshotKey:s("public"),refreshedAtMs:meta.nowMs,rowsJson:s(JSON.stringify(rows))}}},
      {Delete:{TableName:this.#tables.snapshotBuild,Key:{buildKey:s("meta")},ConditionExpression:"generation=:generation",ExpressionAttributeValues:{":generation":s(str(meta,"generation")!)}}},
    ]})); }
    catch(error) { if(!conflict(error))throw error;
      try { await this.#client.send(new DeleteItemCommand({TableName:this.#tables.snapshotBuild,Key:{buildKey:s("meta")},ConditionExpression:"generation=:generation",ExpressionAttributeValues:{":generation":s(str(meta,"generation")!)}})); }
      catch(deleteError) { if(!conflict(deleteError))throw deleteError; }
    }
  }
}
function identityKey(i:ContributionIdentity):string{return `${i.kind}:${i.kind==="guest"?i.guestId:i.accountId}`;}
function digest(value:string):string{return createHash("sha256").update(value).digest("hex");}
function eventKey(kind:string,id:string):string{return `${kind}:${digest(id)}`;}
function evidenceItem(e:ContributionEvidence,key:string):Item{return {sourceEventId:s(e.eventId),creditUnitId:s(e.creditUnitId),jobId:s(e.jobId),executionId:s(e.executionId),identityKey:s(key),identityKind:s(e.contributor.kind),category:s(e.category),occurredAtMs:n(e.occurredAtMs),weightVersion:e.assignedWeightVersion?s(e.assignedWeightVersion):{NULL:true},assignedAmount:e.assignedAmount?s(e.assignedAmount):{NULL:true},policyVersion:e.assurancePolicyVersion?s(e.assurancePolicyVersion):{NULL:true},evidenceRefsJson:s(JSON.stringify(e.assuranceEvidenceRefs))};}
function equivalent(item:Item,e:ContributionEvidence,key:string):boolean{return str(item,"creditUnitId")===e.creditUnitId&&str(item,"jobId")===e.jobId&&str(item,"executionId")===e.executionId&&str(item,"identityKey")===key&&str(item,"category")===e.category&&Number(item.occurredAtMs?.N)===e.occurredAtMs&&str(item,"weightVersion")===(e.assignedWeightVersion??undefined)&&str(item,"assignedAmount")===(e.assignedAmount??undefined)&&str(item,"policyVersion")===(e.assurancePolicyVersion??undefined)&&str(item,"evidenceRefsJson")===JSON.stringify(e.assuranceEvidenceRefs);}
function values(s:bigint,v:bigint){return {search:s.toString(),validation:v.toString(),total:(s+v).toString()};}
function compare(a:any,b:any):number {const aa=BigInt(a.search)+BigInt(a.validation),bb=BigInt(b.search)+BigInt(b.validation);return aa>bb?-1:aa<bb?1:a.alias.localeCompare(b.alias,"en",{sensitivity:"base"});}

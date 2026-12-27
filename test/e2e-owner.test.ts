// Isolated HTTP contract tests. These never constitute a live acceptance run.
import assert from "node:assert/strict";
import test from "node:test";
import {standConfig, connectStandObject} from "../scripts/e2e-owner.mjs";
const env = {TOKENPLAN_PROXY_URL:"http://user:dummy@192.0.2.1:8081", TOKENPLAN_GO_SCOPE:"test", TOKENPLAN_GO_PRICE_USD:"10"};
const cfg = standConfig(env);
test("stand has no fallback exit or nonlocal admin origin", () => {
  for (const raw of ["", "http://localhost:3128", "http://tp-e2e-proxy:3128", "http://127.0.0.1:3000", "http://192.0.2.1:8000/path"]) {
    assert.throws(() => standConfig({...env, TOKENPLAN_PROXY_URL:raw}));
  }
  assert.throws(() => standConfig({...env, CI:"1"}));
  assert.throws(() => standConfig({...env, TOKENPLAN_STAND_URL:"https://other.invalid"}));
  assert.equal(cfg.masked,"http://192.0.2.1:8081");
});
const ok = (data:unknown) => ({status:200,json:{success:true,data}});
for (const stage of ["registration","probe","foreign","unknown"]) {
  test("no Go key loaded after "+stage+" failure", async () => {
    let reads=0;
    const request = async (path:string, {method}:any) => {
      if (path.endsWith("/probe")) return ok({probe:{ok:false}});
      assert.equal(path,"/api/owner/proxies");
      if (method==="POST") return ok({results:[{status:"invalid"}]});
      if (stage==="registration") return ok([]);
      return ok([{id:stage==="unknown"?0:12,url:cfg.masked,assigned_object:stage==="foreign"?"another":""}]);
    };
    await assert.rejects(() => connectStandObject(cfg,request,()=>{reads++;return "dummy";}));
    assert.equal(reads,0);
  });
}
for (const kind of ["new","existing","missing link","closed","stale"]) {
  test("owner API and readback: "+kind, async () => {
    let created=false;
    const path="/api/owner/pool-objects";
    const name="codex-e2e";
    const request=async (url:string,{method,body}:any)=>{
      if(url==="/api/owner/proxies")return ok([{id:21,url:cfg.masked,alive:true,assigned_object:(created&&kind!=="missing link")||kind==="existing"?name:""}]);
      if(url.endsWith("/probe"))return ok({probe:{ok:true}});
      if(method==="GET"&&url===path)return ok(kind==="existing"?[{name}]:[]);
      if(method==="GET"&&url===path+"/"+name)return ok({name,enabled:true,has_key:true,go_profile:true,proxy_ids:[21],pool:{model:"deepseek-flash"},subscription:{allowance_scope_id:"test"},updated_at:123,base_url:"https://opencode.ai/zen/go",limiting_window:kind==="closed"?"week":null,provider_usage:{windows:["5h","week","month"].map(name=>({name,percent:4,freshness:kind==="stale"?"stale":"fresh"}))}});
      assert.equal(url,kind==="existing"?path+"/"+name:path);
      assert.equal(method,kind==="existing"?"PUT":"POST");
      assert.deepEqual(body.proxy_ids,[21]);
      assert.equal(body.key,"dummy");
      assert.equal(body.go_profile.allowance_scope_id,"test");
      assert.equal(body.updated_at,kind==="existing"?123:undefined);
      assert.equal("proxies" in body || "channel" in body,false);
      created=true;
      return ok({});
    };
    const f=()=>connectStandObject(cfg,request,()=>"dummy");
    if(["new","existing"].includes(kind)) assert.equal((await f()).proxyId,21);
    else await assert.rejects(f);
    assert.ok(created);
  });
}

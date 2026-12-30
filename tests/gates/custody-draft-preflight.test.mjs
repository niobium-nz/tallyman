import {test} from 'node:test';
import assert from 'node:assert/strict';
import {requireCustodyDraftAbsent} from '../../scripts/gates/custody-draft-preflight.mjs';
const api='https://api.github.com/repos/niobium-nz/tallyman.evidence',scope='cohort-'+'a'.repeat(32),tag='tallyman-evidence-v1-'+scope;
const identity={repositoryId:61,ownerId:62},repo={id:61,owner:{id:62,login:'niobium-nz',type:'User'},name:'tallyman.evidence',full_name:'niobium-nz/tallyman.evidence',private:true,visibility:'private',default_branch:'main',fork:false,archived:false,disabled:false};
function fixture({releases=[],ref=404,repository=repo,paged=false}={}){
 const calls=[];
 const fetcher=async(url,options)=>{
   calls.push(url);assert.equal(options.method,'GET');assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');assert.equal(options.headers.Authorization,'Bearer fictional');
   if(url===api)return Response.json(repository);
   if(url===api+'/releases?per_page=100')return Response.json(releases,{headers:paged?{link:'fictional next'}:{}});
   if(url===api+'/git/ref/tags/'+tag)return new Response(null,{status:ref});
   assert.fail('unexpected private endpoint');
 };
 return {calls,run:()=>requireCustodyDraftAbsent({scope,token:'fictional',fetcher,expectedIdentity:identity})};
}
test('exact independent scoped draft+tag absence uses read-only canonical API',async()=>{
 const f=fixture();assert.equal(await f.run(),true);assert.equal(f.calls.filter(x=>x===api).length,3);
});
for(const opts of [{releases:[{id:1,tag_name:tag}]},{ref:200},{ref:403},{paged:true},{repository:{...repo,id:99}}]){
 test('preflight rejects pre-existing or unverified private draft/tag/identity',async()=>{const f=fixture(opts);await assert.rejects(f.run());});
}

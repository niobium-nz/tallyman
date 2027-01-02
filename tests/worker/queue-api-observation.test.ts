import {afterEach,expect,it,vi} from 'vitest';
import worker from '../../src/worker';
import type {Env,JobMessage} from '../../src/worker/env';
import {SqliteD1} from '../db/sqlite-d1';
const opened:SqliteD1[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const d of opened.splice(0))d.sqlite.close();});
function fixture(){
 const db=new SqliteD1();opened.push(db);
 const env={DB:db.asD1(),ENVIRONMENT:'staging',PROVIDER_MODE:'fixture',LOCAL_IDENTITY:'false',SCANS_ENABLED:'false',APPLICATION_VERSION:'fictional-private',ACCESS_ISSUER:'https://fixture.cloudflareaccess.com',ACCESS_AUDIENCE:'fixture'} as unknown as Env;
 const msg=()=>({body:{version:1,jobId:'fictional-job',scanId:'fictional-scan'},ack:vi.fn(),retry:vi.fn()});
 const log=vi.spyOn(console,'log').mockImplementation(()=>{});
 const batch=(...messages:ReturnType<typeof msg>[])=>({messages}) as unknown as MessageBatch<JobMessage>;
 const rows=()=>log.mock.calls.map(c=>JSON.parse(String(c[0])));
 return {env,msg,batch,rows,log};
}
it('staging invalid first delivery and extra retry count independently, preserve call order and existing workload event',async()=>{
 const f=fixture(),a=f.msg(),b=f.msg(),trace:string[]=[];
 a.body.version=9;a.ack.mockImplementation(()=>{trace.push('ack-first');});b.retry.mockImplementation(()=>{trace.push('retry-extra');});
 await worker.queue(f.batch(a,b),f.env);expect(trace).toEqual(['retry-extra','ack-first']);expect(b.retry).toHaveBeenCalledWith({delaySeconds:60});
 const rows=f.rows();expect(rows).toHaveLength(2);expect(rows[0]).toMatchObject({event:'tallyman_queue_workload',reason:'invalid_message'});
 expect(rows[1]).toMatchObject({event:'tallyman_queue_api_observation',handler:'queue',handlerResult:'returned',receivedMessages:2,
  ackAttempted:1,ackReturned:1,ackWithoutReturn:0,retryAttempted:1,retryReturned:1,retryWithoutReturn:0,sendBatchAttempted:0,sendMessagesAttempted:0,remoteReceipt:'not_observed'});
 expect(JSON.stringify(rows[1])).not.toMatch(/fictional|jobId|scanId|publicationId|token/);
});
it('failed aggregate accounting emits only a categorical incomplete workload outcome, with actual ack/retry call observations',async()=>{
 const f=fixture(),prepare=f.env.DB.prepare.bind(f.env.DB);
 vi.spyOn(f.env.DB,'prepare').mockImplementation(sql=>{
  if(sql.includes("'queue_unreserved_delivery','queue-accounting'"))throw Error('fictional-private-accounting-error');return prepare(sql);
 });
 const a=f.msg(),b=f.msg();a.body.version=9;
 await worker.queue(f.batch(a,b),f.env);
 expect(a.ack).toHaveBeenCalledOnce();expect(a.retry).not.toHaveBeenCalled();expect(b.retry).toHaveBeenCalledWith({delaySeconds:60});
 expect(f.rows()[0]).toMatchObject({event:'tallyman_queue_workload',completed:false,reason:'extra_batch_accounting_unconfirmed',providerCalls:0});
 expect(f.rows()[1]).toMatchObject({ackAttempted:1,ackReturned:1,retryAttempted:1,retryReturned:1});
 const c=f.msg();c.body.version=9;await worker.queue(f.batch(c),f.env);
 expect(c.ack).toHaveBeenCalledOnce();expect(c.retry).not.toHaveBeenCalled();
 expect(f.rows()[2]).toMatchObject({completed:false,reason:'invalid_message_accounting_unconfirmed',providerCalls:0});
 expect(JSON.stringify(f.rows())).not.toContain('fictional-private-accounting-error');
});
it('unconfirmed normal reservation acknowledgement reports categorical bounded retry, not a new exceptional debit',async()=>{
 const f=fixture(),prepare=f.env.DB.prepare.bind(f.env.DB);let extra=0;
 vi.spyOn(f.env.DB,'prepare').mockImplementation(sql=>{
  if(sql.includes("'queue_unreserved_delivery','queue-accounting'"))extra++;
  if(sql.includes("SELECT ?,'queue_delivery',"))throw Error('fictional-private-normal-error');return prepare(sql);
 });
 const a=f.msg();await worker.queue(f.batch(a),f.env);
 expect(a.retry).toHaveBeenCalledWith({delaySeconds:120});expect(a.ack).not.toHaveBeenCalled();expect(extra).toBe(0);
 expect(f.rows()[0]).toMatchObject({completed:false,reason:'delivery_reservation_unconfirmed',providerCalls:0});
 expect(JSON.stringify(f.rows())).not.toContain('fictional-private-normal-error');
});
it('recovery locked branch acknowledges all messages and never invokes send or retry',async()=>{
 const f=fixture(),a=f.msg(),b=f.msg();
 await worker.queue(f.batch(a,b),{...f.env,RECOVERY_LOCK:'fictional-lock'});
 expect(a.ack).toHaveBeenCalledOnce();expect(b.ack).toHaveBeenCalledOnce();expect(a.retry).not.toHaveBeenCalled();expect(b.retry).not.toHaveBeenCalled();
 expect(f.rows()[1]).toMatchObject({handlerResult:'returned',receivedMessages:2,ackAttempted:2,ackReturned:2,retryAttempted:0});
});
it('ambiguous ack and existing retry fallback remain counted, thrown retry preserves the original exception',async()=>{
 const f=fixture(),a=f.msg();a.body.version=9;a.ack.mockImplementation(()=>{throw Error('fictional ack');});
 await worker.queue(f.batch(a),f.env);expect(a.ack).toHaveBeenCalledOnce();expect(a.retry).toHaveBeenCalledWith({delaySeconds:120});
 expect(f.rows()[1]).toMatchObject({handlerResult:'returned',receivedMessages:1,ackAttempted:1,ackReturned:0,ackWithoutReturn:1,retryAttempted:1,retryReturned:1});
 f.log.mockClear();const b=f.msg(),problem=Error('fictional retry');b.body.version=9;b.ack.mockImplementation(()=>{throw Error('fictional ack');});b.retry.mockImplementation(()=>{throw problem;});
 await expect(worker.queue(f.batch(b),f.env)).rejects.toBe(problem);expect(b.retry).toHaveBeenCalledOnce();
 expect(f.rows()[1]).toMatchObject({handlerResult:'threw',ackAttempted:1,ackReturned:0,retryAttempted:1,retryReturned:0,retryWithoutReturn:1});
 expect(JSON.stringify(f.rows()[1])).not.toContain('fictional retry');
});
it('local and production never emit the new diagnostic; stage observations are per invocation',async()=>{
 const f=fixture(),a=f.msg();a.body.version=9;
 for(const e of [{...f.env,ENVIRONMENT:'local',LOCAL_IDENTITY:'true'},{...f.env,ENVIRONMENT:'production',PROVIDER_MODE:'live'}] as Env[])await worker.queue(f.batch(a),e);
 expect(f.rows()).toHaveLength(0);
 await worker.queue(f.batch(a),f.env);await worker.queue(f.batch(),f.env);
 const r=f.rows().filter(v=>v.event==='tallyman_queue_api_observation');expect(r).toHaveLength(2);expect(r[0]).toMatchObject({receivedMessages:1,ackAttempted:1});expect(r[1]).toMatchObject({receivedMessages:0,ackAttempted:0,retryAttempted:0});
});

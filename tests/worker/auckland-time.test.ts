import { describe, expect, it, vi } from 'vitest';
import { budgetMonthAt, localParts } from '../../src/worker/auckland-time';
import { nextWeeklySlot } from '../../src/worker/scheduler';
import { readApi } from '../../src/worker/api';
import { runOperations } from '../../src/worker/operations';
import { TallymanRepository } from '../../src/db/repository';
import { SqliteD1 } from '../db/sqlite-d1';
import type { Env } from '../../src/worker/env';

describe('one shared Auckland formatter, same civil calendar contract', () => {
  const oldMonth = new Intl.DateTimeFormat('en-NZ', {timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit'});
  const oldFull = new Intl.DateTimeFormat('en-NZ', {timeZone:'Pacific/Auckland',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  it.each([
    ['2026-12-31T10:59:59.999Z','2026-12'],
    ['2026-12-31T11:00:00.000Z','2027-01'],
    ['2027-06-30T11:59:59.999Z','2027-06'],
    ['2027-06-30T12:00:00.000Z','2027-07'],
    ['2028-02-29T10:59:59.999Z','2028-02'],
    ['2028-02-29T11:00:00.000Z','2028-03'],
    ['2027-04-03T13:59:59.999Z','2027-04'],
    ['2027-04-03T14:00:00.000Z','2027-04'],
    ['2027-09-25T13:59:59.999Z','2027-09'],
    ['2027-09-25T14:00:00.000Z','2027-09'],
  ])('preserves budget month at %s', (at,month) => {
    const ms=Date.parse(at),parts=Object.fromEntries(oldMonth.formatToParts(new Date(ms)).map(p=>[p.type,p.value]));
    expect(budgetMonthAt(ms)).toBe(month);
    expect(budgetMonthAt(ms)).toBe(`${parts.year}-${parts.month}`);
    const expected=Object.fromEntries(oldFull.formatToParts(new Date(ms)).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)]));
    expect(localParts(ms/1000)).toEqual(expected);
  });
  it('preserves repeated/skipped local clock hours and Wednesday schedule across DST',()=>{
    expect(localParts(Date.parse('2027-04-03T13:59:59Z')/1000)).toMatchObject({hour:2,minute:59,second:59});
    expect(localParts(Date.parse('2027-04-03T14:00:00Z')/1000)).toMatchObject({hour:2,minute:0,second:0});
    expect(localParts(Date.parse('2027-09-25T13:59:59Z')/1000)).toMatchObject({hour:1,minute:59,second:59});
    expect(localParts(Date.parse('2027-09-25T14:00:00Z')/1000)).toMatchObject({hour:3,minute:0,second:0});
    expect(nextWeeklySlot(Date.parse('2027-04-03T14:00:00Z')/1000)).toEqual({slot:'2027-04-07',dueAt:Date.parse('2027-04-07T00:00:00Z')/1000});
    expect(nextWeeklySlot(Date.parse('2027-09-25T14:00:00Z')/1000)).toEqual({slot:'2027-09-29',dueAt:Date.parse('2027-09-28T23:00:00Z')/1000});
  });
  it('matches original month-only and full parts across synthetic 12,000 daily inputs',()=>{
    const from=Date.UTC(2000,0,1,11,30);
    for(let day=0;day<12000;day++){
      const ms=from+day*86400000,date=new Date(ms),parts=Object.fromEntries(oldMonth.formatToParts(date).map(p=>[p.type,p.value]));
      expect(budgetMonthAt(ms)).toBe(`${parts.year}-${parts.month}`);
      expect(localParts(ms/1000)).toEqual(Object.fromEntries(oldFull.formatToParts(date).filter(p=>p.type!=='literal').map(p=>[p.type,Number(p.value)])));
    }
  });
  it.each([NaN, Infinity, -Infinity, 8_640_000_000_000_001])('invalid or out-of-range clock %s fails before any ledger query',async(ms)=>{
    expect(()=>budgetMonthAt(ms)).toThrow();
    const prepare=vi.fn(()=>{throw new Error('Unexpected ledger access');});
    const db={prepare} as unknown as Env['DB'];
    const env={DB:db,ENVIRONMENT:'local',PROVIDER_MODE:'fixture',LOCAL_IDENTITY:'true',SCANS_ENABLED:'true',APPLICATION_VERSION:'fictional'} as Env;
    const response=await readApi(new Request('http://localhost/api/v1/status'),env,ms);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({error:{code:'data_unavailable'}});
    const seconds=Number.isFinite(ms)?Math.ceil(ms/1000):ms;
    await expect(runOperations(new TallymanRepository(db),seconds)).rejects.toThrow();
    expect(()=>nextWeeklySlot(seconds)).toThrow();
    expect(prepare).not.toHaveBeenCalled();
  });
  it('uses Auckland month in actual local status and operations ledger SQL, not the UTC month',async()=>{
    const db=new SqliteD1();
    try{
      const before=Date.parse('2026-12-31T10:59:59Z'),after=Date.parse('2026-12-31T11:00:00Z');
      db.sqlite.exec('UPDATE operational_control SET scans_paused=0 WHERE id=1');
      const reserve=db.sqlite.prepare('INSERT INTO recovery_reservations(recovery_id,kind,group_key,amount_microusd,captured_at) VALUES(?,?,?,?,?)');
      reserve.run('fictional-december','month','2026-12',12345,before/1000);
      reserve.run('fictional-january','month','2027-01',4000000,before/1000);
      const env={DB:db.asD1(),ENVIRONMENT:'local',PROVIDER_MODE:'fixture',LOCAL_IDENTITY:'true',SCANS_ENABLED:'true',APPLICATION_VERSION:'a'.repeat(40)} as Env;
      const req=new Request('http://localhost/api/v1/status');
      const first=await readApi(req,env,before),second=await readApi(req,env,after);
      expect(first.status).toBe(200);expect(second.status).toBe(200);
      expect(await first.json()).toMatchObject({service:'healthy',checkedAt:new Date(before).toISOString()});
      expect(await second.json()).toMatchObject({service:'degraded',checkedAt:new Date(after).toISOString()});
      const repo=new TallymanRepository(db.asD1()),a=await runOperations(repo,before/1000),b=await runOperations(repo,after/1000);
      expect(a.monthlyReservedMicrousd).toBe(12345);expect(b.monthlyReservedMicrousd).toBe(4000000);
      expect(a.alerts.some(x=>x.code==='monthly_budget_warning')).toBe(false);expect(b.alerts.some(x=>x.code==='monthly_budget_warning')).toBe(true);
      expect(db.sqlite.prepare('SELECT COUNT(*) AS n FROM recovery_reservations').get()!.n).toBe(2);
    }finally{db.sqlite.close();}
  });
});

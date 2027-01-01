import {describe,it,expect} from 'vitest';
import {uptime_view} from '../../src/lib/server/uptime';
import {enabled,harness} from './support';
import {page_series} from '@status-page/core/daily';
import {revert_migrations,run_migrations} from '@status-page/core/migrate';
describe.skipIf(!enabled)('year lens public route data',()=>{
 const h=harness(),now=new Date('2026-10-28T09:40:00Z');
 const view=(id:string,q='')=>uptime_view(h.db(),id,new URLSearchParams(q),now);
 async function seed(p:string,c:string){await h.db().query(`INSERT INTO component_observation_days(component_id,page_id,day,checks,operational_checks,worst_status,first_observed_at,last_observed_at,observed_seconds,major_seconds)
 SELECT $1,$2,d::date,1440,1440,'operational',d,d+interval '23 hours 59 minutes',86400,0 FROM generate_series('2023-03-14'::timestamp,'2026-10-27',interval '1 day') d`,[c,p]);}
 it('renders empty, earliest and one-service states and real URL controls without JS',async()=>{const p=await h.page();expect((await view(p.id)).html).toContain('No services are monitored yet');const c=await h.component(p.id,'Only API');await seed(p.id,c);const v=await view(p.id,`year=2023&month=2023-03&target=99.95&service=${c}&selected=${c}&day=2023-03-14`);expect(v).toMatchObject({year:'2023',month:'2023-03',target:99.95});expect(v.html).toContain('Only API is the only monitored service');expect(v.html).toContain('Earliest month with data');expect(v.html).toContain('target=99.95');expect(v.html).toContain('href="/uptime?');expect(v.html).not.toContain('<script');expect(v.html).not.toContain('onclick');});
 it('hides disabled-only components, rejects hidden and foreign params, permits manual overrides',async()=>{const p=await h.page(),c=await h.component(p.id,'Visible'),hidden=await h.component(p.id,'Hidden'),s=await h.source(p.id,hidden);await h.db().query('UPDATE status_sources SET enabled=false WHERE id=$1',[s]);await seed(p.id,c);expect((await view(p.id)).html).not.toContain('Hidden');await expect(view(p.id,`service=${hidden}`)).rejects.toMatchObject({status:404});await expect(view(p.id,`selected=${hidden}`)).rejects.toMatchObject({status:404});await h.db().query("UPDATE components SET status_override='operational' WHERE id=$1",[hidden]);expect((await view(p.id)).html).toContain('Hidden');});
 it('supports group filters, validates days and escapes names',async()=>{const p=await h.page();const g=(await h.db().query("INSERT INTO component_groups(page_id,name) VALUES($1,'Group') RETURNING id",[p.id])).rows[0].id;const c=await h.component(p.id,'<script>test</script>',g);await h.component(p.id,'Other');await seed(p.id,c);const v=await view(p.id,`year=2025&month=2025-02&service=g:${g}`);expect(v.html).toContain('&lt;script&gt;test&lt;/script&gt;');expect(v.html).toContain('name="service"');await expect(view(p.id,'day=2026-10-99')).rejects.toMatchObject({status:400});});
 it('maintains duration totals across overlapping sources, recovery, updates and reversible migration',async()=>{const p=await h.page(),c=await h.component(p.id),s=await h.source(p.id,c,60),s2=await h.source(p.id,c,60);await h.db().query(`INSERT INTO component_checks_history(page_id,component_id,source_id,observed_at,status) VALUES
 ($1,$2,$3,'2025-01-01T12:00Z','major_outage'),($1,$2,$3,'2025-01-01T12:01Z','operational'),
 ($1,$2,$4,'2025-01-01T12:00Z','partial_outage')`,[p.id,c,s,s2]);let row=(await h.db().query('SELECT major_seconds,partial_seconds FROM component_observation_days WHERE component_id=$1',[c])).rows[0];expect(row).toEqual({major_seconds:60,partial_seconds:120});await revert_migrations(h.db(),15);await run_migrations(h.db());row=(await h.db().query('SELECT major_seconds,partial_seconds FROM component_observation_days WHERE component_id=$1',[c])).rows[0];expect(row).toEqual({major_seconds:60,partial_seconds:120});});
 it('links selected-day open incidents, excludes withdrawn callouts and preserves UTC dates',async()=>{
  const p=await h.page(),c=await h.component(p.id,'API');await seed(p.id,c);
  const inc=(await h.db().query("INSERT INTO incidents(page_id,title,started_at) VALUES($1,'Open failure','2026-10-27T23:30-01:00') RETURNING id",[p.id])).rows[0].id;
  await h.db().query('INSERT INTO incident_components(page_id,incident_id,component_id) VALUES($1,$2,$3)',[p.id,inc,c]);
  const v=await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-28`);
  expect(v.html).toContain(`href="/incidents/${inc}"`);expect(v.html).toContain('Open failure');
  await h.db().query("UPDATE incidents SET withdrawn_at=now(),withdrawn_by='test',withdrawn_reason='false alarm' WHERE id=$1",[inc]);
  expect((await view(p.id,`selected=${c}&day=2026-10-28`)).html).not.toContain('Open failure');
 });
 it('counts midnight-crossing, page-wide and in-progress maintenance on the selected day like the 90-day bars',async()=>{
  const p=await h.page(),c=await h.component(p.id,'API'),other=await h.component(p.id,'Other');
  await seed(p.id,c);await seed(p.id,other);
  const cross=(await h.db().query(
   `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
    VALUES($1,'Midnight upgrade','completed','2026-10-25T23:00:00Z','2026-10-26T00:30:00Z') RETURNING id`,
   [p.id])).rows[0].id;
  await h.db().query('INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)',[p.id,cross,c]);
  await h.db().query(
   `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
    VALUES($1,'Page-wide work','completed','2026-10-24T10:00:00Z','2026-10-24T10:45:00Z')`,
   [p.id]);
  const live=(await h.db().query(
   `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
    VALUES($1,'Live work','in_progress','2026-10-28T08:00:00Z','2026-10-28T11:00:00Z') RETURNING id`,
   [p.id])).rows[0].id;
  await h.db().query('INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)',[p.id,live,c]);
  await h.db().query(
   `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end,public_hidden)
    VALUES($1,'Hidden work','completed','2026-10-23T10:00:00Z','2026-10-23T11:00:00Z',true)`,
   [p.id]);
  const foreign=(await h.db().query(
   `INSERT INTO maintenances(page_id,title,status,scheduled_start,scheduled_end)
    VALUES($1,'Other service work','completed','2026-10-23T12:00:00Z','2026-10-23T13:00:00Z') RETURNING id`,
   [p.id])).rows[0].id;
  await h.db().query('INSERT INTO maintenance_components(page_id,maintenance_id,component_id) VALUES($1,$2,$3)',[p.id,foreign,other]);

  const bars=new Map((await page_series(h.db(),p.id,[c],now,10)).get(c)!.map(d=>[d.date,d.maintenance_seconds]));
  expect(bars.get('2026-10-25')).toBe(3600);
  expect(bars.get('2026-10-26')).toBe(1800);
  expect(bars.get('2026-10-24')).toBe(2700);
  expect(bars.get('2026-10-28')).toBe(6000);
  expect(bars.get('2026-10-23')).toBe(0);

  expect((await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-25`)).html).toContain('Maintenance 1h');
  expect((await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-26`)).html).toContain('Maintenance 30m');
  expect((await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-24`)).html).toContain('Maintenance 45m');
  expect((await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-28`)).html).toContain('Maintenance 1h 40m');
  expect((await view(p.id,`year=2026&month=2026-10&selected=${c}&day=2026-10-23`)).html).not.toContain('Maintenance');
 });
 it('renders the empty state instead of 500 when ?day= is passed on a page with no public components',async()=>{
  const p=await h.page();
  const v=await view(p.id,'day=2026-10-28');
  expect(v.html).toContain('No services are monitored yet');
 });

});

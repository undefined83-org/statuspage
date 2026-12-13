import {readFileSync} from 'node:fs';
import {it,expect} from 'vitest';
import {parse_mapping,add_mapping,type Export} from '../src/maintenance_import.ts';
it('mapping parses pairs/comments, refuses syntax and duplicates with original codes',()=>{
 const map=parse_mapping('# fleet\nalpha = Alpha\n\nbeta=11111111-1111-1111-1111-111111111111 # db\n');
 expect(map.get('alpha')).toBe('Alpha');expect(map.get('beta')).toBe('11111111-1111-1111-1111-111111111111');
 expect(()=>parse_mapping('alpha')).toThrow("mapping line 1: 'alpha' is not tag=component");expect(()=>parse_mapping('x=\n')).toThrow(expect.objectContaining({code:'MappingSyntax'}));expect(()=>parse_mapping('a=b\na=c')).toThrow(expect.objectContaining({code:'MappingDuplicate'}));
 add_mapping('with=equals=inside',0,map);expect(map.get('with')).toBe('equals=inside');
});
it('fixture has the original Kener export shape',()=>{const e:Export=JSON.parse(readFileSync(new URL('./fixtures/kener_maintenance_fixture.json',import.meta.url),'utf8'));expect(e.schema_version).toBe(1);expect(e.maintenances).toHaveLength(3);expect(e.maintenances.some(m=>m.rrule==='FREQ=WEEKLY;BYDAY=SU')).toBe(true);expect(e.events.some(e=>e.status==='SCHEDULED')).toBe(true);});
it('export decoding validates Serde fields, ignores unknowns and preserves signed i64 IDs',async()=>{
 const {parse_export}=await import('../src/maintenance_import.ts');
 const raw=readFileSync(new URL('./fixtures/kener_maintenance_fixture.json',import.meta.url),'utf8');
 const e=parse_export(raw.replace('"id": 101','"id": 9007199254740993'));
 expect(e.maintenances[0].id).toBe(9007199254740993n);
 expect(()=>parse_export('{"schema_version":1,"maintenances":[]}')).toThrow('missing field `events`');
 expect(()=>parse_export(raw.replace('"id": 101','"id": 9223372036854775808'))).toThrow('integer out of range');
 expect(()=>parse_export(raw.replace('"status": "ACTIVE"','"status": null'))).toThrow('expected a string');
});

import { it, expect } from "vitest";
import { firstPageFields } from "../../src/lib/server/first-page";
import { readerSettings } from "../../src/lib/server/config";

it("requires explicit activation", () => {
  expect(readerSettings.parse({}).STATUS_PAGE_SELF_SERVICE).toBe(false);
  expect(readerSettings.parse({STATUS_PAGE_SELF_SERVICE:"1"}).STATUS_PAGE_SELF_SERVICE).toBe(true);
});
it("keeps the first address linkable and clear of product routes", () => {
  for(const slug of ["admin","versions","auth","demo/test","PAGE","%20"," x","a","name-"])
    expect(()=>firstPageFields({slug,name:"Page"})).toThrow();
  expect(firstPageFields({slug:"team-one",name:"  Our status "})).toEqual({slug:"team-one",name:"Our status"});
  expect(()=>firstPageFields({slug:"team-one",name:"   "})).toThrow();
});

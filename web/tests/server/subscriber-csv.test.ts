import { expect, it } from "vitest";
import { HttpError } from "../../src/lib/server/http";
import { parseCsv, toCsv, unescapeCell } from "../../src/lib/server/subscriber-csv";

function refusal(input: string): HttpError {
  try {
    parseCsv(input);
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error("accepted");
}

it("parses quoted fields, CRLF, a BOM and blank lines", () => {
  expect(parseCsv('\uFEFFemail,note\r\na@x.test,"one, ""two""\nthree"\r\n\r\nb@x.test,\n')).toEqual([
    { line: 1, fields: ["email", "note"] },
    { line: 2, fields: ["a@x.test", 'one, "two"\nthree'] },
    { line: 5, fields: ["b@x.test", ""] },
  ]);
  // Empty fields are records; only empty lines are skipped.
  expect(parseCsv('email\n,\n""\r\r"a"')).toEqual([
    { line: 1, fields: ["email"] },
    { line: 2, fields: ["", ""] },
    { line: 3, fields: [""] },
    { line: 5, fields: ["a"] },
  ]);
  expect(parseCsv("")).toEqual([]);
});

it("keeps line numbers right after a CRLF inside quotes, with mixed line ends and short rows", () => {
  expect(parseCsv('email,note\r\n"a\r\n\r\nb",x\r\nc\nd,\re')).toEqual([
    { line: 1, fields: ["email", "note"] },
    { line: 2, fields: ["a\n\nb", "x"] },
    { line: 5, fields: ["c"] },
    { line: 6, fields: ["d", ""] },
    { line: 7, fields: ["e"] },
  ]);
});

it.each([
  ['email\n"a"@x.test\n', "unexpected text after a quoted field on line 2"],
  ['email\nok\n"a\nb', "unterminated quoted field after line 2"],
  ['email\na"b\n', "quote inside an unquoted field on line 2"],
])("answers 400 for malformed quoting: %j", (input, message) => {
  expect(refusal(input)).toMatchObject({ status: 400, message });
});

it.each([
  ["=1+1", "'=1+1"],
  ["'=foo", "''=foo"],
  [' =HYPERLINK("x")', `"' =HYPERLINK(""x"")"`],
  ["\n=1+1", "\"'\n=1+1\""],
  ["\r=1+1", "\"'\r=1+1\""],
  ["a\n=1+1", '"a\n=1+1"'],
  ["\t1", "'\t1"],
  ["a@x.test", "a@x.test"],
  ["'quoted'", "'quoted'"],
])("writes %j so that no spreadsheet runs it, and reads it back", (value, written) => {
  const csv = toCsv([["id", value]]);
  expect(csv).toBe(`id,${written}\r\n`);
  const rows = parseCsv(csv);
  expect(rows).toHaveLength(1);
  // The reader turns every line break into LF.
  expect(unescapeCell(rows[0].fields[1])).toBe(value.replace("\r", "\n"));
});

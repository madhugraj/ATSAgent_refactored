import { describe, expect, test } from "bun:test";
import { isReservedTestDomain, realSends } from "./cutover/reserved-mail";

describe("cut-over outbound check: reserved test domains only", () => {
  test("RFC 2606 domains are excluded", () => {
    for (const d of [
      "example.test",
      "x.test",
      "a.example",
      "b.invalid",
      "localhost",
      "example.com",
      "mail.example.org",
    ])
      expect(isReservedTestDomain(d)).toBe(true);
  });

  test("everything else counts as a real send", () => {
    for (const d of [
      "gmail.com",
      "company.in",
      "example.test.attacker.com",
      "notexample.com",
      "example.co",
      "testing.com",
      "corp.local",
      "",
    ])
      expect(isReservedTestDomain(d)).toBe(false);
  });

  test("one send to a non-reserved address fails the run", () => {
    expect(realSends([{ domain: "example.test", n: 3 }])).toBe(0);
    expect(
      realSends([
        { domain: "example.test", n: 3 },
        { domain: "gmail.com", n: 1 },
      ]),
    ).toBe(1);
  });
});

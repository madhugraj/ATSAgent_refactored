/**
 * serviceFetch (@ats/security/server): safeFetch for the app's internal
 * Python services. Private-network addresses are allowed only for the origins
 * the deployment env vars configure; every other host keeps safeFetch's rules,
 * and user-URL callers of safeFetch are unaffected.
 */
import { afterEach, describe, expect, test } from "bun:test";

const { configuredServiceOrigins, isBlockedServiceAddress, safeFetch, serviceFetch } =
  await import("@ats/security/server");

const VARS = ["PARSER_SHADOW_URL", "MATCHING_SHADOW_URL", "ANALYTICS_SHADOW_URL"] as const;

afterEach(() => {
  for (const v of VARS) delete process.env[v];
});

/** A non-routable private address: allowed calls fail at connect, never as "Blocked". */
const PRIVATE = "http://10.255.255.1:9";

describe("serviceFetch allow-list", () => {
  test("built from the deployment env vars only (origin = scheme, host, port)", () => {
    expect(configuredServiceOrigins({}).size).toBe(0);
    const origins = configuredServiceOrigins({
      PARSER_SHADOW_URL: "http://parser-py.internal:8080",
      MATCHING_SHADOW_URL: "not a url",
      OTHER_URL: "http://10.0.0.9",
    });
    expect([...origins]).toEqual(["http://parser-py.internal:8080"]);
  });

  test("an allow-listed private host is dialled (fails at connect, not at the guard)", async () => {
    process.env["PARSER_SHADOW_URL"] = PRIVATE;
    const err = await serviceFetch(`${PRIVATE}/parse`, { method: "POST", timeoutMs: 300 }).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeNull();
    expect(String(err?.message)).not.toMatch(/Blocked address|Not a configured service origin/);
  });

  test("a private host that is not configured is refused before DNS", async () => {
    process.env["PARSER_SHADOW_URL"] = PRIVATE;
    await expect(serviceFetch("http://10.0.0.1:9/parse", { timeoutMs: 300 })).rejects.toThrow(
      /Not a configured service origin/,
    );
    // Same host, other port: a different origin.
    await expect(serviceFetch("http://10.255.255.1:10/parse", { timeoutMs: 300 })).rejects.toThrow(
      /Not a configured service origin/,
    );
  });

  test("an allow-listed name whose DNS answer is loopback is still refused", async () => {
    process.env["MATCHING_SHADOW_URL"] = "http://localhost:9";
    await expect(serviceFetch("http://localhost:9/score", { timeoutMs: 300 })).rejects.toThrow(
      /Blocked address/,
    );
  });

  test("metadata, loopback and other reserved ranges stay refused even when configured", async () => {
    for (const host of ["169.254.169.254", "127.0.0.1", "0.0.0.0"]) {
      process.env["ANALYTICS_SHADOW_URL"] = `http://${host}:9`;
      await expect(serviceFetch(`http://${host}:9/x`, { timeoutMs: 300 })).rejects.toThrow(
        /Blocked address/,
      );
    }
  });

  test("the service address rule: private ranges allowed, the rest as safeFetch", () => {
    for (const a of ["10.1.2.3", "172.16.0.1", "192.168.1.1", "100.64.0.1", "fd00::1"])
      expect(isBlockedServiceAddress(a)).toBe(false);
    for (const a of ["127.0.0.1", "169.254.169.254", "0.0.0.0", "224.0.0.1", "::1", "fe80::1"])
      expect(isBlockedServiceAddress(a)).toBe(true);
    expect(isBlockedServiceAddress("8.8.8.8")).toBe(false); // public answers keep working
    expect(isBlockedServiceAddress("::ffff:10.0.0.1")).toBe(false);
    expect(isBlockedServiceAddress("::ffff:127.0.0.1")).toBe(true);
  });

  test("the other safeFetch guards hold", async () => {
    process.env["PARSER_SHADOW_URL"] = PRIVATE;
    await expect(serviceFetch(`${PRIVATE}/x`, { method: "TRACE" })).rejects.toThrow(
      /Method not allowed/,
    );
    await expect(serviceFetch("ftp://10.255.255.1:9/x")).rejects.toThrow(/http\/https/);
    process.env["PARSER_SHADOW_URL"] = "http://u:p@10.255.255.1:9";
    await expect(serviceFetch("http://u:p@10.255.255.1:9/x")).rejects.toThrow(/Credentials/);
  });
});

describe("safeFetch is unaffected by the service allow-list", () => {
  test("a configured service host is still refused through safeFetch", async () => {
    process.env["PARSER_SHADOW_URL"] = PRIVATE;
    await expect(safeFetch(`${PRIVATE}/parse`, { timeoutMs: 300 })).rejects.toThrow(
      /Blocked address/,
    );
  });
});

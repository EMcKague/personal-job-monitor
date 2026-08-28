import { describe, expect, it, vi } from "vitest";
import { validatePublicHttpsUrl } from "./public-url";

describe("public URL validation", () => {
  it("accepts a public HTTPS destination", async () => {
    await expect(
      validatePublicHttpsUrl("https://jobs.example.com", async () => ["8.8.8.8"]),
    ).resolves.toMatchObject({ hostname: "jobs.example.com" });
  });

  it.each(["127.0.0.1", "10.0.0.4", "169.254.169.254", "::1", "fc00::1"])(
    "rejects %s",
    async (address) => {
      await expect(
        validatePublicHttpsUrl("https://jobs.example.com", async () => [address]),
      ).rejects.toThrow("non-public address");
    },
  );

  it("rejects a literal private IPv4 address without resolving its host", async () => {
    const resolve = vi.fn(async () => ["8.8.8.8"]);

    await expect(validatePublicHttpsUrl("https://10.0.0.4", resolve)).rejects.toThrow(
      "non-public address",
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects a bracketed literal private IPv6 address without resolving its host", async () => {
    const resolve = vi.fn(async () => ["8.8.8.8"]);

    await expect(validatePublicHttpsUrl("https://[fc00::1]", resolve)).rejects.toThrow(
      "non-public address",
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects non-HTTPS URLs and URLs with credentials", async () => {
    const resolve = async () => ["8.8.8.8"];

    await expect(validatePublicHttpsUrl("http://jobs.example.com", resolve)).rejects.toThrow(
      "HTTPS URL required",
    );
    await expect(validatePublicHttpsUrl("https://user@jobs.example.com", resolve)).rejects.toThrow(
      "HTTPS URL required",
    );
  });

  it("rejects unresolved and malformed DNS answers", async () => {
    await expect(
      validatePublicHttpsUrl("https://jobs.example.com", async () => []),
    ).rejects.toThrow("hostname did not resolve");
    await expect(
      validatePublicHttpsUrl("https://jobs.example.com", async () => ["not-an-address"]),
    ).rejects.toThrow("invalid resolved address");
  });
});

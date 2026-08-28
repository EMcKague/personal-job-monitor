import { isIP } from "node:net";
import ipaddr from "ipaddr.js";

export type ResolveHost = (hostname: string) => Promise<string[]>;

export type ValidatedUrl = {
  url: URL;
  hostname: string;
  addresses: string[];
};

function literalAddress(hostname: string): string | null {
  const address =
    hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

  return isIP(address) === 0 ? null : address;
}

function assertPublicAddress(address: unknown): asserts address is string {
  if (typeof address !== "string" || !ipaddr.isValid(address)) {
    throw new Error("invalid resolved address");
  }

  if (ipaddr.parse(address).range() !== "unicast") {
    throw new Error("non-public address");
  }
}

export async function validatePublicHttpsUrl(
  input: string,
  resolve: ResolveHost,
): Promise<ValidatedUrl> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("HTTPS URL required");
  }

  const literal = literalAddress(url.hostname);
  const addresses = literal === null ? await resolve(url.hostname) : [literal];
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error("hostname did not resolve");
  }

  for (const address of addresses) {
    assertPublicAddress(address);
  }

  return { url, hostname: url.hostname, addresses };
}

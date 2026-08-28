import { lookup } from "node:dns/promises";
import type { ResolveHost } from "@job-monitor/core";

export const resolveHost: ResolveHost = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map(({ address }) => address);

import { rm } from "node:fs/promises";
import { E2E_RUNTIME_DIRECTORY } from "./paths";

export default async function globalTeardown(): Promise<void> {
  await rm(E2E_RUNTIME_DIRECTORY, { recursive: true, force: true });
}

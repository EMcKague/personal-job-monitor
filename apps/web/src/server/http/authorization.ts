import { createHash, timingSafeEqual } from "node:crypto";

export type TimingSafeCompare = (
  left: NodeJS.ArrayBufferView,
  right: NodeJS.ArrayBufferView,
) => boolean;

export class UnauthorizedRequestError extends Error {
  readonly status = 401;
  readonly code = "unauthorized";

  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedRequestError";
  }
}

function credentialDigest(value: string, validShape: boolean): Buffer {
  return createHash("sha256")
    .update(validShape ? "bearer\0" : "invalid\0")
    .update(value)
    .digest();
}

function bearerToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  return match?.[1] ?? null;
}

export function requireBearer(
  request: Request,
  expectedSecret: string,
  compare: TimingSafeCompare = timingSafeEqual,
): void {
  const token = bearerToken(request.headers.get("authorization"));
  const candidate = credentialDigest(token ?? "", token !== null);
  const expected = credentialDigest(expectedSecret, true);
  const authorized = compare(candidate, expected) && token !== null;
  if (!authorized) throw new UnauthorizedRequestError();
}

export function canGoogleProfileSignIn(profile: unknown, adminEmail: string): boolean {
  if (profile === null || typeof profile !== "object" || Array.isArray(profile)) return false;
  if (!("email" in profile) || !("email_verified" in profile)) return false;
  if (typeof profile.email !== "string" || profile.email_verified !== true) return false;
  if (adminEmail === "") return false;
  return profile.email.toLowerCase() === adminEmail.toLowerCase();
}

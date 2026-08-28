import { UnauthorizedRequestError } from "./authorization";

export class InvalidRequestError extends Error {
  constructor() {
    super("Invalid request");
    this.name = "InvalidRequestError";
  }
}

export class RequestConflictError extends Error {
  constructor() {
    super("Request conflicts with current state");
    this.name = "RequestConflictError";
  }
}

export function jsonResponse(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

export function safeErrorResponse(error: unknown): Response {
  if (error instanceof UnauthorizedRequestError) {
    return jsonResponse({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
  }
  if (error instanceof InvalidRequestError) {
    return jsonResponse({ error: { code: "invalid_request", message: "Invalid request" } }, 400);
  }
  if (error instanceof RequestConflictError) {
    return jsonResponse(
      { error: { code: "conflict", message: "Request conflicts with current state" } },
      409,
    );
  }
  return jsonResponse({ error: { code: "internal_error", message: "Internal server error" } }, 500);
}

// oxlint-disable effecttsgo/extends-native-error, effecttsgo/global-date -- plain async protocol client reused outside Effect; Error subclass is intentional
/** Error types for the Claude Cloud client. No credential ever appears in an error message. */

export type ClaudeCloudErrorKind =
  | "auth"
  | "not_found"
  | "conflict"
  | "rate_limit"
  | "network"
  | "server"
  | "protocol"
  | "aborted"
  | "unavailable";

export class ClaudeCloudError extends Error {
  readonly kind: ClaudeCloudErrorKind;
  readonly status: number | undefined;
  readonly requestId: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly detail: unknown;

  constructor(
    kind: ClaudeCloudErrorKind,
    message: string,
    options: {
      readonly status?: number | undefined;
      readonly requestId?: string | undefined;
      readonly retryAfterMs?: number | undefined;
      readonly detail?: unknown;
      readonly cause?: unknown;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ClaudeCloudError";
    this.kind = kind;
    this.status = options.status;
    this.requestId = options.requestId;
    this.retryAfterMs = options.retryAfterMs;
    this.detail = options.detail;
  }

  get retryable(): boolean {
    return (
      this.kind === "rate_limit" ||
      this.kind === "network" ||
      this.kind === "server" ||
      this.kind === "unavailable"
    );
  }
}

export function isClaudeCloudError(error: unknown): error is ClaudeCloudError {
  return error instanceof ClaudeCloudError;
}

/** Map an HTTP status + parsed error envelope to a ClaudeCloudError. */
export function errorFromResponse(input: {
  readonly status: number;
  readonly headers?: Headers;
  readonly body: unknown;
  readonly method: string;
  readonly path: string;
}): ClaudeCloudError {
  const body = input.body as
    | { error?: { type?: string; message?: string }; message?: string; request_id?: string }
    | undefined;
  const apiMessage = body?.error?.message ?? body?.message ?? "";
  const requestId = body?.request_id;
  const retryAfter = parseRetryAfter(input.headers?.get("retry-after"));
  const status = input.status;
  const kind: ClaudeCloudErrorKind =
    status === 401 || status === 403
      ? "auth"
      : status === 404 || status === 410
        ? "not_found"
        : status === 409
          ? "conflict"
          : status === 429
            ? "rate_limit"
            : status >= 500
              ? "server"
              : "protocol";
  const detailText = apiMessage ? `: ${apiMessage}` : "";
  return new ClaudeCloudError(kind, `${input.method} ${input.path} → HTTP ${status}${detailText}`, {
    status,
    requestId,
    retryAfterMs: retryAfter,
    detail: body,
  });
}

export function parseRetryAfter(
  value: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  return undefined;
}

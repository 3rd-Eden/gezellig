export class GatewayError extends Error {
  constructor(message, { status = 400, type = 'invalid_request_error', code = null } = {}) {
    super(message);
    this.name = 'GatewayError';
    this.statusCode = status;
    this.type = type;
    this.code = code;
  }
}

/** Convert a provider failure to an HTTP error and redact the given key. */
export function asGatewayError(error, secret) {
  if (error instanceof GatewayError) {
    error.message = redactText(error.message, secret);

    return error;
  }
  const message = typeof error?.message === 'string' && error.message
    ? error.message
    : 'Provider request failed';
  const unauthorized = error?.status === 401
    || error?.statusCode === 401
    || /api key|unauthoriz|401/i.test(message);

  return new GatewayError(redactText(message, secret), {
    status: unauthorized ? 401 : 502,
    type: unauthorized ? 'authentication_error' : 'api_error'
  });
}

/** Remove a credential from an externally supplied message. */
export function redactText(message, secret) {
  if (!secret) return message;

  return message.split(secret).join('[redacted]');
}

/** Map a gateway HTTP status to an Anthropic Messages error type. */
export function anthropicErrorType(status) {
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'api_error';

  return 'invalid_request_error';
}

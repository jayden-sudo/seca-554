/** An error the HTTP server reports to the caller with this status (400 bad input, 404 unknown, 409 conflict...). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A non-2xx reply from secacloud. The message names only the method, path and status, never the reply body
 * (it can carry health data). The HTTP server turns it into a 502.
 */
export class UpstreamError extends Error {
  constructor(
    readonly upstreamStatus: number,
    method: string,
    path: string,
  ) {
    super(`${method} ${path} -> ${upstreamStatus}`);
  }
}

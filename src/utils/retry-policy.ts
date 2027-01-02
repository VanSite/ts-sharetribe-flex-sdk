/**
 * Decides whether a request that got no answer may be sent again.
 *
 * A broken connection does not tell whether the API processed the request.
 * Repeating a writing POST in that state can create a second message or
 * transaction, so it is only repeated when it certainly never arrived.
 */

export const IDEMPOTENT_METHODS = new Set(["get", "head", "options", "put", "delete"]);

/**
 * POST endpoints that only simulate a change, issue a token or revoke one.
 * Revoking twice is harmless, but a lost revocation leaves the token valid.
 */
const REPEATABLE_POST =
  /\/(?:transactions\/(?:initiate|transition)_speculative|auth\/(?:token|auth_with_idp|revoke))$/;

/** Name resolution or connection setup failed, so nothing was sent. */
const NOT_CONNECTED_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

interface RequestInfo {
  method?: string;
  url?: string;
}

const isRepeatable = ({method = "get", url = ""}: RequestInfo): boolean =>
  IDEMPOTENT_METHODS.has(method.toLowerCase()) || REPEATABLE_POST.test(url);

/**
 * True when Node reports that the connection was never established. Browsers
 * hide the reason of a network error, so there the answer is always false.
 */
const neverConnected = (error: any): boolean => {
  if (!error) return false;
  // A host with several addresses reports one error per attempt.
  if (Array.isArray(error.errors) && error.errors.length > 0) {
    return error.errors.every(neverConnected);
  }
  return (
    error.syscall === "connect" ||
    NOT_CONNECTED_CODES.has(error.code) ||
    neverConnected(error.cause)
  );
};

/** Whether a request that failed with `error` may be sent again. */
export const maySendAgain = (error: unknown, request: RequestInfo): boolean =>
  isRepeatable(request) || neverConnected(error);

# Changelog

## 3.3.0 (2027-01-02)

### `failedRequest` tells a failed token request from a failed call

A `SharetribeApiError` now has the optional field `failedRequest`. It is `"token"` when a request to
`/auth/token` failed, including the ones the SDK makes on its own before or during a call, and
`"api"` when any other request failed. Until now a `404` from the token endpoint looked like a `404`
of the call itself. Name, message, `status`, `statusText` and `data` are unchanged.

```ts
if (error.status === 404 && error.failedRequest === "api") {
  // The requested resource does not exist.
}
```

### A POST is no longer sent twice when the connection breaks

When the connection broke before an answer arrived, the SDK sent every request up to three
more times, writing `POST`s included. If the API had already processed the first one, a message
or transaction could be created twice. Such a `POST` now fails after one attempt.

A `POST` is still repeated when it certainly never arrived: the connection was refused or timed
out while connecting, or the host name could temporarily not be resolved. Browsers do not reveal the
reason of a network error, so there a writing `POST` is never repeated.

Everything else is repeated as before: `GET` requests, `transactions.initiateSpeculative`,
`transactions.transitionSpeculative`, and requests to `/auth/token`, `/auth/auth_with_idp` and
`/auth/revoke` (`logout`). A `POST` answered with `401` or `403` is still sent again once with a
renewed token.

For callers: a `SharetribeApiError` without `status` from a writing call means that the outcome is
unknown. Check the current state before sending the same call again. The same applies to an
error with a 2xx `status`, which is how an answer that was cut off is reported, as before.
Writing calls also fail more often on unstable connections, because the SDK no longer hides
the first failure.

## 3.2.3 (2026-12-29)

### axios 1.22.0

Updates `axios` from 1.16.1 to 1.22.0, which fixes the security advisories published for
the older version. This also raises the minimum versions of `follow-redirects` (^1.16.2)
and `form-data` (^4.0.6).

No SDK code changed. Token refresh, uploads and query strings are unchanged. Errors that
occur without a response differ in some cases:

- In Node, errors raised before a request is sent, for example an unsupported query
  parameter value, now carry an axios code in `statusText` (`ERR_BAD_REQUEST`). Such a
  `POST` now fails after three retries (about 1.5 s) instead of immediately, as a `GET`
  already did. No request is sent. Browsers are not affected.
- In Node, failed connections to hosts with several addresses now have a descriptive message
  instead of `Request failed with status unknown`.

The UMD bundle grows by about 9 % (12 % gzipped), because axios itself got larger.

## 3.2.2 (2026-12-29)

### A 403 from the token endpoint no longer loops or hangs

When `/auth/token` answered `403`, the SDK treated it like an expired access token.
Without a stored refresh token it requested tokens endlessly; with one, the refresh
waited for itself and the request never settled. Both SDKs now reject with that `403`
after one attempt. The Integration SDK still tries its `client_credentials` fallback
once when a refresh is rejected.

The Marketplace SDK keeps the stored token on such a `403` (a `401` still removes it).
The Integration SDK drops it before its fallback, as before.

Errors now keep the response body in `data` in two cases where it used to be lost: when no
token could be fetched for a request without a stored token, and when a request still fails
after the transport retries (for example a `GET` answered with `500`).

An error response with an empty or malformed JSON/Transit body now keeps its `status`, with the
raw text in `data`. Before, the parse error replaced the HTTP error.

A `403` on any other route behaves as before: one renewal, one retry, then the error.

## 3.2.1 (2026-11-30)

Backport of the 4.2.3 fix to the 3.x line (axios HTTP layer).

### Integration SDK recovers from a rejected token refresh

When Sharetribe rejected the refresh of the Integration API token, the SDK
rejected the request that triggered the refresh and every parallel request
waiting for it with `401`. The Integration SDK now drops the stale token,
requests a fresh `client_credentials` grant (`scope: integ`) and retries each
waiting request exactly once. If the fresh grant fails too, or the retried
request is rejected again, the error surfaces as before; there is no retry loop.

A `401` with an Integration token that has no refresh token now also requests a
new `integ` grant. Before, the SDK fetched a Marketplace `public-read` token there.

The Marketplace SDK is unchanged: a rejected refresh of a user token still
surfaces as an error, because a user token can't be re-obtained without the user.

## 3.2.0 (2026-08-17)

### Tree-shakeable builds & lightweight subpath exports 🌳

This release is all about bundle size. If you only need the SDK's value types or the
Transit serializer in your client bundle, you no longer have to pay for the whole SDK
(HTTP client included).

#### New subpath exports

```js
// SDK value types only — no axios, no transit-js in your bundle (~5 KB min+gz)
import { UUID, Money, LatLng, LatLngBounds, BigDecimal, reviver, replacer, toSdkTypes }
  from "@vansite/ts-sharetribe-flex-sdk/types";

// Transit serialization only — no HTTP client in your bundle
import { read, write, createTransitConverters }
  from "@vansite/ts-sharetribe-flex-sdk/transit";
```

Typical use case (e.g. Sharetribe Web Template–style apps): your `util/api.js` and the
40+ files importing `sdkTypes` can switch to these subpaths, keeping axios and the full
SDK client out of pages that never talk to the Marketplace API directly.

#### Modular, tree-shakeable build

- The CJS and ESM builds are now produced by tsup/esbuild with code splitting instead of
  a single monolithic webpack bundle. Bundlers can finally tree-shake the SDK.
- `"sideEffects": false` is set in `package.json`.
- The main entry (`.`), `./types` and `./transit` share internal chunks, so class
  identity is guaranteed: a `UUID` from `./types` is the same class the SDK uses
  internally — `instanceof` checks and custom type handlers keep working across entry
  points.
- The ESM build no longer references Node's `http`/`https` modules, so browser bundlers
  need no fallbacks/polyfills for them.

#### Compatibility

- **No breaking changes.** The main entry (`.`) exports exactly the same API from the
  same file paths (`dist/index.js`, `dist/index.mjs`, `dist/index.umd.js`).
- The UMD browser bundle (`TsSharetribeFlexSdk` global) is unchanged.
- Node.js CJS keeps the default keep-alive `http(s).Agent` behavior for the Integration
  SDK; ESM/browser builds behave as before.

#### Expected impact

For a typical marketplace client bundle that imports the full SDK plus `sdkTypes`:
switching type/transit imports to the new subpaths removes transit-js (~120 KB raw) from
the main bundle immediately; tree-shaking trims the rest. The upcoming 4.0.0 will drop
axios in favor of native `fetch` for another ~50 KB.

## 3.1.2 (2026-08-15)

- fix: keep the raw (pre-transit) request body across axios-retry retries — retried
  POSTs are no longer double-serialized.

## 3.1.1

- docs: fixed price filter example, listed yarn/npm dev commands.

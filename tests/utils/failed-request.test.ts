import IntegrationSdk from "../../src/integrationSdk";
import SharetribeSdk from "../../src/sdk";
import type {SharetribeApiError} from "../../src/types";
import MemoryStore from "../../src/utils/stores/MemoryStore";
import {Reply, SeenRequest, startScriptedServer} from "../helpers/scripted-server";

/**
 * A 404 from the token endpoint once passed for "this user no longer exists",
 * because callers could not tell it from a 404 of their own request.
 */
const TOKEN = "/v1/auth/token";
const SHOW = "/v1/api/current_user/show";
const SEND = "/v1/api/messages/send";
const INTEG_SHOW = "/v1/integration_api/users/show";

const notFound = (code: string): Reply => ({
  status: 404,
  body: JSON.stringify({ errors: [{ code, detail: "gone" }] }),
});
const unauthorized: Reply = { status: 401, body: "{}" };

const storedToken = (overrides: object = {}) => ({
  access_token: "stale-access-token",
  token_type: "bearer",
  scope: "user",
  refresh_token: "secret-refresh-token",
  expires_in: 86400,
  ...overrides,
});
const freshToken: Reply = {
  status: 200,
  body: JSON.stringify(storedToken({ access_token: "fresh-access-token" })),
  // Long enough for parallel requests to wait for the same refresh.
  delay: 50,
};

const failure = (request: Promise<unknown>): Promise<SharetribeApiError> =>
  request.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (error) => error
  );

describe("failedRequest tells a failed token request from a failed call", () => {
  const closers: (() => Promise<void>)[] = [];

  const setup = async (
    routes: Record<string, (attempt: number, request: SeenRequest) => Reply>,
    token?: object
  ) => {
    const server = await startScriptedServer(routes);
    closers.push(server.close);
    const config = () => {
      const tokenStore = new MemoryStore();
      if (token) {
        tokenStore.setToken(token as any);
      }
      return {
        clientId: "test-client-id",
        clientSecret: "secret-client-secret",
        baseUrl: server.url,
        tokenStore,
      } as any;
    };
    return {
      server,
      marketplace: new SharetribeSdk(config()),
      integration: new IntegrationSdk(config()),
    };
  };

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  it("404 of the call itself", async () => {
    const { marketplace } = await setup({ [SHOW]: () => notFound("not-found") }, storedToken());

    const error = await failure(marketplace.currentUser.show());
    expect(error).toMatchObject({
      name: "SharetribeApiError",
      message: "Request failed with status code 404: not-found - gone",
      status: 404,
      statusText: "ERR_BAD_REQUEST",
      data: { errors: [{ code: "not-found", detail: "gone" }] },
      failedRequest: "api",
    });
  });

  it("404 of the token request for a call without a stored token", async () => {
    const { server, marketplace, integration } = await setup({ [TOKEN]: () => notFound("no-token") });

    for (const request of [marketplace.currentUser.show(), integration.users.show({ id: "u" } as any)]) {
      expect(await failure(request)).toMatchObject({
        name: "SharetribeApiError",
        message: "Request failed with status code 404: no-token - gone",
        status: 404,
        statusText: "ERR_BAD_REQUEST",
        data: { errors: [{ code: "no-token", detail: "gone" }] },
        failedRequest: "token",
      });
    }
    expect(server.at(SHOW)).toHaveLength(0);
    expect(server.at(INTEG_SHOW)).toHaveLength(0);
  });

  it("404 of the refresh after a 401, for every waiting call", async () => {
    const { server, marketplace } = await setup(
      { [SHOW]: () => unauthorized, [TOKEN]: () => ({ ...(notFound("no-token") as object), delay: 50 }) as Reply },
      storedToken()
    );

    const errors = await Promise.all([1, 2, 3].map(() => failure(marketplace.currentUser.show())));

    expect(server.at(TOKEN)).toHaveLength(1);
    expect(errors.map(({ status, failedRequest }) => [status, failedRequest])).toEqual([
      [404, "token"],
      [404, "token"],
      [404, "token"],
    ]);
  });

  it("404 of a new token when the stored one cannot be refreshed", async () => {
    const routes = { [SHOW]: () => unauthorized, [INTEG_SHOW]: () => unauthorized, [TOKEN]: () => notFound("no-token") };
    const anonymous = await setup(routes, storedToken({ scope: "public-read", refresh_token: undefined }));
    expect(await failure(anonymous.marketplace.currentUser.show())).toMatchObject({
      status: 404,
      failedRequest: "token",
    });

    // The Integration SDK asks for a new token after the rejected refresh.
    const { server, integration } = await setup(routes, storedToken({ scope: "integ" }));
    expect(await failure(integration.users.show({ id: "u" } as any))).toMatchObject({
      status: 404,
      failedRequest: "token",
    });
    expect(server.at(TOKEN)).toHaveLength(2);
  });

  it("404 of the calls that were repeated after a successful refresh", async () => {
    const { server, marketplace } = await setup(
      {
        [SHOW]: (_attempt, { authorization }) =>
          /fresh-access-token$/.test(authorization!) ? notFound("not-found") : unauthorized,
        [TOKEN]: () => freshToken,
      },
      storedToken()
    );

    const errors = await Promise.all([1, 2, 3].map(() => failure(marketplace.currentUser.show())));

    expect(server.at(TOKEN)).toHaveLength(1);
    expect(errors.map(({ status, failedRequest }) => [status, failedRequest])).toEqual([
      [404, "api"],
      [404, "api"],
      [404, "api"],
    ]);
  });

  it("parallel calls keep their own reason", async () => {
    const { marketplace } = await setup(
      { [SHOW]: () => unauthorized, [SEND]: () => notFound("not-found"), [TOKEN]: () => notFound("no-token") },
      storedToken()
    );

    const [show, send] = await Promise.all([
      failure(marketplace.currentUser.show()),
      failure(marketplace.messages.send({ transactionId: "tx", content: "hello" } as any)),
    ]);

    expect(show).toMatchObject({ status: 404, failedRequest: "token" });
    expect(send).toMatchObject({ status: 404, failedRequest: "api" });
  });

  it.each([
    ["dropped without an answer", "drop"],
    ["cut off in the middle of the answer", { status: 200, body: '{"data":{"id":"done"}}', cutAfter: 8 }],
  ] as [string, Reply][])("a connection %s", async (_name, broken) => {
    const { marketplace } = await setup({ [TOKEN]: () => broken });
    expect(await failure(marketplace.currentUser.show())).toMatchObject({ failedRequest: "token" });

    const signedIn = await setup({ [SEND]: () => broken }, storedToken());
    expect(
      await failure(signedIn.marketplace.messages.send({ transactionId: "tx", content: "hello" } as any))
    ).toMatchObject({ failedRequest: "api" });
  });

  it("the error carries no token and no client secret", async () => {
    const { integration } = await setup(
      { [INTEG_SHOW]: () => unauthorized, [TOKEN]: () => notFound("no-token") },
      storedToken({ scope: "integ" })
    );

    const error = await failure(integration.users.show({ id: "u" } as any));
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(
      ["data", "failedRequest", "message", "name", "stack", "status", "statusText"]
    );
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toMatch(/secret|stale-access-token/);
  });
});

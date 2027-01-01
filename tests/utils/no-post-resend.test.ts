import {AxiosError} from "axios";
import dns from "dns";
import SharetribeSdk from "../../src/sdk";
import MemoryStore from "../../src/utils/stores/MemoryStore";
import {Reply, SeenRequest, startScriptedServer} from "../helpers/scripted-server";

/**
 * A POST whose connection breaks may have been processed already. Sending it
 * again can create a second message or transaction, so the SDK only repeats it
 * when it certainly never arrived. Runs against a real HTTP server: a mocked
 * adapter would hide how the real one reports a broken connection.
 */
const SEND = "/v1/api/messages/send";
const INITIATE = "/v1/api/transactions/initiate";
const SPECULATE = "/v1/api/transactions/initiate_speculative";
const UPLOAD = "/v1/api/images/upload";
const SHOW = "/v1/api/current_user/show";
const TOKEN = "/v1/auth/token";

const ok: Reply = { status: 200, body: '{"data":{"id":"done"}}' };
const cutOk: Reply = { ...ok, cutAfter: 8 };

const token = (accessToken: string) => ({
  access_token: accessToken,
  token_type: "bearer",
  scope: "user",
  refresh_token: "refresh-token",
  expires_in: 86400,
});

const createSdk = (baseUrl: string, storedToken?: object) => {
  const tokenStore = new MemoryStore();
  if (storedToken) {
    tokenStore.setToken(storedToken as any);
  }
  return new SharetribeSdk({ clientId: "test-client-id", baseUrl, tokenStore } as any);
};

const message = { transactionId: "tx-1", content: "hello" } as any;
const booking = { processAlias: "booking/release-1", transition: "transition/request", params: {} } as any;

describe("a POST is not sent twice", () => {
  const closers: (() => Promise<void>)[] = [];
  const serve = async (
    routes: Record<string, (attempt: number, request: SeenRequest) => Reply>,
    port?: number
  ) => {
    const server = await startScriptedServer(routes, port);
    closers.push(server.close);
    return server;
  };

  beforeEach(() => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(closers.splice(0).map((close) => close()));
  });

  const writes: [string, string, (sdk: SharetribeSdk) => Promise<unknown>][] = [
    ["message", SEND, (sdk) => sdk.messages.send(message)],
    ["transaction", INITIATE, (sdk) => sdk.transactions.initiate(booking)],
    ["upload", UPLOAD, (sdk) => sdk.images.upload({ image: new Blob(["x"]) } as any)],
  ];

  it.each(writes)("%s: connection dropped without an answer", async (_name, path, send) => {
    const server = await serve({ [path]: () => "drop" });

    await expect(send(createSdk(server.url, token("valid")))).rejects.toMatchObject({
      name: "SharetribeApiError",
      status: undefined,
    });
    expect(server.at(path)).toHaveLength(1);
  });

  it.each(writes)("%s: connection dropped in the middle of the answer", async (_name, path, send) => {
    const server = await serve({ [path]: () => cutOk });

    // The status line had already arrived, so the error carries its status.
    await expect(send(createSdk(server.url, token("valid")))).rejects.toMatchObject({
      name: "SharetribeApiError",
      status: 200,
    });
    expect(server.at(path)).toHaveLength(1);
  });

  it("still sends a POST again when the first connection was refused", async () => {
    const placeholder = await startScriptedServer({});
    await placeholder.close();

    const sent = createSdk(placeholder.url, token("valid")).messages.send(message);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const server = await serve({ [SEND]: () => ok }, placeholder.port);

    await expect(sent).resolves.toMatchObject({ status: 200 });
    expect(server.at(SEND)).toHaveLength(1);
  });

  it("still sends a POST again when the host name could not be resolved", async () => {
    const lookup = jest.spyOn(dns, "lookup").mockImplementation(((_host: string, ...args: any[]) =>
      args[args.length - 1](
        Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN", syscall: "getaddrinfo" })
      )) as any);

    await expect(
      createSdk("http://api.example.com", token("valid")).messages.send(message)
    ).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  it("sends a rejected POST again after the token refresh, but not after a later drop", async () => {
    const server = await serve({
      [SEND]: (attempt) => (attempt === 1 ? { status: 401, body: "{}" } : "drop"),
      [TOKEN]: () => ({ status: 200, body: JSON.stringify(token("fresh")) }),
    });

    await expect(createSdk(server.url, token("stale")).messages.send(message)).rejects.toMatchObject({
      name: "SharetribeApiError",
    });
    expect(server.at(SEND).map((request) => request.authorization)).toEqual(["bearer stale", "bearer fresh"]);
    expect(server.at(SEND)[1].body).toBe(server.at(SEND)[0].body);
    expect(server.at(TOKEN)).toHaveLength(1);
  });

  // axios reports an answer that was cut off together with its response, so
  // unlike in 4.x no call is repeated in that case.
  it("repeats reading calls: dropped without an answer", async () => {
    const failFirst = (attempt: number) => (attempt === 1 ? "drop" : ok);
    const server = await serve({ [SHOW]: failFirst, [SPECULATE]: failFirst });
    const sdk = createSdk(server.url, token("valid"));

    await expect(sdk.currentUser.show()).resolves.toMatchObject({ status: 200 });
    await expect(sdk.transactions.initiateSpeculative(booking)).resolves.toMatchObject({ status: 200 });
    expect(server.at(SHOW)).toHaveLength(2);
    expect(server.at(SPECULATE)).toHaveLength(2);
    // The repeated body is the original one, not serialized twice.
    expect(server.at(SPECULATE)[1].body).toBe(server.at(SPECULATE)[0].body);
  });

  it("repeats the token request, then sends the POST once", async () => {
    const server = await serve({
      [TOKEN]: (attempt) =>
        attempt === 1 ? "drop" : { status: 200, body: JSON.stringify(token("fresh")) },
      [SEND]: () => ok,
    });

    await expect(createSdk(server.url).messages.send(message)).resolves.toMatchObject({ status: 200 });
    expect(server.at(TOKEN)).toHaveLength(2);
    expect(server.at(SEND)).toHaveLength(1);
  });

  it("repeats only reading calls when the reason is hidden, as in a browser", async () => {
    const sdk = createSdk("https://api.example.com", token("valid"));
    const transport = jest.fn((config: any) =>
      Promise.reject(new AxiosError("Network Error", AxiosError.ERR_NETWORK, config))
    );
    sdk.axios.defaults.adapter = transport;

    await expect(sdk.messages.send(message)).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(transport).toHaveBeenCalledTimes(1);

    transport.mockClear();
    await expect(sdk.currentUser.show()).rejects.toMatchObject({ name: "SharetribeApiError" });
    expect(transport).toHaveBeenCalledTimes(4);
  });
});

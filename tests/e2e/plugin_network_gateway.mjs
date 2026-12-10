import fs from "node:fs/promises";
import { once } from "node:events";
import http from "node:http";
import path from "node:path";

import { installApplication, nativePluginInput, openApplication } from "./plugin_applications.mjs";

const PLUGIN = "com.vibetable.e2e.network-gateway";
const OTHER = "com.vibetable.e2e.network-gateway-other";
const BINARY_LENGTH = 65536 + 257;
const SECRET_NAME = "synthetic-http-token";
const HOST_PLUGIN_REQUEST = "PluginSurfaceAPI: received isolated frame request; owner=Host/Go; worker=false";
const INVALID = "plugin_capability_invalid";
const upload = Buffer.alloc(BINARY_LENGTH);
for (let index = 0; index < upload.length; index++) {
  upload[index] = (index + Math.floor(index / 65536) * 37) & 255;
}

export async function listenGatewayFixture(redirectOrigin) {
  const requests = [];
  let expectedAuthorization;
  const server = http.createServer(async (request, response) => {
    const received = {
      path: request.url,
      method: request.method,
      correctAuthorization: expectedAuthorization !== undefined && request.headers.authorization === expectedAuthorization,
      hasAuthorization: Boolean(request.headers.authorization),
      hasCookie: Boolean(request.headers.cookie),
      hasProxyAuthorization: Boolean(request.headers["proxy-authorization"]),
      uploadBytes: 0,
      uploadMatches: false,
      closedBeforeEnd: false,
    };
    requests.push(received);
    response.on("close", () => { received.closedBeforeEnd = !response.writableEnded; });
    const read = [];
    try {
      for await (const chunk of request) {
        received.uploadBytes += chunk.length;
        if (received.uploadBytes > BINARY_LENGTH) {
          request.destroy();
          return;
        }
        read.push(chunk);
      }
    } catch (error) {
      if (request.destroyed) return;
      response.destroy(error);
      return;
    }
    received.uploadMatches = Buffer.concat(read).equals(upload);
    switch (request.url) {
      case "/binary":
        response.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Set-Cookie": "gateway-fixture=do-not-reuse",
        });
        response.write(upload.subarray(0, 65536));
        response.end(upload.subarray(65536));
        break;
      case "/redirect":
        response.writeHead(307, { Location: redirectOrigin + "/sink" }).end();
        break;
      case "/large-response":
        response.writeHead(200, { "Content-Length": String(32 * 1024 * 1024 + 1) });
        response.flushHeaders();
        break;
      case "/cancel":
      case "/timeout":
      case "/early-exit":
        response.writeHead(200, { "Content-Type": "application/octet-stream" });
        // Keep the next read pending until the real gateway closes the socket.
        response.write(upload.subarray(0, 32));
        break;
      case "/disconnect":
        request.socket.destroy();
        break;
      default:
        response.writeHead(422, { "Content-Type": "application/octet-stream" });
        response.end(upload.subarray(0, 8));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    requests,
    setExpectedSecret(secret) { expectedAuthorization = "Bearer " + secret; },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function waitForFixtureClose(service, route) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (service.requests.some(request => request.path === route && request.closedBeforeEnd)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("gateway did not close the fixture response for " + route);
}

function containsSecret(contents, secret) {
  return contents.includes(Buffer.from(secret)) || contents.includes(Buffer.from(secret, "utf16le"));
}

async function includesSecret(directory, secret) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(?:jsonl?|log|txt)$/i.test(entry.name)) continue;
    const contents = await fs.readFile(path.join(directory, entry.name));
    if (containsSecret(contents, secret)) return true;
  }
  return false;
}

export async function runPluginNetworkGateway(page, recorder, runtime) {
  // The product runner places local-data directly inside Host's readiness directory.
  const hostTracePath = path.join(path.dirname(runtime.dataRoot), "vibetable-trace.log");
  const capture = await listenGatewayFixture();
  try {
    const service = await listenGatewayFixture(capture.origin);
    let syntheticSecret;
    let consoleLeak = false;
    const observeConsole = message => {
      if (syntheticSecret && message.text().includes(syntheticSecret)) consoleLeak = true;
    };
    page.on("console", observeConsole);
    try {
      await installApplication(page, runtime, "network-gateway", PLUGIN);
      await installApplication(page, runtime, "network-gateway-other", OTHER);
      let frame = await openApplication(page, PLUGIN);
      let serial = 0;
      const start = async command => {
        const key = "network-" + (++serial);
        await frame.evaluate(({ key, command }) => { void window.qaGateway.run(key, command); }, { key, command });
        return key;
      };
      const result = async key => {
        await frame.waitForFunction(key => Object.hasOwn(window.qaGateway.results, key), key, { timeout: 30000 });
        return frame.evaluate(key => window.qaGateway.results[key], key);
      };
      const run = async command => result(await start(command));
      const value = async command => {
        const receipt = await run(command);
        if (!receipt.ok) throw new Error("gateway fixture action " + command.action + " failed: " + receipt.code);
        return receipt.value;
      };
      const configure = async (name, origin, allow, stage) => {
        const pending = await start({ action: "configure", name, origin });
        const approval = await nativePluginInput(runtime, "click", allow ? "plugin-service-approve" : "plugin-service-cancel", stage, origin);
        recorder.check("service origin matches the real owned WPF dialog before " + stage,
          approval.status === "completed" && approval.input === "SendInput" && approval.boundOrigin === origin,
          { approval });
        return result(pending);
      };
      const rejected = await configure("declined", capture.origin, false, "network-declined");
      recorder.check("declining first-time approval cancels service configuration",
        !rejected.ok && rejected.code === "plugin_cancel_requested");
      const configured = await configure("binary", service.origin, true, "network-approved");
      recorder.check("service configuration returns only ID and approved origin",
        configured.ok && typeof configured.value.serviceId === "string" && configured.value.origin === service.origin
        && Object.keys(configured.value).sort().join(",") === "origin,serviceId");
      const { serviceId } = configured.value;
      // The fixture derives the dummy value locally so Playwright never receives it as an action argument.
      syntheticSecret = "vibetable-e2e-" + serviceId;
      service.setExpectedSecret(syntheticSecret);
      const reused = await value({ action: "configure", name: "binary", origin: service.origin });
      recorder.check("approved origin reuses the same service ID without another input", reused.serviceId === serviceId);
      const beforeSet = (await fs.stat(hostTracePath)).size;
      const secret = await value({ action: "set", serviceId, name: SECRET_NAME });
      const afterSet = await fs.readFile(hostTracePath);
      recorder.check("the real Host trace records frame request metadata during credential registration",
        afterSet.subarray(beforeSet).includes(HOST_PLUGIN_REQUEST));
      recorder.check("secrets expose only an opaque write/delete API and ordinary storage has no key",
        typeof secret.secretRef === "string" && Object.keys(secret).join(",") === "secretRef"
        && !JSON.stringify(secret).includes(syntheticSecret)
        && (await frame.evaluate(() => window.qaGateway.secretApis.join(","))) === "delete,set"
        && (await value({ action: "storage", key: SECRET_NAME })).absent);
      const authorization = { authorization: { secretRef: secret.secretRef, prefix: "Bearer " } };
      const post = (route, options = {}) => ({
        action: "request",
        input: { serviceId, url: service.origin + route, method: "POST", headers: authorization },
        ...options,
      });
      const binary = await value(post("/binary", { uploadBytes: BINARY_LENGTH }));
      recorder.check("ordinary POST streams identical non-text bytes across the 64 KiB upload/download boundary",
        binary.status === 200 && binary.mediaType === "application/octet-stream" && binary.exact
        && binary.downloaded === BINARY_LENGTH && binary.maxChunk <= 65536
        && !binary.exposedAuthorization && service.requests.length === 1
        && service.requests[0].method === "POST" && service.requests[0].uploadBytes === BINARY_LENGTH
        && service.requests[0].uploadMatches && service.requests[0].correctAuthorization,
        { binary, observed: service.requests[0] });
      const nonSuccess = await value(post("/failure"));
      const redirect = await value(post("/redirect"));
      const foreignOrigin = await run({
        action: "request",
        input: { ...post("/redirect").input, url: capture.origin + "/sink" },
      });
      recorder.check("HTTP errors remain readable and protected credentials never reach a redirect or unapproved origin",
        nonSuccess.status === 422 && nonSuccess.exact && nonSuccess.downloaded === 8
        && redirect.status === 307 && !foreignOrigin.ok && foreignOrigin.code === INVALID
        && capture.requests.length === 0 && service.requests.filter(request => request.path === "/redirect").length === 1
        && service.requests.every(request => !request.hasCookie && !request.hasProxyAuthorization),
        { nonSuccess, redirect, foreignOrigin, redirectTargetCount: capture.requests.length });
      const tooLarge = await run(post("/overflow", { uploadBytes: 16 * 1024 * 1024 + 1 }));
      recorder.check("upload exceeding 16 MiB never reaches the service",
        !tooLarge.ok && tooLarge.code === "plugin_message_too_large" && !service.requests.some(request => request.path === "/overflow"),
        { tooLarge });
      const largeResponse = await run(post("/large-response"));
      await waitForFixtureClose(service, "/large-response");
      recorder.check("download declared above 32 MiB is refused and the connection closes",
        !largeResponse.ok && largeResponse.code === "plugin_message_too_large", { largeResponse });
      const cancellation = await start(post("/cancel"));
      await frame.waitForFunction(key => window.qaGateway.reads[key] > 0, cancellation, { timeout: 10000 });
      await frame.evaluate(key => window.qaGateway.cancel(key), cancellation);
      const cancelled = await result(cancellation);
      await waitForFixtureClose(service, "/cancel");
      const timedOut = await run(post("/timeout", { input: { ...post("/timeout").input, timeoutMs: 3000 } }));
      await waitForFixtureClose(service, "/timeout");
      const early = await value(post("/early-exit", { earlyExit: true }));
      await waitForFixtureClose(service, "/early-exit");
      const disconnected = await run(post("/disconnect"));
      recorder.check("abort, timeout, iterator exit and connection failure close without replaying POST",
        !cancelled.ok && cancelled.code === "plugin_cancel_requested"
        && !timedOut.ok && timedOut.code === "plugin_timeout"
        && early.status === 200 && early.downloaded === 32
        && !disconnected.ok && disconnected.code === "plugin_request_failed"
        && ["/cancel", "/timeout", "/early-exit", "/disconnect"].every(route =>
          service.requests.filter(request => request.path === route && request.method === "POST").length === 1),
        { cancelled, timedOut, early, disconnected });
      await page.getByTestId("plugin-app-return").click();
      frame = await openApplication(page, OTHER);
      const foreignService = await run(post("/foreign-service"));
      const foreignSecret = await run({ action: "delete", serviceId, secretRef: secret.secretRef });
      recorder.check("another installed plugin cannot use or delete the approved reference",
        !foreignService.ok && foreignService.code === INVALID && !foreignSecret.ok && foreignSecret.code === INVALID
        && !service.requests.some(request => request.path === "/foreign-service"),
        { foreignService, foreignSecret });
      await page.getByTestId("plugin-app-return").click();
      frame = await openApplication(page, PLUGIN);
      const reopened = await value(post("/after-reopen"));
      recorder.check("the original installation can use its credential after reopening its surface",
        reopened.status === 422 && service.requests.some(request => request.path === "/after-reopen" && request.correctAuthorization));
      const deleted = await value({ action: "delete", serviceId, secretRef: secret.secretRef });
      const revoked = await run(post("/deleted"));
      recorder.check("deleted reference is unusable before any outbound request",
        deleted.deleted === true && !revoked.ok && revoked.code === INVALID
        && !service.requests.some(request => request.path === "/deleted"), { deleted, revoked });
      await page.getByTestId("plugin-app-return").click();
    } finally {
      page.off("console", observeConsole);
      await service.close();
      await fs.writeFile(path.join(runtime.evidenceDir, "52-network-gateway.json"),
        JSON.stringify({ service: service.requests, redirectTarget: capture.requests }, null, 2));
      if (syntheticSecret) {
        const [logLeak, evidenceLeak, hostTrace] = await Promise.all([
          includesSecret(path.join(runtime.dataRoot, "logs"), syntheticSecret),
          includesSecret(runtime.evidenceDir, syntheticSecret),
          fs.readFile(hostTracePath),
        ]);
        const hostTraceLeak = containsSecret(hostTrace, syntheticSecret);
        recorder.check("the synthetic credential is absent from renderer console, Host trace, runtime logs and text evidence",
          !consoleLeak && !hostTraceLeak && !logLeak && !evidenceLeak,
          { consoleLeak, hostTraceLeak, logLeak, evidenceLeak });
      }
    }
  } finally {
    await capture.close();
  }
}

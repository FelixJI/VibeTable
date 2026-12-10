import { createSurfaceClient } from "@vibetable/plugin-sdk";

const client = createSurfaceClient(window.name);
const results: Record<string, unknown> = {};
const controllers = new Map<string, AbortController>();
const reads: Record<string, number> = {};
const byteAt = (index: number) => (index + Math.floor(index / 65536) * 37) & 255;

type NetworkInput = Parameters<typeof client.network.request>[0];
type Command =
  | { action: "configure"; name: string; origin: string }
  | { action: "set"; serviceId: string; name: string }
  | { action: "storage"; key: string }
  | { action: "delete"; serviceId: string; secretRef: string }
  | { action: "request"; input: NetworkInput; uploadBytes?: number; earlyExit?: boolean };

async function execute(key: string, command: Command) {
  switch (command.action) {
    case "configure":
      return client.services.configure({ name: command.name, origin: command.origin });
    case "set":
      return client.secrets.set({
        serviceId: command.serviceId,
        name: command.name,
        value: "vibetable-e2e-" + command.serviceId,
      });
    case "storage":
      return { absent: (await client.storage.get(command.key)) === null };
    case "delete":
      return client.secrets.delete({ serviceId: command.serviceId, secretRef: command.secretRef });
    case "request": {
      const controller = new AbortController();
      controllers.set(key, controller);
      const body = command.uploadBytes === undefined ? undefined : new Uint8Array(command.uploadBytes);
      if (body) {
        for (let index = 0; index < body.length; index++) body[index] = byteAt(index);
      }
      try {
        const response = await client.network.request({ ...command.input, body }, { signal: controller.signal });
        let downloaded = 0;
        let maxChunk = 0;
        let exact = true;
        try {
          for await (const bytes of response.body) {
            maxChunk = Math.max(maxChunk, bytes.length);
            exact &&= bytes.every((byte, index) => byte === byteAt(downloaded + index));
            downloaded += bytes.length;
            reads[key] = downloaded;
            if (command.earlyExit) break;
          }
          return {
            status: response.status,
            mediaType: Object.entries(response.headers).find(([name]) => name.toLowerCase() === "content-type")?.[1],
            downloaded,
            maxChunk,
            exact,
            exposedAuthorization: Object.keys(response.headers).some(name => name.toLowerCase() === "authorization"),
          };
        } finally {
          await response.close();
        }
      } finally {
        controllers.delete(key);
      }
    }
  }
}

Object.assign(window, {
  qaGateway: {
    results,
    reads,
    secretApis: Object.keys(client.secrets).sort(),
    cancel: (key: string) => controllers.get(key)?.abort(),
    async run(key: string, command: Command) {
      try {
        results[key] = { ok: true, value: await execute(key, command) };
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        results[key] = { ok: false, code: typeof code === "string" && /^plugin_[a-z_]+$/.test(code) ? code : "unexpected_error" };
      }
    },
  },
});
window.addEventListener("pagehide", () => client.dispose(), { once: true });
document.querySelector("#status")!.textContent = "ready";

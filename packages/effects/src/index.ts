import { effectReceiptSchema } from "@continuum/contracts";
import type { EffectReceipt, EffectRequest } from "@continuum/contracts";

export class EffectTransportError extends Error {}
export type EffectSettings = { port: number; token: string };

export function getEffectSettings(
  env: NodeJS.ProcessEnv,
): EffectSettings | undefined {
  const token = env.MOCK_EFFECT_TOKEN;
  if (!token) return undefined;
  const port = Number(env.MOCK_EFFECT_PORT || 4010);
  if (
    !/^[!-~]{32,256}$/.test(token) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(
      "Set MOCK_EFFECT_TOKEN to a generated token and MOCK_EFFECT_PORT to a valid port.",
    );
  }
  return { port, token };
}

export function effectClient(settings: EffectSettings) {
  async function send(
    path: "dispatch" | "reconcile",
    request: EffectRequest,
    signal?: AbortSignal,
  ) {
    const deadline = AbortSignal.timeout(5000);
    try {
      const response = await fetch(
        `http://127.0.0.1:${settings.port}/${path}`,
        {
          method: "POST",
          redirect: "error",
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: {
            authorization: `Bearer ${settings.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(request),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Mock service request failed");
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Missing mock response");
      const chunks: Uint8Array[] = [];
      let length = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.length;
        if (length > 2048) {
          await reader.cancel();
          throw new Error("Oversized mock response");
        }
        chunks.push(part.value);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        receipt?: unknown;
      };
      if (parsed.receipt === null && path === "reconcile") return null;
      const receipt = effectReceiptSchema.parse(parsed.receipt);
      if (
        receipt.key !== request.key ||
        receipt.generation !== request.generation
      )
        throw new Error("Mismatched mock receipt");
      return receipt;
    } catch {
      throw new EffectTransportError(
        "The mock effect outcome could not be verified.",
      );
    }
  }
  return {
    async dispatch(
      request: EffectRequest,
      signal: AbortSignal,
    ): Promise<EffectReceipt> {
      const receipt = await send("dispatch", request, signal);
      if (!receipt)
        throw new EffectTransportError("Missing mock effect receipt.");
      return receipt;
    },
    reconcile: (request: EffectRequest) => send("reconcile", request),
  };
}
export type EffectClient = ReturnType<typeof effectClient>;

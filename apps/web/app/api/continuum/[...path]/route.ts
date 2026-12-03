import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const hostPattern = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const uuid = "[0-9a-f-]{36}";
const run = "v1/runs/" + uuid;
const rules = {
  GET: new RegExp(
    "^(?:health/ready|v1/runs|" +
      run +
      "(?:/(?:events|stream|checkpoints|replay|compare))?|v1/checkpoints/" +
      uuid +
      "/(?:files|file|compare))$",
    "i",
  ),
  POST: new RegExp(
    "^(?:v1/runs|" +
      run +
      "/(?:pause|resume|cancel|fork|effects/" +
      uuid +
      "/resolve))$",
    "i",
  ),
};
const bodyLimit = 32 * 1024;

function failure(status: number, code: string, message: string) {
  return Response.json(
    { code, message },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

async function proxy(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  const write = request.method === "POST";
  if (
    !host ||
    !hostPattern.test(host) ||
    (origin !== null && origin !== "http://" + host) ||
    (write && (!origin || request.headers.get("x-continuum-request") !== "1"))
  ) {
    return failure(
      403,
      "LOCAL_ORIGIN_REQUIRED",
      "Use the debugger from its loopback address.",
    );
  }

  const path = (await context.params).path.join("/");
  if (!rules[write ? "POST" : "GET"].test(path))
    return failure(404, "NOT_FOUND", "Debugger route not found.");

  const token = process.env.API_AUTH_TOKEN ?? "";
  const needsToken = path !== "health/ready";
  const port = Number(process.env.API_PORT || "4000");
  if (
    (needsToken && !/^[!-~]{32,256}$/.test(token)) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return failure(
      503,
      "DEBUGGER_CONFIG",
      "Configure the local API port and token.",
    );

  const headers = new Headers();
  if (needsToken) headers.set("Authorization", "Bearer " + token);
  for (const name of ["content-type", "idempotency-key", "last-event-id"]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }

  try {
    let body: Uint8Array<ArrayBuffer> | undefined;
    if (write && request.body) {
      const chunks: Uint8Array[] = [];
      let length = 0;
      const reader = request.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > bodyLimit) {
            await reader.cancel();
            return failure(413, "VALIDATION", "Request body is too large.");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      body = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }

    const upstream = await fetch(
      "http://127.0.0.1:" + port + "/" + path + request.nextUrl.search,
      {
        method: request.method,
        headers,
        body,
        signal: request.signal,
        cache: "no-store",
        redirect: "error",
      },
    );
    const responseHeaders = new Headers({
      "X-Content-Type-Options": "nosniff",
    });
    for (const name of ["cache-control", "content-type", "x-accel-buffering"]) {
      const value = upstream.headers.get(name);
      if (value !== null) responseHeaders.set(name, value);
    }
    return new Response(upstream.body, {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch {
    return failure(
      503,
      "API_UNAVAILABLE",
      "The local Continuum API is unavailable.",
    );
  }
}

export const GET = proxy;
export const POST = proxy;

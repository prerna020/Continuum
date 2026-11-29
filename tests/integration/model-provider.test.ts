import { getRemoteSettings, openAiCompatible } from "@continuum/providers";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";

it("posts Chat Completions tool schemas and preserves provider correlation and observed usage", async ({
  onTestFinished,
}) => {
  let observed:
    { path?: string; authorization?: string; body: unknown } | undefined;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    observed = {
      path: request.url,
      authorization: request.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString()),
    };
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "Inspecting.",
              tool_calls: [
                {
                  id: "wire_2",
                  type: "function",
                  function: {
                    name: "run_tests",
                    arguments: '{"profile":"calculator"}',
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      }),
    );
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Model fixture socket missing");
  const settings = getRemoteSettings({
    MODEL_BASE_URL: `http://127.0.0.1:${address.port}/v1/`,
    MODEL_NAME: "local-test",
    MODEL_API_KEY: "transport-fixture",
  });
  if (!settings) throw new Error("Model fixture has no settings");

  const turn = await openAiCompatible(settings).requestTurn({
    task: "Repair the fixture",
    signal: new AbortController().signal,
    messages: [
      {
        role: "assistant",
        turn: {
          kind: "model",
          usage: null,
          text: null,
          calls: [
            {
              providerCallId: "wire_1",
              action: {
                kind: "read_file",
                path: "calculator.mjs",
                offset: 0,
                limit: 16,
              },
            },
          ],
        },
      },
      {
        role: "tool",
        providerCallId: "wire_1",
        result: {
          kind: "read_file",
          data: Buffer.from("hello").toString("base64"),
          truncated: false,
        },
      },
    ],
  });
  expect(turn).toMatchObject({
    calls: [
      {
        providerCallId: "wire_2",
        action: { kind: "run_tests", profile: "calculator" },
      },
    ],
    usage: { inputTokens: 30, outputTokens: 10 },
  });
  expect(observed).toMatchObject({
    path: "/v1/chat/completions",
    authorization: "Bearer transport-fixture",
    body: {
      model: "local-test",
      tool_choice: "required",
      max_completion_tokens: 512,
      stream: false,
      messages: [
        expect.any(Object),
        { role: "user", content: "Repair the fixture" },
        { role: "assistant", tool_calls: [{ id: "wire_1" }] },
        {
          role: "tool",
          tool_call_id: "wire_1",
          content: expect.stringContaining("hello"),
        },
      ],
      tools: expect.arrayContaining([
        {
          type: "function",
          function: expect.objectContaining({ name: "read_file" }),
        },
      ]),
    },
  });
});

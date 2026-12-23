import assert from 'node:assert/strict';
import test from 'node:test';
import { readCompletion, validateStreamedVariables } from './stream';
import { callWithResolvedApi } from './call';
import {
  apiPresetFromDraft,
  apiPresetDraftFromPreset,
  createEmptyApiPresetDraft,
  buildChatCompletionPayload,
} from './api-preset-utils';
import { ApiConfigSchema } from '../tasks/schema';

const stats = () => ({ started: Date.now(), last: 0, text: 0, reasoning: 0 });
function frame(content: string, finish_reason: string | null = null) {
  return 'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason }] }) + '\r\n\r\n';
}
const end = 'data: [DONE]\n\n';
const answer = '{"analysis":"测试","patch":[]}';
test('UTF-8 split at every byte, CRLF, comments, reasoning, stop, usage, DONE', async () => {
  const s =
    ': ping\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"想"}}]}\n\n' +
    frame('世界') +
    frame('🌏', 'stop') +
    'data: {"choices":[]}\n\n' +
    end;
  const body = new ReadableStream({
    start(c) {
      for (const b of new TextEncoder().encode(s)) c.enqueue(Uint8Array.of(b));
      c.close();
    },
  });
  assert.deepEqual(await readCompletion(new Response(body), stats()), { content: '世界🌏', reasoningContent: '想' });
});
for (const [label, body] of Object.entries({
  disconnect: frame(answer),
  length: frame(answer, 'length') + end,
  invalid: 'data: {\n\n',
  empty: end,
  error: 'data: {"error":{"code":500}}\n\n',
  normalJSON: answer,
  filtered: frame('hi', 'content_filter'),
})) {
  test('reject ' + label, async () => {
    await assert.rejects(readCompletion(new Response(body), stats()));
  });
}
test('stop without DONE and DONE without stop', async () => {
  for (const s of [frame(answer, 'stop'), frame(answer) + end])
    assert.equal((await readCompletion(new Response(s), stats())).content, answer);
});
test('abort and HTTP error', async () => {
  await assert.rejects(readCompletion(new Response('bad', { status: 502 }), stats()), /502/);
  await assert.rejects(readCompletion(new Response(frame(answer) + end), stats(), AbortSignal.abort()), {
    name: 'AbortError',
  });
});
test('reject truncated reports, allow missing-world empty updates', () => {
  assert.equal(validateStreamedVariables(answer), answer);
  assert.throws(() => validateStreamedVariables(answer.slice(0, -1)));
  assert.throws(
    () =>
      validateStreamedVariables(JSON.stringify({ analysis: '刊报日期：2024年 <世界状态摘要 world="x">', patch: [] })),
    /未完成/,
  );
});
test('old configs stay non-streaming and preset editing persists choice', () => {
  assert.equal(buildChatCompletionPayload([], ApiConfigSchema.parse({})).stream, false);
  const p = apiPresetFromDraft({ ...createEmptyApiPresetDraft(), stream: true });
  assert.equal(apiPresetDraftFromPreset(p).stream, true);
  assert.equal(buildChatCompletionPayload([], p.apiConfig).stream, true);
});
test('only the ST backend receives the POST, structured parameters retained, no raw fallback', async () => {
  const apiConfig = ApiConfigSchema.parse({
    url: 'https://invalid.example',
    model: 'test',
    stream: true,
    bodyParams: 'response_format:\n  type: json_object',
  });
  let calls = 0;
  const parent = {
    SillyTavern: {
      getContext: () => ({
        getRequestHeaders: () => ({ 'X-CSRF-Token': 'test' }),
        ChatCompletionService: {
          processRequest() {
            throw Error('unexpected');
          },
        },
      }),
    },
    fetch: async (path: string, opts: RequestInit) => {
      assert.equal(path, '/api/backends/chat-completions/generate');
      const payload = JSON.parse(String(opts.body));
      assert.equal(payload.stream, true);
      assert.match(payload.custom_include_body, /json_object/);
      calls++;
      return new Response(frame(answer) + (calls === 1 ? end : ''));
    },
  };
  const old = globalThis.window;
  try {
    Object.assign(globalThis, { window: { parent } });
    const result = await callWithResolvedApi([], { apiConfig }, 'test');
    assert.equal(result.content, answer);
    assert.equal(result.streamed, true);
    await assert.rejects(callWithResolvedApi([], { apiConfig }, 'test'), /提前结束/);
    assert.equal(calls, 2);
  } finally {
    Object.assign(globalThis, { window: old });
  }
});

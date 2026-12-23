import type { ApiCallResult } from './call';

export type StreamStats = { text: number; reasoning: number; last: number; started: number };

export function formatStreamStats(s: StreamStats): string {
  const now = Date.now();
  return `${Math.floor((now - s.started) / 1000)}s · 推理 ${s.reasoning} 字 · 正文 ${s.text} 字 · ${s.last ? Math.floor((now - s.last) / 1000) + 's 前收到数据' : '等待首包'}`;
}

// ST's generator treats EOF and [DONE] alike. Consume the same backend's SSE
// directly so a broken connection cannot be mistaken for a completed patch.
export async function readCompletion(
  response: Response,
  stats: StreamStats,
  signal?: AbortSignal,
): Promise<ApiCallResult> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`酒馆 HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '',
    content = '',
    reasoning = '',
    stopped = false,
    done = false;
  let lines: string[] = [];
  function dispatch() {
    if (!lines.length) return;
    const data = lines.join('\n').trim();
    lines = [];
    if (!data) return;
    if (data === '[DONE]') {
      done = true;
      return;
    }
    let frame;
    try {
      frame = JSON.parse(data);
    } catch {
      throw new Error('流式数据帧不是合法 JSON');
    }
    if (frame?.error) {
      const code = String(frame.error.code ?? '');
      throw new Error('上游返回流式错误' + (/^[a-z0-9_-]{1,32}$/i.test(code) ? ' ' + code : ''));
    }
    const choice = frame?.choices?.find((c: { index?: number }) => (c.index ?? 0) === 0);
    if (!choice) return;
    const delta = choice.delta ?? {};
    const text = delta.content ?? '';
    const thought = delta.reasoning_content ?? delta.reasoning ?? '';
    if (typeof text !== 'string' || typeof thought !== 'string') throw new Error('流式增量类型异常');
    if (stopped && (text || thought)) throw new Error('收到结束标记后的额外正文');
    content += text;
    reasoning += thought;
    stats.text = content.length;
    stats.reasoning = reasoning.length;
    if (choice.finish_reason) {
      if (choice.finish_reason !== 'stop')
        throw new Error('生成未正常完成：' + String(choice.finish_reason).slice(0, 40));
      stopped = true;
    }
  }
  function line(value: string) {
    if (!value) dispatch();
    else if (value.startsWith('data:')) lines.push(value.slice(5).replace(/^ /, ''));
    else if (value.trimStart().startsWith('{')) throw new Error('收到普通 JSON，检查渠道是否支持流式或关闭流式开关');
  }
  try {
    while (!done) {
      signal?.throwIfAborted();
      const packet = await reader.read();
      signal?.throwIfAborted();
      if (packet.value?.length) stats.last = Date.now();
      pending += decoder.decode(packet.value, { stream: !packet.done });
      const parts = pending.split(/\r?\n/);
      pending = parts.pop() ?? '';
      for (const part of parts) {
        line(part);
        if (done) break;
      }
      if (packet.done) {
        if (!done) {
          line(pending);
          dispatch();
        }
        break;
      }
    }
    if (!done && !stopped) throw new Error('连接提前结束，未收到 stop 或 [DONE]');
    if (!content.trim()) throw new Error('没有收到正文');
    return { content: content.trim(), ...(reasoning.trim() ? { reasoningContent: reasoning.trim() } : {}) };
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function streamFromTavern(body: Record<string, unknown>, generationId: string, signal?: AbortSignal) {
  const host = window.parent as Window & {
    SillyTavern?: { getContext(): { getRequestHeaders(): Record<string, string> } };
  };
  const stats: StreamStats = { started: Date.now(), last: 0, text: 0, reasoning: 0 };
  const match = /^post-process-(.+?)-\d+-(\d+)(?:-route-|$)/.exec(generationId);
  function paint(clear = false) {
    if (!match) return;
    for (const node of host.document.querySelectorAll<HTMLElement>('[data-acu-stream]')) {
      if (node.dataset.acuStream === match[1])
        node.textContent = clear ? '' : `第 ${Number(match[2]) + 1} 次 · ${formatStreamStats(stats)}`;
    }
  }
  const timer = setInterval(paint, 500);
  try {
    const headers = host.SillyTavern?.getContext().getRequestHeaders?.();
    if (!headers) throw new Error('酒馆未提供请求头接口');
    const response = await host.fetch('/api/backends/chat-completions/generate', {
      method: 'POST',
      headers,
      cache: 'no-cache',
      signal,
      body: JSON.stringify({ use_sysprompt: true, ...body, stream: true }),
    });
    return { ...(await readCompletion(response, stats, signal)), streamed: true };
  } catch (error) {
    if (signal?.aborted) throw error;
    const msg = error instanceof Error ? error.message : '网络连接异常';
    throw new Error(`流式请求失败（${formatStreamStats(stats)}）· ${msg}`);
  } finally {
    clearInterval(timer);
    paint(true);
  }
}

// Transport completion alone cannot guarantee a whole structured response.
export function validateStreamedVariables(content: string): string {
  const json = content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('流式变量 JSON 不完整或格式错误，未写入');
  }
  if (typeof value?.analysis !== 'string' || !value.analysis.trim() || !Array.isArray(value.patch)) {
    throw new Error('流式变量回复缺少有效 analysis 或 patch，未写入');
  }
  // An absent world can legitimately yield []. Only reject an unfinished report
  // that explicitly identified an existing publication date.
  if (
    !value.patch.length &&
    /刊报日期.{0,25}\d{4}年/.test(value.analysis) &&
    /<世界状态摘要\s+world=/.test(value.analysis) &&
    !/Step\s*9\s*[:：]\s*变量更新规划/i.test(value.analysis)
  ) {
    throw new Error('世界简报未完成且 patch 为空，未写入');
  }
  return json;
}

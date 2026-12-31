import { getActiveRequests, statsEmitter } from "@/lib/usageDb";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, onAbort: null, send: null, sendPending: null };

  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    signal?.removeEventListener("abort", state.onAbort);
    if (state.send) statsEmitter.off("update", state.send);
    if (state.sendPending) statsEmitter.off("pending", state.sendPending);
    clearInterval(state.keepalive);
  };

  const stream = new ReadableStream({
    async start(controller) {
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      state.send = async () => {
        if (state.closed) return;
        try {
          const live = await getActiveRequests();
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(live)}\n\n`));
        } catch {
          cleanup();
        }
      };

      state.sendPending = state.send;

      await state.send();
      if (state.closed) return;

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.sendPending);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          cleanup();
        }
      }, 25000);
    },

    cancel: cleanup,
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
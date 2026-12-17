// Runs a regex against text in an isolated worker so the broker can terminate runaway patterns.
const ctx = self as any;
ctx.onmessage = (ev: MessageEvent) => {
  const { pattern, flags, text } = ev.data as { pattern: string; flags: string; text: string };
  try { ctx.postMessage({ ok: true, matched: new RegExp(pattern, flags).test(text) }); }
  catch (e) { ctx.postMessage({ ok: false, error: String(e) }); }
};

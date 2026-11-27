// The compiler's thread. `compile` is a synchronous WebAssembly call that holds whichever thread runs it for as long as the type checker takes, and `run` is much the same behind a promise — so both happen here, off the page, and the page only ever hears about them through messages. Each request is `{ id, source }`; the answers are `{ id, kind: "phase", event }` around every step and one `{ id, kind: "done", result }` at the end, in the shape loader.js hands the page — less the wording of a failure, which loader.js supplies.

let modulePromise = null;

const WASM = "/curios/js/curios_js_bg.wasm";

// Count the decoded bytes as they pass to WebAssembly, preserving streaming compilation. The release fetch writes their total beside the wasm; an uncompressed response's Content-Length also works if that metadata is unavailable. With neither, loading still works, but only its completion can be reported.
async function compilerResponse(onPhase) {
  const [response, size] = await Promise.all([
    fetch(WASM),
    fetch(`${WASM}.json`).then((response) => response.ok ? response.json() : null).catch(() => null),
  ]);
  if (!response.ok) throw new Error(`Couldn't fetch ${WASM}: ${response.status} ${response.statusText}`);

  const recorded = Number(size?.bytes);
  const total = Number.isSafeInteger(recorded) && recorded > 0
    ? recorded
    : response.headers.has("Content-Encoding") ? 0 : Number(response.headers.get("Content-Length"));
  if (!response.body) return response;
  const measurable = Number.isSafeInteger(total) && total > 0;

  let received = 0;
  let percent = 0;
  const progress = new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength;
      // Only EOF earns 100%, and only a changed integer needs a message to the page.
      const next = measurable ? Math.min(99, Math.floor(received / total * 100)) : 0;
      if (next > percent) {
        percent = next;
        onPhase({ phase: "progress", step: "load", percent });
      }
      controller.enqueue(chunk);
    },
    flush() {
      onPhase({ phase: "progress", step: "load", percent: 100 });
    },
  });
  return new Response(response.body.pipeThrough(progress), { headers: response.headers });
}

// Every step announces its beginning and its timed end; the compiler download also sends `{ phase: "progress", step: "load", percent }` as bytes arrive. The page draws a breadcrumb from those events — finished steps behind, the one in play on the end.
function loadModule(onPhase) {
  if (modulePromise) return modulePromise;

  // Only the request that starts the load narrates it. One that arrives mid-load waits on the same promise and its line starts at the compile, which is the truth of what that request paid for.
  modulePromise = (async () => {
    onPhase({ phase: "begin", step: "load" });
    const loadStart = performance.now();
    const mod = await import("/curios/js/curios_js.js");
    // The response names the wasm explicitly rather than relying on a default path the release's wasm-bindgen bundle omits. Passing it through init keeps the bundle's streaming instantiation and its fallback intact.
    await mod.default({ module_or_path: await compilerResponse(onPhase) });
    onPhase({ phase: "end", step: "load", ms: performance.now() - loadStart });

    // The first compile pays whatever the module defers until it is asked for real work. Spending that on a throwaway program keeps it out of the number reported for the program you actually wrote — and it is a wait worth naming, because on a cold page it is long enough to see.
    onPhase({ phase: "begin", step: "warm" });
    const warmStart = performance.now();
    try {
      mod.compile("/std/Io/pure(())");
    } catch {}
    onPhase({ phase: "end", step: "warm", ms: performance.now() - warmStart });

    return mod;
  })().catch((error) => {
    modulePromise = null;
    throw error;
  });

  return modulePromise;
}

const utf8 = new TextDecoder();

// Failures leave here as the bare cause and the step it struck; loader.js words them for the pane, so each sentence is written in one place.
const describe = (error) => error?.message || String(error);

async function compileAndReport(source, onPhase) {
  const loadStart = performance.now();
  let mod;
  try {
    mod = await loadModule(onPhase);
  } catch (error) {
    return { ok: false, phase: "load", ms: performance.now() - loadStart, error: describe(error) };
  }

  onPhase({ phase: "begin", step: "compile" });
  const t1 = performance.now();
  // What comes back is `{ program, foreigns }`, the module beside the rows its `foreign` declarations state, and `run` takes the pair whole because it holds each hook to its row. The page is only ever interested in the module, so that is all that leaves this function.
  let compiled;
  try {
    compiled = mod.compile(source);
  } catch (error) {
    const ms = performance.now() - t1;
    // A refusal is thrown as its report's runs, `{ text, role }` each, `role` the name of the role the terminal paints the text in: they go to the page as they came, for the pane to paint, and joined as the report's plain text. Anything else thrown is the compiler failing rather than refusing, and reads as itself.
    if (Array.isArray(error)) return { ok: false, phase: "compile", ms, runs: error, error: error.map(({ text }) => text).join("") };
    return { ok: false, phase: "compile", ms, error: String(error) };
  }
  const bytes = compiled.program;
  onPhase({ phase: "end", step: "compile", ms: performance.now() - t1 });

  onPhase({ phase: "begin", step: "run" });
  const t2 = performance.now();
  let outcome;
  try {
    outcome = await mod.run(compiled, undefined);
  } catch (error) {
    return { ok: false, phase: "run", ms: performance.now() - t2, error: describe(error) };
  }
  // The size rides along with the run's timing because that is where the page reads it out: one crumb for how much WebAssembly ran and how long it took.
  onPhase({ phase: "end", step: "run", ms: performance.now() - t2, bytes: bytes.length });

  const run = {
    stdout: utf8.decode(outcome.stdout),
    stderr: utf8.decode(outcome.stderr),
    exitCode: outcome.exitCode,
    trap: outcome.trap,
  };

  // The timings have all been sent as they happened; what is left for the end is what the pane needs.
  return { ok: true, bytes, run };
}

// Every request is answered, whatever happens. Each step guards its own call into the module, but anything that throws past those guards — a release whose module answers in a shape this file no longer expects, say — would reject this handler, and a rejection inside a worker reaches nobody: the page would wait on the request for ever, with Run stuck on "Running…".
self.addEventListener("message", async ({ data: { id, source } }) => {
  try {
    const result = await compileAndReport(source, (event) => self.postMessage({ id, kind: "phase", event }));
    self.postMessage({ id, kind: "done", result }, result.ok ? [result.bytes.buffer] : []);
  } catch (error) {
    self.postMessage({ id, kind: "done", result: { ok: false, phase: "internal", error: describe(error) } });
  }
});

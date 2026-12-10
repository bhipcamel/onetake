// OneTake metronome worker: unclamped 30 FPS tick for the composite canvas.
// Loaded via chrome.runtime.getURL so MV3's 'self' CSP accepts it (blob:
// workers are blocked) and starts its interval on load (no start message).
let t = setInterval(() => postMessage(0), 33);
onmessage = (e) => { if (e.data === "stop") clearInterval(t); };

// Headless simulated call against a running NightBell server, using the ConversationRelay protocol.
// Usage: node scripts/sim-call.mjs [ws://localhost:8080/sim] ["utterance 1" "utterance 2" ...]
import WebSocket from "ws";
const url = process.argv[2] || "ws://localhost:8080/sim";
const lines = process.argv.slice(3);
const script = lines.length ? lines : [
  "Hi, water is leaking from my kitchen ceiling and it's spreading.",
  "Wait, also the kitchen lights are flickering and there's water near the switch.",
  "What's the status of my ticket?",
  "That's all, thank you, bye.",
];
const ws = new WebSocket(url);
let buf = "";
let waiting = null;
const t0 = Date.now();
const log = (s) => console.log("[" + String(Date.now() - t0).padStart(5) + " ms] " + s);
ws.on("open", () => ws.send(JSON.stringify({ type: "setup", sessionId: "VX-cli", callSid: "CLI-" + Date.now(), from: "+919800000001", to: "+918000000000", direction: "inbound" })));
ws.on("message", (d) => {
  const m = JSON.parse(d.toString());
  if (m.type === "text") {
    buf += m.token || "";
    if (m.last) { log("AGENT : " + buf.trim()); buf = ""; if (waiting) { const w = waiting; waiting = null; w(); } }
  } else if (m.type === "end") {
    log("END   : " + m.handoffData);
    setTimeout(() => ws.close(), 200);
  }
});
const next = () => new Promise((r) => { waiting = r; });
ws.on("open", async () => {
  await next();
  for (const line of script) {
    log("CALLER: " + line);
    ws.send(JSON.stringify({ type: "prompt", voicePrompt: line, lang: "en-IN", last: true }));
    await next();
  }
  ws.close();
});
ws.on("close", () => process.exit(0));

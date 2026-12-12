"""Exercise the standalone plugins through their installed CLI and MCP entry points."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest


PLUGINS = Path(__file__).resolve().parents[1] / "plugins"


class BridgeTimeoutTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        vendor = self.root / "vendor"
        vendor.write_text("""#!/usr/bin/env node
if (process.argv[2]==="--version") console.log("fixture 1");
else if (process.argv[2]==="login") console.log("fixture account");
else if (process.env.IGNORE_TERM) {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(42), 6000);
} else {
  if (process.argv.includes("exec")) console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"ok"}}));
  else console.log(JSON.stringify({result: process.env.API_TIMEOUT_MS || "ok"}));
}
""")
        vendor.chmod(0o755)
        self.config = self.root / "coding.env"
        self.config.write_text("GLM_API_KEY=fixture\n")
        self.env = dict(PATH=os.environ["PATH"], HOME=tmp.name, CODEX_BIN=str(vendor),
                        CLAUDE_BIN=str(vendor), CODING_BRIDGE_ENV=str(self.config),
                        CURSOR_BIN="/missing", GROK_BIN="/missing", DEVIN_BIN="/missing")
        # Observe the actual subprocess deadline without waiting hours. Accelerate
        # only the intentional SIGTERM/SIGKILL case, in the bridge process alone.
        self.hook = self.root / "clock.cjs"
        self.hook.write_text("""
const original = global.setTimeout;
global.setTimeout = (callback, ms, ...args) => {
  process.stderr.write("timer=" + ms + "\\n");
  const delay = process.env.IGNORE_TERM && ms !== 8000 ? (ms === 10000 ? 1000 : 100) : ms;
  return original(callback, delay, ...args);
};
""")

        # Seed a real short-lived readiness record using a local positive probe.
        self.api_verified=False

    def verify_api(self):
        if not self.api_verified:
            mock=self.root/"positive.cjs"
            mock.write_text("global.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({type:'message',content:[{text:'ok'}]})});")
            subprocess.run(self.cmd("coding")+["status","--args",'{"verify_new":true}'],
                           env=dict(self.env,NODE_OPTIONS="--require="+str(mock)),capture_output=True,check=True)
            self.api_verified=True

    def cmd(self, name):
        script = PLUGINS / f"{name}-bridge" / "scripts" / f"{name}-mcp-server.mjs"
        return ["node", "--require", str(self.hook), str(script)]

    def run_worker(self, name, mode, timeout=None, **env):
        args = dict(cwd=str(self.root), prompt="fixture")
        if name == "coding":
            self.verify_api()
            args["provider"] = "glm"
        if timeout is not None:
            args["timeout_seconds"] = timeout
        cmd = self.cmd(name)
        if mode == "cli":
            cmd.extend(["--cli", "run"])
            payload = args
        else:
            payload = dict(jsonrpc="2.0", id=1, method="tools/call",
                           params=dict(name="run", arguments=args))
        proc = subprocess.run(cmd, input=json.dumps(payload) + "\n", text=True,
                              env=dict(self.env, **env), capture_output=True, timeout=15)
        result = json.loads(proc.stdout)
        if mode == "mcp":
            result = json.loads(result["result"]["content"][0]["text"])
        timers = [int(line[6:]) for line in proc.stderr.splitlines() if line.startswith("timer=")]
        return result, timers

    def test_cli_and_mcp_worker_deadlines(self):
        for name in ("codex", "coding"):
            for mode, value, expected_ms in [
                ("cli", None, []), ("cli", 0, []), ("cli", 2, [10000]),
                ("cli", 10**10, [2147483000]), ("mcp", None, [21600000]),
                ("mcp", 0, [21600000]), ("mcp", -2, [21600000]),
                ("mcp", 43200, [43200000]), ("mcp", 999999, [86400000]),
            ]:
                with self.subTest(name=name, mode=mode, value=value):
                    result, timers = self.run_worker(name, mode, value)
                    self.assertTrue(result["ok"], result)
                    # Only coding-bridge probes CLI capabilities. Codex reads
                    # local identity evidence and never probes generic login text.
                    probes = [8000] if name == "coding" else []
                    self.assertEqual(timers, probes + expected_ms)
            config = json.loads((PLUGINS / f"{name}-bridge" / "mcp_config.json").read_text())
            host = next(iter(config["mcpServers"].values()))["timeoutSeconds"]
            self.assertGreater(host, 86400 + 120 + 3 * 300 + 30)

    def test_claude_request_deadline(self):
        for value, override, expected in [
            (None, "", "86400000"), (172800, "", "172800000"),
            (None, "0x10", "86400000"), (None, "1e3", "86400000"),
            (None, "invalid", "86400000"), (None, "12345678", "12345678"),
            (None, "99999999999", "2147483647"),
        ]:
            with self.subTest(value=value, override=override):
                result, _ = self.run_worker("coding", "cli", value, API_TIMEOUT_MS=override)
                self.assertEqual(result["final_message"], expected)
        with self.config.open("a") as f:
            f.write("API_TIMEOUT_MS=98765432\n")
        result, _ = self.run_worker("coding", "cli", API_TIMEOUT_MS="12345678")
        self.assertEqual(result["final_message"], "98765432")

    def test_timeout_reaps_worker_that_ignores_sigterm(self):
        for name in ("codex", "coding"):
            with self.subTest(name=name):
                result, timers = self.run_worker(name, "cli", 10, IGNORE_TERM="1")
                self.assertTrue(result["timed_out"])
                probes = [8000] if name == "coding" else []
                self.assertEqual(timers, probes + [10000, 30000])
                self.assertEqual(result["exit_code"], -1)

    def test_status_probe_deadline_covers_the_response_body(self):
        # Supply headers immediately, then hold the body open until the deadline.
        # Shorten the clock locally so no external provider or network is needed.
        with self.hook.open("a") as f:
            f.write("""
AbortSignal.timeout = (ms) => {
  if (ms !== 8000) throw new Error("unexpected probe deadline " + ms);
  const controller = new AbortController();
  original(() => controller.abort(), 20);
  return controller.signal;
};
global.fetch = async (url, {signal}) => ({
  ok: true, status: 200,
  body: {cancel: async () => { throw new Error("stream already closed"); }},
  text: () => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {once: true});
  }),
});
""")
        cmd = self.cmd("coding") + ["--cli", "status", "--args", '{"ping":true,"verify_new":true}']
        proc = subprocess.run(cmd, env=self.env, capture_output=True, text=True, timeout=10,
                              check=True)
        provider = json.loads(proc.stdout)["providers"]["glm"]
        self.assertTrue(provider["ping"]["reachable"])
        self.assertEqual(provider["ping"]["http_status"], 200)
        self.assertEqual(provider["anthropic_check"]["error"], "Request timed out after 8000ms")

    def test_delayed_optional_status_stdin(self):
        with subprocess.Popen(self.cmd("coding") + ["--cli", "status", "--stdin"], env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) as proc:
            time.sleep(0.4)
            out, err = proc.communicate("malformed input", timeout=10)
            self.assertIn("timer=5000", err)
            self.assertIn("Invalid JSON arguments", json.loads(out)["error"])


if __name__ == "__main__":
    unittest.main()

"""End-to-end tests for non-blocking async job lifecycle in codex-bridge and coding-bridge."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest


ROOT = Path(__file__).resolve().parents[1]
PLUGINS = ROOT / "plugins"


def pid_alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


class AsyncBridgeJobsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.codex_home = self.home / ".codex"
        self.log = self.home / "vendor.log"
        self.vendor = self.home / "vendor"
        self.vendor.write_text("""#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.LOG, JSON.stringify(args) + "\\n");

if (args[0] === "--version") {
  console.log("fixture 1.0.0");
  process.exit(0);
}
if (args[0] === "login") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
if (args[0] === "debug") {
  console.log(JSON.stringify({ models: [{ slug: "m", is_default: true }] }));
  process.exit(0);
}

const isCodex = args.includes("exec");
const delayMs = Number(process.env.DELAY_MS || "0");
const ignoreTerm = process.env.IGNORE_TERM === "1";

if (ignoreTerm) {
  process.on("SIGTERM", () => {});
}

if (isCodex) {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-async-1" }));
  console.log(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "echo hi", exit_code: 0 } }));
  process.stderr.write("codex-progress-stderr\\n");
} else {
  process.stderr.write("coding-progress-stderr\\n");
}

const finish = () => {
  if (isCodex) {
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "codex-async-done" } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }));
  } else {
    console.log(JSON.stringify({ result: "coding-async-done", session_id: "session-async-1" }));
  }
  process.exit(0);
};

if (delayMs > 0) {
  setTimeout(finish, delayMs);
} else {
  finish();
}
""")
        self.vendor.chmod(0o755)
        self.config = self.home / "coding.env"
        self.config.write_text(
            "GLM_API_KEY=fixture\n"
            "CLAUDE_OAUTH_ENABLED=false\n"
            "GROK_OAUTH_ENABLED=false\n"
            "CURSOR_OAUTH_ENABLED=false\n"
            "DEVIN_OAUTH_ENABLED=false\n"
        )
        self.env = dict(
            PATH=str(self.home) + os.pathsep + os.environ["PATH"],
            HOME=str(self.home),
            CODEX_HOME=str(self.codex_home),
            LOG=str(self.log),
            CODEX_BIN=str(self.vendor),
            CLAUDE_BIN=str(self.vendor),
            CODING_BRIDGE_ENV=str(self.config),
            CODING_BRIDGE_CACHE=str(self.home / "cache"),
            CURSOR_BIN="/missing",
            GROK_BIN="/missing",
            DEVIN_BIN="/missing",
        )
        self.codex_home.mkdir(parents=True, exist_ok=True)
        (self.codex_home / "auth.json").write_text(
            json.dumps({"auth_mode": "chatgpt", "tokens": {"account_id": "acct-async"}})
        )
        self.api_verified = False

    def script_path(self, bridge):
        return PLUGINS / f"{bridge}-bridge" / "scripts" / f"{bridge}-mcp-server.mjs"

    def cli(self, bridge, *args, **env):
        proc = subprocess.run(
            ["node", str(self.script_path(bridge)), "--cli", *args],
            env=dict(self.env, **env),
            capture_output=True,
            text=True,
            timeout=15,
        )
        return proc, json.loads(proc.stdout)

    def verify_api(self):
        if self.api_verified:
            return
        hook = self.home / "verify.cjs"
        hook.write_text(
            "global.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({type:'message',content:[{text:'ok'}]})});"
        )
        proc, body = self.cli(
            "coding",
            "status",
            "--args",
            '{"verify_new":true}',
            NODE_OPTIONS="--require=" + str(hook),
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(body["providers"]["glm"]["state"], "READY")
        self.api_verified = True

    def wait_for_job(self, bridge, job_id, timeout=15.0):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            _, body = self.cli(bridge, "jobs", "--args", json.dumps({"job_id": job_id}))
            last = body
            if body.get("ok") and body["job"]["status"] in ("completed", "failed", "cancelled", "timed_out"):
                return body
            time.sleep(0.08)
        self.fail(f"Timed out waiting for {bridge} job {job_id}: {last}")

    def test_mcp_non_blocking_start_log_and_completion_both_bridges(self):
        self.verify_api()
        cases = [
            (
                "codex",
                "codex_start",
                "codex_jobs",
                "codex_log",
                {"cwd": str(self.home), "prompt": "slow task"},
                "codex-async-done",
            ),
            (
                "coding",
                "coding_agent_start",
                "coding_agent_jobs",
                "coding_agent_log",
                {"provider": "glm", "cwd": str(self.home), "prompt": "slow task"},
                "coding-async-done",
            ),
        ]
        for bridge, start_tool, jobs_tool, log_tool, args, expected_msg in cases:
            with self.subTest(bridge=bridge):
                with subprocess.Popen(
                    ["node", str(self.script_path(bridge))],
                    env=dict(self.env, DELAY_MS="1200"),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                ) as proc:
                    try:
                        def rpc(req_id, method, params=None):
                            msg = {"jsonrpc": "2.0", "id": req_id, "method": method}
                            if params is not None:
                                msg["params"] = params
                            proc.stdin.write(json.dumps(msg) + "\n")
                            proc.stdin.flush()
                            line = proc.stdout.readline()
                            self.assertTrue(line, f"{bridge} closed stdout unexpectedly")
                            return json.loads(line)

                        # Verify tools/list exposes all async tools and MCP timeout defaults.
                        tools_resp = rpc(0, "tools/list", {})
                        tools_by_name = {t["name"]: t for t in tools_resp["result"]["tools"]}
                        for required_tool in (start_tool, jobs_tool, log_tool):
                            self.assertIn(required_tool, tools_by_name)
                        self.assertEqual(
                            tools_by_name[start_tool]["inputSchema"]["properties"]["timeout_seconds"]["default"],
                            21600,
                        )

                        # Start a 1.2s task; start MUST return immediately (< 0.8s).
                        t0 = time.monotonic()
                        start_resp = rpc(1, "tools/call", {"name": start_tool, "arguments": args})
                        elapsed = time.monotonic() - t0
                        self.assertLess(elapsed, 0.8, f"{start_tool} blocked for {elapsed:.2f}s")
                        start_payload = json.loads(start_resp["result"]["content"][0]["text"])
                        self.assertTrue(start_payload["ok"], start_payload)
                        self.assertEqual(start_payload["status"], "running")
                        job_id = start_payload["job_id"]

                        # Coordinator can immediately ping & inspect jobs/logs while worker runs.
                        ping_resp = rpc(2, "ping", {})
                        self.assertIn("result", ping_resp)

                        running_resp = rpc(3, "tools/call", {"name": jobs_tool, "arguments": {"job_id": job_id}})
                        running_payload = json.loads(running_resp["result"]["content"][0]["text"])
                        self.assertEqual(running_payload["job"]["status"], "running")

                        # Poll briefly for live stderr output before completion.
                        saw_stderr = False
                        deadline = time.monotonic() + 1.0
                        while time.monotonic() < deadline:
                            log_resp = rpc(
                                4,
                                "tools/call",
                                {"name": log_tool, "arguments": {"job_id": job_id, "stream": "stderr", "offset": 0}},
                            )
                            log_payload = json.loads(log_resp["result"]["content"][0]["text"])
                            if "progress-stderr" in log_payload.get("content", ""):
                                saw_stderr = True
                                self.assertGreater(log_payload["next_offset"], 0)
                                break
                            time.sleep(0.05)
                        self.assertTrue(saw_stderr, f"Did not observe live stderr stream for {bridge}")

                        # Wait for completion via jobs_tool.
                        final = None
                        deadline = time.monotonic() + 10.0
                        while time.monotonic() < deadline:
                            check = rpc(5, "tools/call", {"name": jobs_tool, "arguments": {"job_id": job_id}})
                            body = json.loads(check["result"]["content"][0]["text"])
                            if body["job"]["status"] == "completed":
                                final = body
                                break
                            time.sleep(0.1)
                        self.assertIsNotNone(final, f"{bridge} job did not complete")
                        self.assertTrue(final["result"]["ok"])
                        self.assertEqual(final["result"]["final_message"], expected_msg)

                        # Verify prompt request.json was cleaned up by runner.
                        job_dir = self.home / ".local" / "state" / f"{bridge}-bridge" / "jobs" / job_id
                        self.assertFalse((job_dir / "request.json").exists())

                        # Verify events, combined, and list endpoints.
                        ev_resp = rpc(6, "tools/call", {"name": log_tool, "arguments": {"job_id": job_id, "stream": "events"}})
                        ev_payload = json.loads(ev_resp["result"]["content"][0]["text"])
                        self.assertTrue(ev_payload["ok"])
                        self.assertGreaterEqual(ev_payload["total_events"], 1)

                        comb_resp = rpc(7, "tools/call", {"name": log_tool, "arguments": {"job_id": job_id}})
                        comb_payload = json.loads(comb_resp["result"]["content"][0]["text"])
                        self.assertTrue(comb_payload["ok"])
                        self.assertTrue(comb_payload["finished"])
                        self.assertIn("progress-stderr", comb_payload["stderr_tail"])

                        list_resp = rpc(8, "tools/call", {"name": jobs_tool, "arguments": {}})
                        list_payload = json.loads(list_resp["result"]["content"][0]["text"])
                        self.assertTrue(any(j["job_id"] == job_id for j in list_payload["jobs"]))
                    finally:
                        proc.stdin.close()
                        proc.wait(timeout=10)

    def test_cancel_graceful_force_and_idempotent_both_bridges(self):
        self.verify_api()
        for bridge, base_args in [
            ("codex", {"cwd": str(self.home), "prompt": "long task"}),
            ("coding", {"provider": "glm", "cwd": str(self.home), "prompt": "long task"}),
        ]:
            for force, ignore_term in [(False, "0"), (True, "1")]:
                with self.subTest(bridge=bridge, force=force):
                    proc, started = self.cli(
                        bridge,
                        "start",
                        "--args",
                        json.dumps(base_args),
                        DELAY_MS="30000",
                        IGNORE_TERM=ignore_term,
                    )
                    self.assertEqual(proc.returncode, 0, proc.stderr)
                    job_id = started["job_id"]

                    # Wait briefly until child_pid is recorded.
                    child_pid = None
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline:
                        _, info = self.cli(bridge, "jobs", "--args", json.dumps({"job_id": job_id}))
                        child_pid = info["job"].get("child_pid")
                        if child_pid:
                            break
                        time.sleep(0.05)
                    self.assertIsNotNone(child_pid, f"child_pid never recorded for {bridge}")

                    t0 = time.monotonic()
                    _, cancel_res = self.cli(
                        bridge,
                        "cancel",
                        "--args",
                        json.dumps({"job_id": job_id, "force": force, "reason": "user redirected"}),
                    )
                    self.assertLess(time.monotonic() - t0, 2.0)
                    self.assertTrue(cancel_res["ok"], cancel_res)

                    finished = self.wait_for_job(bridge, job_id, timeout=10.0)
                    self.assertEqual(finished["job"]["status"], "cancelled")
                    self.assertTrue(finished["result"]["cancelled"])
                    self.assertFalse(finished["result"]["ok"])

                    # Child process should actually be gone.
                    reap_deadline = time.monotonic() + 3.0
                    while time.monotonic() < reap_deadline and pid_alive(child_pid):
                        time.sleep(0.05)
                    self.assertFalse(pid_alive(child_pid), f"Child {child_pid} still alive after cancel")

                    # Second cancel is idempotent.
                    _, second_cancel = self.cli(
                        bridge,
                        "cancel",
                        "--args",
                        json.dumps({"job_id": job_id}),
                    )
                    self.assertTrue(second_cancel["ok"])
                    self.assertTrue(second_cancel["already_finished"])
                    self.assertEqual(second_cancel["status"], "cancelled")

    def test_async_session_binding_and_reply_and_review(self):
        self.verify_api()

        # Codex async run -> async reply -> async review
        _, start_run = self.cli(
            "codex",
            "start",
            "--args",
            json.dumps({"cwd": str(self.home), "prompt": "step 1", "sandbox": "read-only"}),
        )
        run_done = self.wait_for_job("codex", start_run["job_id"])
        self.assertEqual(run_done["job"]["status"], "completed")
        thread_id = run_done["result"]["thread_id"]
        self.assertEqual(thread_id, "thread-async-1")

        # Escalating sandbox on async reply must fail closed before spawn!
        proc, denied = self.cli(
            "codex",
            "start",
            "--args",
            json.dumps({
                "action": "reply",
                "thread_id": thread_id,
                "cwd": str(self.home),
                "prompt": "escalate",
                "sandbox": "workspace-write",
            }),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("SESSION_MISMATCH", denied["error"])

        # Valid async reply succeeds and resumes thread.
        _, start_reply = self.cli(
            "codex",
            "start",
            "--args",
            json.dumps({
                "action": "reply",
                "thread_id": thread_id,
                "cwd": str(self.home),
                "prompt": "step 2",
            }),
        )
        reply_done = self.wait_for_job("codex", start_reply["job_id"])
        self.assertEqual(reply_done["job"]["status"], "completed")
        self.assertIn('"resume"', self.log.read_text())

        # Codex async review works cleanly.
        _, start_rev = self.cli(
            "codex",
            "start",
            "--args",
            json.dumps({"action": "review", "cwd": str(self.home), "target": "uncommitted", "prompt": "audit"}),
        )
        rev_done = self.wait_for_job("codex", start_rev["job_id"])
        self.assertEqual(rev_done["job"]["status"], "completed")
        self.assertTrue(rev_done["result"]["ok"])

        # Coding-bridge async run -> async reply -> async review
        _, c_run = self.cli(
            "coding",
            "start",
            "--args",
            json.dumps({"provider": "glm", "cwd": str(self.home), "prompt": "step 1", "mode": "readonly"}),
        )
        c_done = self.wait_for_job("coding", c_run["job_id"])
        self.assertEqual(c_done["job"]["status"], "completed")
        session_id = c_done["result"]["session_id"]
        self.assertEqual(session_id, "session-async-1")

        # Mode escalation on async reply fails closed.
        proc, c_denied = self.cli(
            "coding",
            "start",
            "--args",
            json.dumps({
                "action": "reply",
                "provider": "glm",
                "session_id": session_id,
                "cwd": str(self.home),
                "prompt": "escalate",
                "mode": "edit",
            }),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("SESSION_MISMATCH", c_denied["error"])

        _, c_reply = self.cli(
            "coding",
            "start",
            "--args",
            json.dumps({
                "action": "reply",
                "provider": "glm",
                "session_id": session_id,
                "cwd": str(self.home),
                "prompt": "step 2",
            }),
        )
        c_reply_done = self.wait_for_job("coding", c_reply["job_id"])
        self.assertEqual(c_reply_done["job"]["status"], "completed")

        # Coding-bridge async review with range diff
        patch = "diff --git a/a b/a\n+hello\n"
        git = self.home / "git"
        git.write_text("#!/bin/sh\nprintf '%s' '" + patch + "'")
        git.chmod(0o755)
        _, c_rev = self.cli(
            "coding",
            "start",
            "--args",
            json.dumps({
                "action": "review",
                "provider": "glm",
                "cwd": str(self.home),
                "target": "range",
                "base_sha": "a" * 40,
                "head_sha": "b" * 40,
                "expected_diff_sha256": hashlib.sha256(patch.encode()).hexdigest(),
            }),
        )
        c_rev_done = self.wait_for_job("coding", c_rev["job_id"])
        self.assertEqual(c_rev_done["job"]["status"], "completed")
        self.assertTrue(c_rev_done["result"]["complete"])

    def test_fail_closed_validation_and_crash_reconciliation(self):
        # Reject invalid job IDs (path traversal) and unknown IDs.
        for bridge in ("codex", "coding"):
            proc, err = self.cli(bridge, "jobs", "--args", json.dumps({"job_id": "../escape"}))
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("INVALID_JOB_ID", err["error"])

            proc, err = self.cli(bridge, "jobs", "--args", json.dumps({"job_id": "nonexistent-job-1234"}))
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(err["error"], "JOB_NOT_FOUND")

            proc, err = self.cli(
                bridge,
                "start",
                "--args",
                json.dumps({"action": "bogus", "provider": "glm", "cwd": str(self.home), "prompt": "x"}),
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("INVALID_ACTION", err["error"])

        # Reject dry_run on codex_start.
        proc, err = self.cli(
            "codex",
            "start",
            "--args",
            json.dumps({"cwd": str(self.home), "prompt": "hi", "dry_run": True}),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("UNSUPPORTED_DRY_RUN", err["error"])

        # Reject unverified provider on coding_agent_start before spawning.
        proc, err = self.cli(
            "coding",
            "start",
            "--args",
            json.dumps({"provider": "glm", "cwd": str(self.home), "prompt": "hi"}),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("UNVERIFIED", err["error"])
        self.assertFalse(self.log.exists())

        # Simulate a dead runner PID and confirm reconcileJob marks it failed.
        for bridge in ("codex", "coding"):
            fake_id = f"{bridge}-dead-123456"
            job_dir = self.home / ".local" / "state" / f"{bridge}-bridge" / "jobs" / fake_id
            job_dir.mkdir(parents=True, exist_ok=True)
            (job_dir / "job.json").write_text(
                json.dumps({
                    "job_id": fake_id,
                    "bridge": f"{bridge}-bridge",
                    "action": "run",
                    "status": "running",
                    "runner_pid": 99999999,
                    "created_at": "2026-01-01T00:00:00.000Z",
                    "started_at": "2026-01-01T00:00:00.000Z",
                })
            )
            proc, info = self.cli(bridge, "jobs", "--args", json.dumps({"job_id": fake_id}))
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(info["job"]["status"], "failed")
            self.assertIn("exited unexpectedly", info["job"]["error"])

            # Listing jobs with no args works cleanly in CLI mode.
            proc, listing = self.cli(bridge, "jobs")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(listing["ok"])
            self.assertGreaterEqual(listing["counts"]["total"], 1)

    def test_skill_guardrails_prohibit_blocking_calls_in_coordinator(self):
        codex_skill = (PLUGINS / "codex-bridge" / "skills" / "codex-swarm" / "SKILL.md").read_text()
        self.assertIn("codex_start", codex_skill)
        self.assertIn("codex_jobs", codex_skill)
        self.assertIn("codex_log", codex_skill)
        self.assertIn("codex_cancel", codex_skill)
        self.assertIn("Never invoke blocking", codex_skill)

        coding_skill = (PLUGINS / "coding-bridge" / "skills" / "coding-swarm" / "SKILL.md").read_text()
        self.assertIn("coding_agent_start", coding_skill)
        self.assertIn("coding_agent_jobs", coding_skill)
        self.assertIn("coding_agent_log", coding_skill)
        self.assertIn("coding_agent_cancel", coding_skill)
        self.assertIn("Never invoke blocking", coding_skill)

        main_skill = (ROOT / "skills" / "all-in-1-swarm" / "SKILL.md").read_text()
        self.assertIn("codex_start", main_skill)
        self.assertIn("coding_agent_start", main_skill)
        self.assertIn("Never invoke blocking", main_skill)
        # Native Swarm + Swarm UI launch protocol must remain explicit.
        for marker in ("Explicit `swarm` tool authorization", "swarm_pane", "plan.json", "open_board", "@monitor", 'swarm(action="title"'):
            self.assertIn(marker, main_skill)


if __name__ == "__main__":
    unittest.main()

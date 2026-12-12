"""Local-only subprocess fixtures for the transport and installer boundaries."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Upgrade(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        self.log = self.home / "log"
        self.vendor = self.home / "codex"
        self.vendor.write_text("""#!/usr/bin/env node
const args=process.argv.slice(2);
require('fs').appendFileSync(process.env.LOG,JSON.stringify(args)+'\\n');
if (args[0]==='--version') console.log("codex 0.177.3");
else if (args[0]==='login') console.log('not logged in');
else if(args[0]==='debug') console.log(JSON.stringify({models:[{slug:"m",supported_reasoning_levels:
  [{effort:"persistent"},{effort:"ultra"}],service_tiers:[{id:"priority",name:"Fast"},{id:"standard"}]}]}));
else if(process.env.EMPTY) process.exit(0);
else if(process.env.MALFORMED) console.log("not JSON");
else if(args.includes("exec")){
  console.log(JSON.stringify({type:"thread.started",thread_id:"thread-1"}));
  console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"answer"}}));
} else console.log(JSON.stringify({result:"answer",session_id:"session-1"}));
""")
        self.vendor.chmod(0o755)
        envfile = self.home / "coding.env"
        envfile.write_text("GLM_API_KEY=fixture\nCLAUDE_OAUTH_ENABLED=false\nGROK_OAUTH_ENABLED=false\n"
                           "CURSOR_OAUTH_ENABLED=false\nDEVIN_OAUTH_ENABLED=false\n")
        self.env = dict(HOME=str(self.home), LOG=str(self.log), CLAUDE_BIN=str(self.vendor),
                        PATH=str(self.home)+os.pathsep+os.environ["PATH"], CODING_BRIDGE_ENV=str(envfile),
                        CODING_BRIDGE_CACHE=str(self.home / "cache"))
        self.input = dict(prompt="task", cwd=str(self.home))

    def invoke(self, name, command, args, **env):
        path = ROOT / "plugins" / (name+"-bridge") / "scripts" / (name+"-mcp-server.mjs")
        result = subprocess.run(["node", str(path), command, "--args", json.dumps(args)],
                                env=dict(self.env, **env), timeout=10, text=True, capture_output=True)
        self.assertTrue(result.stdout, result.stderr)
        return json.loads(result.stdout)

    def test_fail_closed_before_spawn_and_no_empty_success(self):
        for name, key in [("codex", "sandbox"), ("coding", "mode")]:
            args = dict(self.input, provider="glm")
            before = self.log.read_text() if self.log.exists() else ""
            denied = self.invoke(name, "run", dict(args, **{key: "typo"}))
            self.assertFalse(denied["ok"])
            self.assertEqual(before, self.log.read_text() if self.log.exists() else "")
            for kind in ["EMPTY", "MALFORMED"]:
                self.assertFalse(self.invoke(name, "run", args, **{kind: "1"})["ok"])

    def test_codex_catalog_fast_and_bound_reply(self):
        args = dict(self.input, model="m", speed="fast", sandbox="read-only", reasoning_effort="persistent")
        self.assertTrue(self.invoke("codex", "run", args)["ok"])
        reply = dict(self.input, thread_id="thread-1")
        self.assertTrue(self.invoke("codex", "reply", reply)["ok"])
        command = json.loads(self.log.read_text().splitlines()[-1])
        self.assertIn('service_tier="priority"', command)
        self.assertIn('model_reasoning_effort="persistent"', command)
        self.assertIn("read-only", command)
        for change in [dict(sandbox="workspace-write"), dict(model="other"), dict(allow_web_search=True),
                       dict(output_schema="x"), dict(cwd="/")]:
            self.assertFalse(self.invoke("codex", "reply", dict(reply, **change))["ok"])

    def test_omitted_modes_are_read_only(self):
        self.assertTrue(self.invoke("codex", "run", dict(self.input, model="m", speed="standard"))["ok"])
        command = json.loads(self.log.read_text().splitlines()[-1])
        self.assertIn('service_tier="standard"', command)
        self.assertIn("read-only", command)
        self.assertTrue(self.invoke("coding", "run", dict(self.input, provider="glm"))["ok"])
        self.assertNotIn("bypassPermissions", self.log.read_text())

    def test_coding_readonly_alias_and_default_reply(self):
        args = dict(self.input, provider="glm")
        self.assertTrue(self.invoke("coding", "run", dict(args, mode="read-only"))["ok"])
        reply = dict(args, session_id="session-1")
        self.assertTrue(self.invoke("coding", "reply", reply)["ok"])
        self.assertFalse(self.invoke("coding", "reply", dict(reply, mode="edit"))["ok"])
        self.assertNotIn("bypassPermissions", self.log.read_text())

    def test_force_verify_overwrites_success_and_skips_disabled_probes(self):
        hook = self.home / "stub.cjs"
        hook.write_text("""global.fetch=async()=>({ok:!process.env.FAIL,status:process.env.FAIL?429:200,
            text:async()=>JSON.stringify({type:'message',content:[{text:'OK'}]})});""")
        def check(force=False, fail=""):
            return self.invoke("coding", "status", {"force_verify": force}, FAIL=fail,
                               NODE_OPTIONS="--require="+str(hook))["providers"]["glm"]["anthropic_check"]
        self.assertTrue(check()["ok"])
        self.assertTrue(check()["cached"])
        self.assertFalse(check(True, "1")["ok"])
        self.assertFalse(check()["ok"])
        self.assertNotIn('"auth"', self.log.read_text())

    def test_review_range_truncation_and_digest(self):
        git = self.home / "git"
        git.write_text("#!/usr/bin/env node\nprocess.stdout.write('diff --git a/a b/a\\n'+'x'.repeat(85000))")
        git.chmod(0o755)
        patch = b"diff --git a/a b/a\n"+b"x"*85000
        args = dict(self.input, provider="glm", target="range", base_sha="a"*40, head_sha="b"*40,
                    expected_diff_sha256=hashlib.sha256(patch).hexdigest(), require_complete=True)
        result = self.invoke("coding", "review", args)
        self.assertEqual(result["error"], "INCOMPLETE_REVIEW")
        self.assertEqual(result["files_expected"], 1)
        self.assertEqual(result["files_examined"], 0)
        self.assertEqual(result["bytes_examined"], 80000)
        self.assertFalse(result["complete"])
        args["expected_diff_sha256"] = "0"*64
        self.assertEqual(self.invoke("coding", "review", args)["error"], "DIFF_HASH_MISMATCH")

    def test_isolated_install_migration_admin_and_symlink(self):
        base = self.home / "data"
        env = dict(self.env, ALL_IN_1_SWARM_DIR=str(base))
        legacy = base / "evolve" / "sentinel"
        legacy.parent.mkdir(parents=True)
        legacy.write_text("saved")
        subprocess.run(["bash", str(ROOT/"install.sh")], env=env, capture_output=True, check=True)
        admin = str(self.home / ".local/bin/all-in-1-swarm")
        for args in [["doctor"], ["version"], ["refresh-binaries"], ["uninstall", "--keep-state"]]:
            subprocess.run([admin]+args, env=env, capture_output=True, check=True)
        self.assertEqual(legacy.read_text(), "saved")
        self.assertEqual((base / "state/evolve/sentinel").read_text(), "saved")
        alias = self.home / ".config/coding-bridge.env"
        alias.rename(alias.with_suffix(".backup"))
        alias.symlink_to(legacy)
        result = subprocess.run(["bash", str(ROOT/"install.sh")], env=env, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(legacy.read_text(), "saved")

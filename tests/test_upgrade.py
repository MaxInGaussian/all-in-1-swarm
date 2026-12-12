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

    def bridge(self, name, *args, data="", **env):
        script = ROOT / "plugins" / (name+"-bridge") / "scripts" / (name+"-mcp-server.mjs")
        return subprocess.run(["node", str(script), *args], env=dict(self.env, **env),
                              input=data, capture_output=True, text=True, timeout=30)

    def test_visible_catalog_and_piped_large_responses(self):
        self.vendor.write_text(self.vendor.read_text().replace('slug:"m"', """
            slug:"hidden",visibility:"hide"},{slug:"m",instructions:"PRIVATE".repeat(50000)"""))
        status = self.bridge("codex", "--cli", "status", "--json")
        self.assertLess(len(status.stdout), 8000)
        self.assertNotIn("PRIVATE", status.stdout)
        self.assertEqual([m["slug"] for m in json.loads(status.stdout)["available_models"]], ["m"])
        def rpc(i, tool, args):
            return json.dumps(dict(jsonrpc="2.0", method="tools/call", id=i,
                                   params=dict(name=tool, arguments=args)))+"\n"
        for count in (1, 3):
            output = self.bridge("codex", data="".join(rpc(i,"codex_status",{}) for i in range(count)))
            self.assertNotIn("PRIVATE", output.stdout)
            messages = [json.loads(line) for line in output.stdout.splitlines()]
            self.assertEqual(len(messages), count)
            for msg in messages:
                self.assertEqual(len(json.loads(msg["result"]["content"][0]["text"])["available_models"]), 1)
        self.vendor.write_text(self.vendor.read_text().replace('"answer"', '"文".repeat(50000)'))
        for name, tool in [("codex","codex_run"), ("coding","coding_agent_run")]:
            args = dict(self.input, provider="glm")
            self.assertGreater(len(self.invoke(name,"run",args)["final_message"].encode()), 65536)
            output = self.bridge(name, data=rpc(1,tool,args))
            payload=json.loads(output.stdout)["result"]["content"][0]["text"]
            self.assertGreater(len(json.loads(payload)["final_message"].encode()), 65536)

    def test_optional_stdin_and_limited_dispatch(self):
        hook=self.home/"deny.cjs"
        hook.write_text("global.fetch=async()=>({ok:false,status:429,text:async()=>''});")
        env=dict(NODE_OPTIONS="--require="+str(hook))
        def status(data):
            return self.bridge("coding","status","--json",data=data,**env)
        self.assertNotEqual(status("{invalid").returncode,0)
        self.assertNotEqual(self.bridge("coding","status","--brief",data="{invalid").returncode,0)
        self.assertNotEqual(self.bridge("coding","status","--args").returncode,0)
        self.assertEqual(json.loads(status('{"verify_new":false}').stdout)["providers"]["glm"]["state"],"CONFIGURED")
        self.assertEqual(json.loads(status('{"force_verify":true}').stdout)["providers"]["glm"]["state"],"LIMITED")
        result=self.invoke("coding","run",dict(self.input,provider="glm"))
        self.assertIn("LIMITED",result["error"])
        hook.write_text("global.fetch=async()=>({ok:false,status:401,text:async()=>''});")
        self.assertEqual(json.loads(status('{"force_verify":true}').stdout)["providers"]["glm"]["state"],"BLOCKED")
        self.assertIn("BLOCKED",self.invoke("coding","run",dict(self.input,provider="glm"))["error"])
        self.assertIn("DISABLED",self.invoke("coding","run",dict(self.input,provider="claude-oauth"))["error"])
        self.assertFalse(self.bridge("coding","doctor").returncode)

    def test_oauth_cache_and_implicit_defaults(self):
        config=Path(self.env["CODING_BRIDGE_ENV"])
        config.write_text(config.read_text().replace("CLAUDE_OAUTH_ENABLED=false","CLAUDE_OAUTH_ENABLED=true"))
        self.vendor.write_text(self.vendor.read_text().replace("if (args[0]==='--version')",
            """if(args[0]==='auth') console.log('{"loggedIn":true}');
else if (args[0]==='--version')"""))
        self.invoke("coding","status",dict(verify_new=False))
        args=dict(self.input,provider="claude-oauth")
        self.assertTrue(self.invoke("coding","run",args)["ok"])
        reply=dict(args,session_id="session-1")
        self.assertTrue(self.invoke("coding","reply",reply)["ok"])
        self.assertEqual(self.log.read_text().count('"auth"'),1)
        config.write_text(config.read_text()+"CLAUDE_OAUTH_MODEL=changed\n")
        self.assertIn("MISMATCH",self.invoke("coding","reply",reply)["error"])
        self.assertTrue(self.invoke("codex","run",self.input)["ok"])
        (self.home/".codex").mkdir(exist_ok=True)
        (self.home/".codex/config.toml").write_text('model = "changed"\n')
        self.assertIn("MISMATCH",self.invoke("codex","reply",dict(self.input,thread_id="thread-1"))["error"])

    def test_standard_default_and_read_only_dry_review(self):
        self.vendor.write_text(self.vendor.read_text().replace(',{id:"standard"}',''))
        for speed in ["fast","standard"]:
            for prompt in ("","inspect"):
                result=self.bridge("codex","review","--dry-run",data=json.dumps(
                    dict(self.input,target="uncommitted",prompt=prompt,speed=speed)))
                argv=json.loads(result.stdout)["args"]
                self.assertIn("read-only",argv)
                self.assertIn("m",argv)
                self.assertEqual('service_tier="priority"' in argv,speed=="fast")
        self.assertNotIn('"exec"',self.log.read_text())
        self.assertIn("UNSUPPORTED",self.invoke("codex","review",dict(self.input,output_schema="no"))["error"])

    def test_large_review_partition(self):
        patch="".join("diff --git a/f%d b/f%d\n+%s\n"%(i,i,"x"*7600) for i in range(85))
        git=self.home/"git"
        (self.home/"patch").write_text(patch)
        git.write_text('#!/bin/sh\ncat "$HOME/patch"\n')
        git.chmod(0o755)
        result=self.invoke("coding","review",dict(self.input,provider="glm",target="range",
            base_sha="a"*40,head_sha="b"*40,expected_diff_sha256=hashlib.sha256(patch.encode()).hexdigest()))
        self.assertTrue(result["complete"],result)
        self.assertEqual(result["bytes_examined"],len(patch))
        self.assertEqual(sum(p["files"] for p in result["reviews"]),85)
        self.assertGreater(len(result["reviews"]),1)

    def test_manual_upgrade_validation_migration_and_refresh(self):
        bin_dir=self.home/".local/bin"
        bin_dir.mkdir(parents=True)
        entry=self.home/"manual.mjs"
        entry.write_text("console.log('original');")
        link=bin_dir/"all-in-1-swarm-evolve"
        link.symlink_to(entry)
        creds=self.home/".config/coding-bridge.env"
        creds.parent.mkdir()
        creds.write_text("GLM_API_KEY=preserve\n")
        legacy=self.home/".local/share/all-in-1-swarm"
        project="a"*64
        original=legacy/"evolve"/project/"run"
        original.mkdir(parents=True)
        (original/"data").write_text("retained")
        work=legacy/"evolve.workspaces"/project/"run"
        work.mkdir(parents=True)
        (work/"edit").write_text("in flight")
        base=self.home/"xdg/all-in-1-swarm"
        env=dict(self.env,XDG_DATA_HOME=str(base.parent))
        def install():
            return subprocess.run(["bash",str(ROOT/"install.sh")],env=env,capture_output=True,text=True)
        agy=self.home/"agy"
        agy.write_text("#!/bin/sh\nexit 1\n")
        agy.chmod(0o755)
        self.assertNotEqual(install().returncode,0)
        self.assertTrue(link.is_symlink())
        agy.write_text("#!/bin/sh\nexit 0\n")
        self.assertEqual(install().returncode,0)
        self.assertFalse(link.is_symlink())
        self.assertEqual(entry.read_text(),"console.log('original');")
        self.assertEqual(creds.read_text(),"GLM_API_KEY=preserve\n")
        migrated=base/"state/evolve"/project/"run"
        self.assertEqual((migrated/"data").read_text(),"retained")
        script='import {Store} from "./evolve-engine/lib/store.mjs"; console.log(new Store(process.argv[1]).workerDirectory())'
        got=subprocess.check_output(["node","--input-type=module","-e",script,str(migrated)],cwd=ROOT,text=True)
        self.assertEqual(Path(got.strip()),work.resolve())
        admin=bin_dir/"all-in-1-swarm"
        subprocess.run([admin,"--help"],env=env,capture_output=True,check=True)
        link.write_text("broken")
        self.assertNotEqual(subprocess.run([admin,"doctor"],env=env,capture_output=True).returncode,0)
        moved=self.home/"new-bin/codex"
        moved.parent.mkdir()
        moved.write_bytes(self.vendor.read_bytes())
        moved.chmod(0o755)
        env["PATH"]=str(moved.parent)+os.pathsep+env["PATH"]
        subprocess.run([admin,"refresh-binaries"],env=env,capture_output=True,check=True)
        self.assertIn(str(moved),(bin_dir/"codex-bridge").read_text())
        config=json.loads((self.home/".gemini/config/plugins/codex-bridge/mcp_config.json").read_text())
        self.assertEqual(config["mcpServers"]["codex"]["env"]["CODEX_BIN"],str(moved))
        subprocess.run([admin,"doctor"],env=env,capture_output=True,check=True)
        subprocess.run([link,"doctor"],env=env,capture_output=True,check=True)

    def test_documented_review_isolation_and_upgrade(self):
        for name in ("README.md", "README.zh-CN.md", "plugins/coding-bridge/README.md"):
            text=(ROOT/name).read_text()
            self.assertIn("ANTHROPIC_AUTH_TOKEN",text)
            self.assertIn("80,000",text)
            self.assertRegex(text,r"12[- ](?:hour|小时)")
            self.assertRegex(text,r"20 (?:seconds|秒)")
            self.assertNotIn("untracked file contents are not included",text)
            if name.startswith("README"):
                self.assertNotIn("cp coding-bridge.env.example",text)
                self.assertIn("all-in-1-swarm-evolve,all-in-1-swarm}",text)
                self.assertIn("all-in-1-swarm.cmd",text)
                self.assertIn("billingPool",text)
        worker=(ROOT/"skills/all-in-1-swarm-evolve/references/worker-briefs.md").read_text()
        for needle in ("unsigned","codex-bridge run","coding-bridge run","predictedGain","signDispatch"):
            self.assertIn(needle,worker)

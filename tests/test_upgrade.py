"""Local-only subprocess fixtures for the transport and installer boundaries."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]


class Upgrade(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.home = Path(root.name)
        self.codex_home = self.home / ".codex"
        self.log = self.home / "log"
        self.vendor = self.home / "codex"
        self.vendor.write_text("""#!/usr/bin/env node
const args=process.argv.slice(2);
require('fs').appendFileSync(process.env.LOG,JSON.stringify(args)+'\\n');
if (args[0]==='--version') console.log("codex 0.177.3");
else if (args[0]==='login') console.log('not logged in');
else if(args[0]==='debug') console.log(JSON.stringify({models:[{slug:"m",is_default:true,supported_reasoning_levels:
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
        # Allowlist the subprocess environment. Neither login files nor
        # API credentials from the machine running the suite are fixtures.
        self.env = dict(HOME=str(self.home), CODEX_HOME=str(self.codex_home), LOG=str(self.log), CLAUDE_BIN=str(self.vendor),
                        PATH=str(self.home)+os.pathsep+os.environ["PATH"], CODING_BRIDGE_ENV=str(envfile),
                        CODING_BRIDGE_CACHE=str(self.home / "cache"))
        self.input = dict(prompt="task", cwd=str(self.home))

    def invoke(self, name, command, args, **env):
        path = ROOT / "plugins" / (name+"-bridge") / "scripts" / (name+"-mcp-server.mjs")
        result = subprocess.run(["node", str(path), command, "--args", json.dumps(args)],
                                env=dict(self.env, **env), timeout=10, text=True, capture_output=True)
        self.assertTrue(result.stdout, result.stderr)
        return json.loads(result.stdout)

    def verify_api(self,**env):
        hook=self.home/"positive.cjs"
        hook.write_text("global.fetch=async()=>({ok:true,status:200,text:async()=>JSON.stringify({type:'message',content:[{text:'ok'}]})});")
        result=self.invoke("coding","status",{"force_verify":True},**env,NODE_OPTIONS="--require="+str(hook))
        self.assertEqual(result["providers"]["glm"]["state"],"READY")

    def test_fail_closed_before_spawn_and_no_empty_success(self):
        self.verify_api()
        for name, key in [("codex", "sandbox"), ("coding", "mode")]:
            args = dict(self.input, provider="glm")
            before = self.log.read_text() if self.log.exists() else ""
            denied = self.invoke(name, "run", dict(args, **{key: "typo"}))
            self.assertFalse(denied["ok"])
            self.assertEqual(before, self.log.read_text() if self.log.exists() else "")
            for kind in ["EMPTY", "MALFORMED"]:
                self.assertFalse(self.invoke(name, "run", args, **{kind: "1"})["ok"])

    def bind_codex_account(self):
        auth=self.codex_home/"auth.json"
        auth.parent.mkdir(exist_ok=True)
        auth.write_text(json.dumps({"auth_mode":"chatgpt","tokens":{"account_id":"fixture-account"}}))

    def test_codex_explicit_key_auth_is_local_to_the_fixture(self):
        self.codex_home.mkdir()
        auth=self.codex_home/"auth.json"
        auth.write_text(json.dumps({"auth_mode":"apikey","OPENAI_API_KEY":"fixture-key"}))
        self.assertTrue(self.invoke("codex","run",self.input)["ok"])
        reply=dict(self.input,thread_id="thread-1")
        self.assertTrue(self.invoke("codex","reply",reply)["ok"])
        auth.write_text(json.dumps({"auth_mode":"apikey","OPENAI_API_KEY":"different-key"}))
        self.assertIn("SESSION_MISMATCH",self.invoke("codex","reply",reply)["error"])

    def test_codex_catalog_fast_and_bound_reply(self):
        self.bind_codex_account()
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
        self.verify_api()
        self.assertTrue(self.invoke("codex", "run", dict(self.input, model="m", speed="standard"))["ok"])
        command = json.loads(self.log.read_text().splitlines()[-1])
        self.assertIn('service_tier="standard"', command)
        self.assertIn("read-only", command)
        self.assertTrue(self.invoke("coding", "run", dict(self.input, provider="glm"))["ok"])
        self.assertNotIn("bypassPermissions", self.log.read_text())

    def test_coding_readonly_alias_and_default_reply(self):
        self.verify_api()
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
            return self.invoke("coding", "status", {"verify_new": True, "force_verify": force}, FAIL=fail,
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
        self.assertEqual(result["bytes_prepared"], 80000)
        self.assertEqual(result["bytes_examined"], 0)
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
        self.verify_api()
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
            """if(args[0]==='auth') console.log('{"loggedIn":true,"accountId":"fixture"}');
else if (args[0]==='--version')"""))
        self.invoke("coding","status",dict(verify_new=False))
        args=dict(self.input,provider="claude-oauth")
        self.assertTrue(self.invoke("coding","run",args)["ok"])
        reply=dict(args,session_id="session-1")
        self.assertTrue(self.invoke("coding","reply",reply)["ok"])
        self.assertEqual(self.log.read_text().count('"auth"'),3)  # one per status, run and reply
        config.write_text(config.read_text()+"CLAUDE_OAUTH_MODEL=changed\n")
        self.assertIn("MISMATCH",self.invoke("coding","reply",reply)["error"])
        self.bind_codex_account()
        self.assertTrue(self.invoke("codex","run",self.input)["ok"])
        self.codex_home.mkdir(exist_ok=True)
        (self.codex_home/"config.toml").write_text('model = "changed"\n')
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
        self.verify_api()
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
        got=subprocess.check_output(["node","--input-type=module","-e",script,str(migrated)],cwd=ROOT,env=self.env,text=True)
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
        stale=subprocess.run([admin,"doctor"],env=env,capture_output=True,text=True)
        self.assertNotEqual(stale.returncode,0)
        self.assertIn("stale CODEX_BIN",stale.stderr)
        self.assertIn("refresh-binaries",stale.stderr)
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

    def test_delayed_invalid_and_idle_input_cannot_probe(self):
        import time
        probe=self.home/"never.cjs"
        probe.write_text("global.fetch=async()=>{require('fs').writeFileSync(process.env.HOME+'/probe','called');throw Error()}")
        env=dict(self.env,NODE_OPTIONS="--require="+str(probe))
        script=ROOT/"plugins/coding-bridge/scripts/coding-mcp-server.mjs"
        for data in ('{"verify_new":false}', '{"verify_new":"false"}','{"force_verify":1}',None):
            with subprocess.Popen(["node",script,"status","--json"],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE,text=True,env=env) as proc:
                if data:
                    time.sleep(.25)
                    out,_=proc.communicate(data,timeout=4)
                else:
                    proc.wait(timeout=3)
                    out=proc.stdout.read()
                self.assertFalse((self.home/"probe").exists())
                if data is None or data.endswith("false}"):
                    self.assertEqual(json.loads(out)["providers"]["glm"]["state"],"CONFIGURED")
                else:
                    self.assertNotEqual(proc.returncode,0)
                    self.assertIn("boolean",json.loads(out)["error"])

    def test_cold_expired_and_rotated_api_identity(self):
        args=dict(self.input,provider="glm")
        self.assertIn("UNVERIFIED",self.invoke("coding","run",args)["error"])
        self.assertFalse(self.log.exists())
        self.verify_api()
        self.assertTrue(self.invoke("coding","run",args)["ok"])
        cache=Path(self.env["CODING_BRIDGE_CACHE"])
        records=json.loads(cache.read_text())
        records["glm"]["expires"]=0
        cache.write_text(json.dumps(records))
        self.assertIn("UNVERIFIED",self.invoke("coding","run",args)["error"])
        file=Path(self.env["CODING_BRIDGE_ENV"])
        file.write_text(file.read_text().replace("fixture","rotated-key"))
        self.verify_api()
        self.assertIn("MISMATCH",self.invoke("coding","reply",dict(args,session_id="session-1"))["error"])
        for saved in (self.home/".local/state/coding-bridge/sessions").glob("*.json"):
            self.assertNotRegex(saved.read_text(),"fixture|rotated-key")

    def test_catalog_identity_speed_unpinned_default_and_dry_run(self):
        self.vendor.write_text(self.vendor.read_text().replace("is_default:true","is_default:false")
                              .replace(',{id:"standard"}',''))
        self.codex_home.mkdir()
        (self.codex_home/"config.toml").write_text('service_tier = "priority"\n')
        args=dict(self.input,speed="standard",dry_run=True)
        for _ in range(2):
            argv=self.invoke("codex","run",args)["args"]
            self.assertIn('service_tier="standard"',argv)
            self.assertNotIn("-m",argv)
        self.assertEqual(self.log.read_text().count('"debug"'),1)
        self.vendor.write_text(self.vendor.read_text().replace("0.177.3","0.177.4"))
        self.invoke("codex","run",args)
        self.assertEqual(self.log.read_text().count('"debug"'),2)
        self.assertIn("UNSUPPORTED_SPEED",self.invoke("codex","run",dict(args,speed="fast"))["error"])
        for name in ("generate-image","reply"):
            self.assertIn("UNSUPPORTED_DRY_RUN",self.invoke("codex",name,args)["error"])
        self.assertNotIn('"exec"',self.log.read_text())
        missing=self.bridge("codex","doctor","--offline",CODEX_BIN="/definitely/missing/node-fake")
        self.assertNotEqual(missing.returncode,0)
        self.assertIn("refresh-binaries",missing.stdout)

    def test_unavailable_reviewer_does_not_claim_coverage(self):
        patch="diff --git a/a b/a\n+change\n"
        git=self.home/"git"
        git.write_text("#!/bin/sh\nprintf '%s' '"+patch+"'")
        git.chmod(0o755)
        args=dict(self.input,provider="glm",target="range",base_sha="a"*40,head_sha="b"*40,
                  expected_diff_sha256=hashlib.sha256(patch.encode()).hexdigest())
        for reason in ("UNVERIFIED","failed"):
            if reason=="failed":
                self.verify_api()
            result=self.invoke("coding","review",args,EMPTY="1")
            self.assertIn(reason,result["reason"])
            self.assertFalse(result["complete"])
            self.assertEqual(result["files_prepared"],1)
            self.assertEqual(result["bytes_prepared"],len(patch))
            self.assertEqual(result["files_examined"],0)
            self.assertEqual(result["bytes_examined"],0)

    def test_concurrent_status_coalesces_nine_probes_and_accepts_201(self):
        cfg=Path(self.env["CODING_BRIDGE_ENV"])
        with cfg.open("a") as out:
            for i in range(8):
                out.write(f"TEST{i}_BASE_URL=https://fixture{i}.invalid\nTEST{i}_MODEL=model\nTEST{i}_API_KEY=fake\n")
        hook=self.home/"concurrent.cjs"
        hook.write_text("""const fs=require("node:fs");
let active=0;
global.fetch=async url=>{
  fs.appendFileSync(process.env.HOME+"/requests",JSON.stringify([url,++active])+"\\n");
  await new Promise(r=>setTimeout(r,50));
  active--;
  return {ok:true,status:201,text:async()=>JSON.stringify({type:"message",content:[]})};
};""")
        opts=dict(NODE_OPTIONS="--require="+str(hook))
        def mcp(args):
            lines=[json.dumps(dict(jsonrpc="2.0",method="tools/call",id=i,
                        params=dict(name="coding_bridge_status",arguments=x))) for i,x in enumerate(args)]
            proc=self.bridge("coding",data="\n".join(lines)+"\n",**opts)
            self.assertEqual(proc.returncode,0,proc.stderr)
            return [json.loads(x) for x in proc.stdout.splitlines()]
        errors=mcp([False,[],None,0,""])
        self.assertEqual([item["error"]["code"] for item in errors],[-32602]*5)
        self.assertFalse(self.log.exists())
        for args in ({},{"force_verify":False},{"ping":False}):
            self.assertEqual(self.invoke("coding","status",args,**opts)["providers"]["glm"]["state"],"CONFIGURED")
        self.assertFalse((self.home/"requests").exists())
        for controls in [{"verify_new":True},{"force_verify":True}]:
            rows=mcp([controls,controls])
            self.assertEqual(len(rows),2)
            for row in rows:
                body=json.loads(row["result"]["content"][0]["text"])
                self.assertEqual(len(body["ready_providers"]),9)
                self.assertEqual(body["providers"]["glm"]["anthropic_check"]["http_status"],201)
            log=self.home/"requests"
            probes=[json.loads(x) for x in log.read_text().splitlines()]
            self.assertEqual(len(probes),9)
            self.assertEqual(len(set(url for url,_ in probes)),9)
            self.assertLessEqual(max(n for _,n in probes),4)
            log.unlink()

    def test_changed_version_with_same_executable_is_stale(self):
        self.vendor.write_text(self.vendor.read_text().replace('console.log("codex 0.177.3")',
                              'console.log(process.env.VENDOR_VERSION)'))
        self.verify_api(VENDOR_VERSION="one")
        args=dict(self.input,provider="glm")
        self.assertTrue(self.invoke("coding","run",args,VENDOR_VERSION="one")["ok"])
        change=dict(VENDOR_VERSION="two")
        result=self.invoke("coding","status",{},**change)
        self.assertEqual(result["providers"]["glm"]["state"],"STALE")
        before=self.log.read_text().count('"--output-format"')
        self.assertIn("PROVIDER_STALE",self.invoke("coding","run",args,**change)["error"])
        self.assertEqual(before,self.log.read_text().count('"--output-format"'))
        self.verify_api(**change)
        self.assertTrue(self.invoke("coding","run",args,**change)["ok"])

    def test_codex_session_is_bound_to_effective_login(self):
        auth=self.codex_home/"auth.json"
        auth.parent.mkdir()
        def write(account,token):
            auth.write_text(json.dumps({"tokens":{"account_id":account,"access_token":token}}))
        write("first-account","secret-token")
        self.assertTrue(self.invoke("codex","run",self.input)["ok"])
        reply=dict(self.input,thread_id="thread-1")
        write("first-account","rotated-token")
        self.assertTrue(self.invoke("codex","reply",reply)["ok"])
        write("second-account","rotated-token")
        self.assertIn("SESSION_MISMATCH",self.invoke("codex","reply",reply)["error"])
        write("first-account","rotated-token")
        self.assertIn("SESSION_MISMATCH",self.invoke("codex","reply",reply,OPENAI_API_KEY="changed-key")["error"])
        for path in (self.home/".local/state/codex-bridge/sessions").glob("*.json"):
            self.assertNotRegex(path.read_text(),"first-account|secret-token|changed-key")

    def test_refresh_preserves_external_pin_and_repairs_mcp_argv(self):
        outside=self.home/"outside"
        outside.mkdir()
        pin=outside/"vendor-codex"
        self.vendor.rename(pin)
        # Deterministically simulate rediscovery missing codex even on developer machines.
        which=self.home/"which"
        which.write_text('#!/bin/sh\nif [ "$1" = codex ]; then exit 1; fi\nexec /usr/bin/which "$@"\n')
        which.chmod(0o755)
        env=dict(self.env,CLAUDE_BIN=str(pin),CODEX_BIN=str(pin))
        subprocess.run(["node",str(ROOT/"evolve-engine/bin/admin.mjs"),"install",str(ROOT)],
                       env=env,check=True,capture_output=True)
        env.pop("CODEX_BIN")
        admin=self.home/".local/bin/all-in-1-swarm"
        path=self.home/".gemini/config/plugins/codex-bridge/mcp_config.json"
        def refresh():
            subprocess.run([admin,"refresh-binaries"],env=env,check=True,capture_output=True)
            server=json.loads(path.read_text())["mcpServers"]["codex"]
            self.assertEqual(server["env"]["CODEX_BIN"],str(pin))
            self.assertIn(str(pin),(admin.parent/"codex-bridge").read_text())
        refresh()
        for field,bad in [("args",["${PLUGIN_ROOT}/scripts/missing.mjs"]),("command","/missing/node")]:
            cfg=json.loads(path.read_text())
            cfg["mcpServers"]["codex"][field]=bad
            path.write_text(json.dumps(cfg))
            result=subprocess.run([admin,"doctor"],env=env,capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn("refresh-binaries",result.stderr)
            refresh()
        subprocess.run([admin,"doctor"],env=env,check=True,capture_output=True)

    def test_oauth_refresh_invalidates_session_after_account_switch(self):
        cfg=Path(self.env["CODING_BRIDGE_ENV"])
        cfg.write_text(cfg.read_text().replace("CLAUDE_OAUTH_ENABLED=false","CLAUDE_OAUTH_ENABLED=true"))
        self.vendor.write_text(self.vendor.read_text().replace("if (args[0]==='--version')",
            """if(args[0]==='auth') console.log(JSON.stringify({loggedIn:true,accountId:process.env.ACCOUNT}));
else if (args[0]==='--version')"""))
        args=dict(self.input,provider="claude-oauth")
        self.assertTrue(self.invoke("coding","run",args,ACCOUNT="first-account")["ok"])
        immediate=self.invoke("coding","reply",dict(args,session_id="session-1"),ACCOUNT="second-account")
        self.assertIn("SESSION_MISMATCH",immediate["error"])
        self.verify_api(ACCOUNT="second-account")
        result=self.invoke("coding","reply",dict(args,session_id="session-1"),ACCOUNT="second-account")
        self.assertIn("SESSION_MISMATCH",result["error"])
        self.assertNotIn("--resume",self.log.read_text())
        files=list((self.home/".local/state/coding-bridge/sessions").glob("*.json"))
        self.assertTrue(files)
        self.assertNotIn("first-account",files[0].read_text())

    def test_strict_coding_cli_flags_never_reach_discovery(self):
        task=json.dumps(dict(self.input,provider="glm"))
        for args in [
            ["status","--args",'{"verify_new":true}',"--args",'{"verify_new":false}'],
            ["coding_bridge_status","--args-file","missing","--args-file","again"],
            ["status","--stdin","--stdin"],["status","--json","--brief"],
            ["status","--verify-new"],["run","--dry-run","--args",task],
            ["coding_agent_run","--args",task,"--offline"],
            ["reply","--brief"],["review","unexpected"],["doctor","--args","{}"],
        ]:
            with self.subTest(args=args):
                proc=self.bridge("coding",*args)
                self.assertNotEqual(proc.returncode,0)
                self.assertRegex(json.loads(proc.stdout)["error"],"Unsupported|repeated|Choose")
        self.assertIn("Unsupported",self.invoke("coding","run",dict(self.input,provider="glm",dry_run=True))["error"])
        self.assertFalse(self.log.exists())

    def test_codex_generic_login_cannot_bind_thread(self):
        self.vendor.write_text(self.vendor.read_text().replace("not logged in","Logged in using ChatGPT"))
        result=self.invoke("codex","run",self.input,ACCOUNT="one")
        self.assertTrue(result["ok"])
        self.assertFalse(result["resumable"])
        denied=self.invoke("codex","reply",dict(self.input,thread_id="thread-1"),ACCOUNT="two")
        self.assertFalse(denied["ok"])
        self.assertNotIn('"resume"',self.log.read_text())

    def test_ambient_key_cannot_bind_an_unidentified_chatgpt_thread(self):
        self.vendor.write_text(self.vendor.read_text().replace("not logged in","Logged in using ChatGPT"))
        self.env["OPENAI_API_KEY"]="constant-ambient-key"
        auth=self.codex_home/"auth.json"
        auth.parent.mkdir()
        for mode in [None,"chatgpt"]:
            with self.subTest(mode=mode):
                if mode:
                    auth.write_text(json.dumps({"auth_mode":mode,"tokens":{"access_token":"first"},
                                                "OPENAI_API_KEY":"constant-ambient-key"}))
                result=self.invoke("codex","run",self.input,ACCOUNT="first")
                self.assertTrue(result["ok"])
                self.assertFalse(result["resumable"])
                if mode:
                    auth.write_text(auth.read_text().replace("first","second"))
                reply=dict(self.input,thread_id=result["thread_id"])
                self.assertFalse(self.invoke("codex","reply",reply,ACCOUNT="second")["ok"])
        self.assertNotIn('"resume"',self.log.read_text())
        self.assertFalse((self.home/".local/state/codex-bridge/sessions").exists())

    def test_strict_codex_cli_flags_never_reach_discovery_or_execution(self):
        task=json.dumps(self.input)
        dry=json.dumps(dict(self.input,dry_run=True))
        for args in [
            ["run","--dry-run=true"],["run","--bogus"],["run","--args",task,"--args",dry],
            ["codex_run","--dry-run","--dry-run"],["run","--args",task,"--args-file","missing"],
            ["run","--args-file","missing","--args-file","other"],["run","--args","--dry-run"],
            ["run","--args-file"],["run","--args","[]"],["run","--args","null"],
            ["run","--model","m"],["codex_review","--offline"],["reply","--dry-run"],
            ["generate-image","--dry-run"],["models","--model"],["models","--model","m","--model","n"],
            ["codex_status","--json","--brief"],["doctor","--offline","--offline"],
        ]:
            with self.subTest(args=args):
                result=self.bridge("codex","--cli",*args,data=task)
                self.assertNotEqual(result.returncode,0)
                self.assertFalse(json.loads(result.stdout)["ok"])
        self.assertFalse(self.log.exists())
        valid=self.bridge("codex","--cli","codex_run","--dry-run","--args",task)
        self.assertTrue(json.loads(valid.stdout)["dry_run"])
        self.assertFalse(self.log.exists())

    def test_grok_negative_login_overrides_models_and_known_principal(self):
        self.env["GROK_BIN"]=str(self.vendor)
        Path(self.env["CODING_BRIDGE_ENV"]).write_text(
            "CLAUDE_OAUTH_ENABLED=false\nGROK_OAUTH_ENABLED=true\nCURSOR_OAUTH_ENABLED=false\nDEVIN_OAUTH_ENABLED=false\n")
        self.vendor.write_text(self.vendor.read_text().replace("if (args[0]==='--version')",
            """if(args[0]==='models') console.log(JSON.stringify({models:["grok"],accountId:"first",...JSON.parse(process.env.AUTH)}));
else if(args.includes('-p')) console.log(JSON.stringify({text:'answer',sessionId:'grok-session'}));
else if (args[0]==='--version')"""))
        args=dict(self.input,provider="grok-oauth")
        self.assertTrue(self.invoke("coding","run",args,AUTH='{"loggedIn":true}')["ok"])
        for denial in [{"loggedIn":False},{"logged_in":False},{"loggedIn":True,"authenticated":False},
                       {"auth":{"isAuthenticated":False}},{"status":"logged_out"}]:
            with self.subTest(denial=denial):
                auth=json.dumps(denial)
                status=self.invoke("coding","status",{"force_verify":True},AUTH=auth)
                provider=status["providers"]["grok-oauth"]
                self.assertNotEqual(provider["state"],"READY")
                self.assertFalse(provider["oauth_status"]["logged_in"])
                for cmd,task in [("run",args),("reply",dict(args,session_id="grok-session"))]:
                    self.assertIn("PROVIDER_BLOCKED",self.invoke("coding",cmd,task,AUTH=auth)["error"])
        self.assertNotIn('"-r"',self.log.read_text())
        self.assertEqual(self.log.read_text().count('"-p"'),1)

    def test_grok_requires_stable_identity_and_allows_token_rotation(self):
        self.env["GROK_BIN"]=str(self.vendor)
        cfg=Path(self.env["CODING_BRIDGE_ENV"])
        cfg.write_text(cfg.read_text().replace("GROK_OAUTH_ENABLED=false","GROK_OAUTH_ENABLED=true"))
        self.vendor.write_text(self.vendor.read_text().replace("if (args[0]==='--version')",
            """if(args[0]==='models') console.log(JSON.stringify({models:["grok"],accountId:process.env.ACCOUNT,token:process.env.TOKEN}));
else if(args.includes('-p')) console.log(JSON.stringify({text:'answer',sessionId:process.env.SESSION || 'grok-session'}));
else if (args[0]==='--version')"""))
        args=dict(self.input,provider="grok-oauth")
        reply=dict(args,session_id="grok-session")
        bound=self.invoke("coding","run",args,ACCOUNT="one",TOKEN="first")
        self.assertTrue(bound["ok"])
        self.assertEqual(bound["session_id"],reply["session_id"])
        for env in [dict(ACCOUNT="two"),{}]:
            self.assertFalse(self.invoke("coding","reply",reply,**env)["ok"])
        unbound=self.invoke("coding","run",args,SESSION="generic")
        self.assertFalse(unbound["resumable"])
        self.assertFalse(self.invoke("coding","reply",dict(args,session_id="generic"))["ok"])
        self.assertNotIn('"-r"',self.log.read_text())
        self.assertTrue(self.invoke("coding","reply",reply,ACCOUNT="one",TOKEN="rotated")["ok"])
        self.assertEqual(self.log.read_text().count('"-r"'),1)

    def test_claude_late_reply_cannot_join_preflight_from_previous_account(self):
        cfg=Path(self.env["CODING_BRIDGE_ENV"])
        cfg.write_text(cfg.read_text().replace("CLAUDE_OAUTH_ENABLED=false","CLAUDE_OAUTH_ENABLED=true"))
        account=self.home/"principal"
        account.write_text("first")
        self.vendor.write_text(self.vendor.read_text().replace("if (args[0]==='--version')",
            """if(args[0]==='auth'){
  const fs=require("node:fs"),home=process.env.HOME;
  const accountId=fs.readFileSync(home+"/principal","utf8");
  if(fs.existsSync(home+"/hold") && !fs.existsSync(home+"/sampled")){
    fs.writeFileSync(home+"/sampled",accountId);
    const until=Date.now()+8000;
    while(fs.existsSync(home+"/hold") && Date.now()<until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
  } else fs.writeFileSync(home+"/latest",accountId);
  console.log(JSON.stringify({loggedIn:true,accountId}));
}
else if (args[0]==='--version')"""))
        args=dict(self.input,provider="claude-oauth")
        self.assertTrue(self.invoke("coding","run",args,CLAUDE_CODE_OAUTH_TOKEN="initial")["ok"])
        script=ROOT/"plugins/coding-bridge/scripts/coding-mcp-server.mjs"
        hold=self.home/"hold"
        hold.touch()
        def wait_for(path,value):
            deadline=time.monotonic()+5
            while time.monotonic()<deadline:
                if path.exists() and path.read_text()==value:
                    return True
                time.sleep(.01)
            return False
        with subprocess.Popen(["node",script],env=self.env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE,text=True) as p:
            def send(i,name,arguments):
                p.stdin.write(json.dumps(dict(id=i,jsonrpc="2.0",method="tools/call",
                    params=dict(name=name,arguments=arguments)))+"\n")
                p.stdin.flush()
            try:
                send(1,"coding_bridge_status",dict(verify_new=False))
                self.assertTrue(wait_for(self.home/"sampled","first"))
                account.write_text("second")
                send(2,"coding_agent_reply",dict(args,session_id="session-1"))
                self.assertTrue(wait_for(self.home/"latest","second"))
            finally:
                hold.unlink()
                out,err=p.communicate(timeout=15)
        self.assertEqual(p.returncode,0,err)
        rows={row["id"]:row for row in map(json.loads,out.splitlines())}
        self.assertIn("SESSION_MISMATCH",rows[2]["result"]["content"][0]["text"])
        self.assertNotIn("--resume",self.log.read_text())
        account.write_text("first")
        self.assertTrue(self.invoke("coding","reply",dict(args,session_id="session-1"),
                                    CLAUDE_CODE_OAUTH_TOKEN="rotated")["ok"])

    def test_feishu_refresh_retains_pins_and_doctor_checks_effective_overrides(self):
        outside=self.home/"off path's tools"
        outside.mkdir()
        which=self.home/"which"
        which.write_text('#!/bin/sh\ncase "$1" in agy|lark-cli) exit 1;; esac\nexec /usr/bin/which "$@"\n')
        which.chmod(0o755)
        pins={}
        for key in ["FEISHU_DEFAULT_AGY_BIN","FEISHU_DEFAULT_LARK_BIN"]:
            exe=outside/key
            exe.write_text("#!/bin/sh\nexit 0\n")
            exe.chmod(0o755)
            pins[key]=str(exe)
        subprocess.run(["node",ROOT/"evolve-engine/bin/admin.mjs","install",ROOT],env=dict(self.env,**pins),
                       check=True,capture_output=True)
        admin=self.home/".local/bin/all-in-1-swarm"
        shim=admin.parent/"all-in-1-swarm-feishu"
        def call(command,**env):
            return subprocess.run([admin,command],env=dict(self.env,**env),capture_output=True,text=True)
        original=shim.read_bytes()
        self.assertEqual(call("refresh-binaries").returncode,0)
        self.assertEqual(original,shim.read_bytes())
        self.assertEqual(call("doctor").returncode,0)
        for key,path in pins.items():
            exe=Path(path)
            exe.chmod(0o600)
            broken=call("doctor")
            self.assertNotEqual(broken.returncode,0)
            self.assertIn(key,broken.stderr)
            self.assertNotEqual(call("refresh-binaries").returncode,0)
            self.assertEqual(shim.read_bytes(),original)
            exe.chmod(0o755)
        self.assertNotEqual(call("doctor",AGY_BIN="/missing/agy").returncode,0)
        (self.home/".config/feishu-bridge.env").write_text("LARK_BIN=/missing/lark-cli\n")
        self.assertNotEqual(call("doctor").returncode,0)

    def test_doctor_resolves_bare_feishu_defaults_when_configured(self):
        # Keep the fixture independent of any real Feishu binaries on the host.
        (self.home/"claude").symlink_to(self.vendor)
        which=self.home/"which"
        which.write_text('#!/bin/sh\ncase "$1" in agy|lark-cli) test -x "$HOME/$1" || exit 1;; esac\nexec /usr/bin/which "$@"\n')
        which.chmod(0o755)
        subprocess.run(["node",ROOT/"evolve-engine/bin/admin.mjs","install",ROOT],
                       env=self.env,check=True,capture_output=True)
        admin=self.home/".local/bin/all-in-1-swarm"
        def doctor():
            return subprocess.run([admin,"doctor"],env=self.env,capture_output=True,text=True)
        unconfigured=doctor()
        self.assertEqual(unconfigured.returncode,0,unconfigured.stderr)
        config=self.home/".config/feishu-bridge.env"
        config.write_text("FEISHU_ALLOWED_OPEN_IDS=ou_fixture\nAGY_BIN=agy\nLARK_BIN=lark-cli\n")
        config.chmod(0o600)
        missing=doctor()
        self.assertNotEqual(missing.returncode,0)
        for part in ("AGY_BIN=agy","LARK_BIN=lark-cli","PATH","feishu-bridge.env"):
            self.assertIn(part,missing.stderr)
        for name in ("agy","lark-cli"):
            binary=self.home/name
            binary.write_text("#!/bin/sh\nexit 0\n")
            binary.chmod(0o755)
        configured=doctor()
        self.assertEqual(configured.returncode,0,configured.stderr)

    def test_codex_model_tables_follow_cli_configuration(self):
        for name,expected in [("README.md","Configured Codex CLI model"),("README.zh-CN.md","Codex CLI 配置的默认模型")]:
            rows=[line for line in (ROOT/name).read_text().splitlines()
                  if line.startswith(("| `codex` |","| **`codex`** |")) and "ChatGPT OAuth" in line]
            self.assertEqual(len(rows),2)
            for row in rows:
                self.assertIn(expected,row.split("|")[3])

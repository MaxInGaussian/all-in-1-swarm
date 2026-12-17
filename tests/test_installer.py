from pathlib import Path
import unittest
import os
import tempfile
import shutil
import subprocess


class InstallerSafety(unittest.TestCase):
    def test_remote_clone_never_removes_destination(self):
        script = (Path(__file__).parents[1] / "install.ps1").read_text()
        remote = script.split("$GitBin = Find-Binary", 1)[1].split("$AgyConfigDir =")[0]
        self.assertNotIn("Remove-PathSafely -Path $InstallDir", remote)
        self.assertNotIn("Remove-Item", remote)
        self.assertIn("Remove-PathSafely -Path $stage", remote)
        self.assertLess(remote.index("rev-parse"), remote.index("$InstallAction = 'install-source'"))

    def test_powershell_manual_upgrade_uses_validated_shared_deployment(self):
        root=Path(__file__).resolve().parents[1]
        script=(root/"install.ps1").read_text()
        self.assertIn("@($admin, $InstallAction, $RepoDir)",script)
        self.assertNotIn("$InstallDir, 'checkout'",script)
        self.assertNotIn("::Move($stage, $InstallDir)",script)
        self.assertIn("::Copy($ExampleFile, $TargetFile, $false)",script)
        self.assertNotIn("WriteAllText",script)
        for name in ("EvolveEngineDir","FeishuBridgeDir","BinDir","PluginsDir"):
            self.assertNotIn("Remove-PathSafely -Path $"+name,script)
        with tempfile.TemporaryDirectory() as d:
            home=Path(d)
            cfg=home/".gemini/config"
            entry=cfg/"evolve-engine/bin/all-in-1-swarm-evolve.mjs"
            entry.parent.mkdir(parents=True)
            entry.write_text("// manual installation")
            link=home/".local/bin"/("all-in-1-swarm-evolve.cmd" if os.name=="nt" else "all-in-1-swarm-evolve")
            link.parent.mkdir(parents=True)
            link.symlink_to(entry)
            creds=home/".config/coding-bridge.env"
            creds.parent.mkdir()
            creds.write_text("EXAMPLE_KEY=preserve")
            env=dict(os.environ, HOME=d, USERPROFILE=d, ALL_IN_1_SWARM_DIR=str(home/"data"))
            pwsh=shutil.which("pwsh") or shutil.which("powershell")
            cmd=([pwsh,"-NoProfile","-NonInteractive","-File",str(root/"install.ps1")] if pwsh
                 else ["node",str(root/"evolve-engine/bin/admin.mjs"),"install",str(root)])
            subprocess.run(cmd,cwd=root,env=env,check=True,capture_output=True)
            self.assertFalse(link.is_symlink())
            self.assertTrue(link.is_file())
            self.assertEqual(creds.read_text(),"EXAMPLE_KEY=preserve")
            backup=next(cfg.glob("evolve-engine.previous-*"))
            self.assertEqual((backup/"bin"/entry.name).read_text(),"// manual installation")
            self.assertEqual(entry.read_bytes(),(root/"evolve-engine/bin"/entry.name).read_bytes())

    def test_failed_staged_source_and_linked_refresh_do_not_publish(self):
        root=Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as d:
            home=Path(d)
            base=home/"data"
            source=base/"source"
            cfg=home/".gemini/config"
            bin_dir=home/".local/bin"
            stub=home/"git"
            # Simulate a remote clone locally, with a different skill and
            # a syntactically valid entrypoint whose dependency is missing.
            stub.write_text("""#!/bin/bash
set -eu
if [[ "$1" == clone ]]; then
  dest="${!#}"
  mkdir "$dest/.git"
  for part in skills plugins setup_feishu.sh coding-bridge.env.example feishu-bridge.env.example; do
    cp -R "$FIXTURE/$part" "$dest/"
  done
  for part in evolve-engine feishu-bridge; do
    mkdir "$dest/$part"
    cp -R "$FIXTURE/$part/bin" "$FIXTURE/$part/lib" "$dest/$part/"
  done
  echo "$REV" >> "$dest/skills/all-in-1-swarm/SKILL.md"
  if [[ "$REV" == bad ]]; then
    echo 'import "./missing.mjs";' >> "$dest/evolve-engine/bin/all-in-1-swarm-evolve.mjs"
  fi
elif [[ "$3" == remote ]]; then
  echo "$ALL_IN_1_SWARM_REPO"
elif [[ "$3" == checkout && "$2" == "$ALL_IN_1_SWARM_DIR/source" ]]; then
  echo changed >> "$2/skills/all-in-1-swarm/SKILL.md"
fi
""")
            stub.chmod(0o755)
            env=dict(HOME=d,PATH=d+os.pathsep+os.environ["PATH"],FIXTURE=str(root),
                     ALL_IN_1_SWARM_DIR=str(base),ALL_IN_1_SWARM_REPO="fixture")
            def install(revision):
                return subprocess.run(["bash"],input=(root/"install.sh").read_text(),text=True,
                                      capture_output=True,env=dict(env,REV=revision))
            first=install("first")
            self.assertEqual(first.returncode,0,first.stderr)
            state=base/"state/evolve/keep"
            state.write_text("state")
            creds=home/".config/coding-bridge.env"
            creds.write_text("preserve")
            skill=cfg/"skills/all-in-1-swarm/SKILL.md"
            self.assertTrue(skill.resolve().is_relative_to(source.resolve()))
            entry=cfg/"evolve-engine/bin/all-in-1-swarm-evolve.mjs"
            fixed=[skill,entry,creds,state,bin_dir/"coding-bridge"]
            before=[(p.stat().st_ino,p.read_bytes()) for p in fixed]
            self.assertNotEqual(install("bad").returncode,0)
            self.assertEqual(before,[(p.stat().st_ino,p.read_bytes()) for p in fixed])
            plugin=cfg/"plugins/coding-bridge"
            target=home/"external"
            plugin.rename(target)
            plugin.symlink_to(target,target_is_directory=True)
            pin=target/"mcp_config.json"
            saved=pin.read_bytes()
            admin=bin_dir/"all-in-1-swarm"
            refresh=subprocess.run([admin,"refresh-binaries"],capture_output=True,env=env)
            self.assertNotEqual(refresh.returncode,0)
            self.assertEqual(pin.read_bytes(),saved)
            self.assertEqual(list(target.glob("mcp_config.json.previous-*")),[])
            self.assertEqual(before,[(p.stat().st_ino,p.read_bytes()) for p in fixed])
            plugin.unlink()
            target.rename(plugin)
            self.assertEqual(install("second").returncode,0)
            self.assertTrue(skill.read_text().endswith("second\n"))
            self.assertEqual((state.read_text(),creds.read_text()),("state","preserve"))
            with entry.open("a") as stream:
                stream.write('\nimport "./missing.mjs";\n')
            doctor=subprocess.run([admin,"doctor"],capture_output=True,text=True,env=env)
            self.assertNotEqual(doctor.returncode,0)
            self.assertIn("reinstall",doctor.stderr)

    def test_merge_legacy_runs_without_redirecting_new_workspaces(self):
        root=Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as d:
            home=Path(d)
            base=home/"custom"
            legacy=home/".local/share/all-in-1-swarm"
            project="a"*64
            migrated=base/"state/evolve"/project
            old=legacy/"evolve"/project
            work=legacy/"evolve.workspaces"/project/"old"
            for run in [migrated/"same",old/"same",old/"old",work]:
                run.mkdir(parents=True)
                (run/"data").write_text(str(run))
            env=dict(os.environ,HOME=d,USERPROFILE=d,ALL_IN_1_SWARM_DIR=str(base))
            result=subprocess.run(["node","evolve-engine/bin/admin.mjs","migrate"],cwd=root,
                                  text=True,capture_output=True,env=env,check=True)
            self.assertIn("collision",result.stderr)
            self.assertEqual((migrated/"same/data").read_text(),str(migrated/"same"))
            self.assertEqual((migrated/"old/data").read_text(),str(old/"old"))
            def workspace(run):
                script='import {Store} from "./evolve-engine/lib/store.mjs";console.log(new Store(process.argv[1]).workerDirectory())'
                return Path(subprocess.check_output(["node","--input-type=module","-e",script,str(migrated/run)],
                                                    cwd=root,text=True).strip())
            self.assertEqual(workspace("old"),work.resolve())
            work.rename(work.with_name("removed"))
            self.assertEqual(workspace("new"),base/"state/evolve.workspaces"/project/"new")

    def test_upgrades_and_uninstall_never_leave_backups_inside_scanned_plugin_or_skill_dirs(self):
        root=Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory() as d:
            home=Path(d)
            base=home/"data"
            cfg=home/".gemini/config"
            env=dict(os.environ,HOME=d,USERPROFILE=d,ALL_IN_1_SWARM_DIR=str(base))
            admin=root/"evolve-engine/bin/admin.mjs"
            subprocess.run(["node",str(admin),"install",str(root)],cwd=root,env=env,check=True,capture_output=True)
            # Seed legacy stale backups inside Antigravity-scanned plugins/ and skills/.
            legacy_plugin=cfg/"plugins/codex-bridge.previous-deadbeef"
            legacy_plugin.mkdir(parents=True)
            (legacy_plugin/"marker").write_text("legacy")
            legacy_skill=cfg/"skills/all-in-1-swarm.previous-deadbeef"
            legacy_skill.mkdir(parents=True)
            (legacy_skill/"SKILL.md").write_text("legacy")
            # Re-install (upgrade) must move backups out of plugins/ and skills/ into .backups/.
            subprocess.run(["node",str(admin),"install",str(root)],cwd=root,env=env,check=True,capture_output=True)
            for scanned in (cfg/"plugins", cfg/"skills"):
                polluting=[p.name for p in scanned.iterdir() if ".previous-" in p.name or ".uninstalled-" in p.name]
                self.assertEqual(polluting, [], f"Backup pollution left in {scanned}: {polluting}")
            self.assertTrue((cfg/".backups").is_dir())
            # Uninstall must also leave plugins/ and skills/ free of .uninstalled-* entries.
            installed_admin=home/".local/bin"/("all-in-1-swarm.cmd" if os.name=="nt" else "all-in-1-swarm")
            subprocess.run([str(installed_admin),"uninstall","--keep-state"],cwd=root,env=env,check=True,capture_output=True)
            for scanned in (cfg/"plugins", cfg/"skills"):
                polluting=[p.name for p in scanned.iterdir() if ".previous-" in p.name or ".uninstalled-" in p.name]
                self.assertEqual(polluting, [], f"Uninstall pollution left in {scanned}: {polluting}")

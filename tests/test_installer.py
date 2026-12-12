from pathlib import Path
import unittest
import os
import tempfile
import shutil
import subprocess


class InstallerSafety(unittest.TestCase):
    def test_remote_clone_never_removes_destination(self):
        script = (Path(__file__).parents[1] / "install.ps1").read_text()
        remote = script.split("$GitBin = Find-Binary", 1)[1].split("$RepoDir = $InstallDir")[0]
        self.assertNotIn("Remove-PathSafely -Path $InstallDir", remote)
        self.assertNotIn("Remove-Item", remote)
        self.assertIn("Remove-PathSafely -Path $stage", remote)
        self.assertLess(remote.index("rev-parse"), remote.index("::Move($stage, $InstallDir)"))

    def test_powershell_manual_upgrade_uses_validated_shared_deployment(self):
        root=Path(__file__).resolve().parents[1]
        script=(root/"install.ps1").read_text()
        self.assertIn("@($admin, 'install', $RepoDir)",script)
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

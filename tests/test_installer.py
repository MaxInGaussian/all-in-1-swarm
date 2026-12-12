from pathlib import Path
import unittest


class InstallerSafety(unittest.TestCase):
    def test_remote_clone_never_removes_destination(self):
        script = (Path(__file__).parents[1] / "install.ps1").read_text()
        remote = script.split("$GitBin = Find-Binary", 1)[1].split("$RepoDir = $InstallDir")[0]
        self.assertNotIn("Remove-PathSafely -Path $InstallDir", remote)
        self.assertNotIn("Remove-Item", remote)
        self.assertIn("Remove-PathSafely -Path $stage", remote)
        self.assertLess(remote.index("rev-parse"), remote.index("::Move($stage, $InstallDir)"))

[CmdletBinding()]
param(
    [switch]$AddToPath
)

$ErrorActionPreference = 'Stop'

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Content
    )
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Content, $Utf8NoBom)
}

function Escape-BatchValue {
    param([string]$Value)
    if ($null -eq $Value) { return '' }
    return $Value.Replace('%', '%%')
}

function Invoke-NativeCommand {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & $FilePath @Arguments | Out-Host
        return [int]$LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Invoke-NativeWithStdin {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string]$StdinText,
        [string[]]$Arguments = @()
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $StdinText | & $FilePath @Arguments | Out-Host
        return [int]$LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Invoke-NativeCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @()
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = (& $FilePath @Arguments 2>&1 | Out-String)
        return [PSCustomObject]@{
            ExitCode = $LASTEXITCODE
            Output   = $output.Trim()
        }
    } finally {
        $ErrorActionPreference = $prev
    }
}

function Test-ExecutableFile {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
        return $true
    } catch {
        return $false
    }
}

function Find-Binary {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [string[]]$ExtraDirs = @()
    )
    $extensions = if ($Name -match '\.(exe|cmd|bat)$') { @('') } else { @('.cmd', '.exe', '.bat', '') }

    foreach ($dir in $ExtraDirs) {
        if ([string]::IsNullOrWhiteSpace($dir)) { continue }
        foreach ($ext in $extensions) {
            $candidate = Join-Path $dir ($Name + $ext)
            if (Test-ExecutableFile $candidate) {
                return (Resolve-Path -LiteralPath $candidate).Path
            }
        }
    }

    $pathDirs = @()
    if ($env:PATH) {
        $pathDirs = $env:PATH.Split([System.IO.Path]::PathSeparator) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    }
    foreach ($dir in $pathDirs) {
        foreach ($ext in $extensions) {
            $candidate = Join-Path $dir ($Name + $ext)
            if (Test-ExecutableFile $candidate) {
                return (Resolve-Path -LiteralPath $candidate).Path
            }
        }
    }

    try {
        $cmd = Get-Command -Name $Name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source -and (Test-ExecutableFile $cmd.Source)) {
            return $cmd.Source
        }
    } catch {}

    return $null
}

function Resolve-ExplicitBinary {
    param(
        [string]$Explicit,
        [string]$DefaultName,
        [string[]]$ExtraDirs = @()
    )
    if (-not [string]::IsNullOrWhiteSpace($Explicit)) {
        if ($Explicit -notmatch '[\\/]') {
            return (Find-Binary -Name $Explicit -ExtraDirs $ExtraDirs)
        }
        if ([System.IO.Path]::IsPathRooted($Explicit)) {
            return $Explicit
        }
        return [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $Explicit))
    }
    if (-not [string]::IsNullOrWhiteSpace($DefaultName)) {
        return (Find-Binary -Name $DefaultName -ExtraDirs $ExtraDirs)
    }
    return $null
}

function Remove-PathSafely {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    $isReparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
    if ($isReparse) {
        if ($item.PSIsContainer) {
            [System.IO.Directory]::Delete($Path)
        } else {
            [System.IO.File]::Delete($Path)
        }
    } elseif ($item.PSIsContainer) {
        Remove-Item -LiteralPath $Path -Recurse -Force
    } else {
        Remove-Item -LiteralPath $Path -Force
    }
}

function Sync-Directory {
    param(
        [Parameter(Mandatory = $true)][string]$Source,
        [Parameter(Mandatory = $true)][string]$Destination
    )
    try {
        Remove-PathSafely -Path $Destination
        Copy-Item -LiteralPath $Source -Destination $Destination -Recurse -Force
    } catch {
        # On Windows, an active MCP process may hold a directory handle; overwrite files in place.
        if (-not (Test-Path -LiteralPath $Destination)) {
            New-Item -ItemType Directory -Path $Destination -Force | Out-Null
        }
        Copy-Item -Path (Join-Path $Source '*') -Destination $Destination -Recurse -Force
    }
}

function Protect-PrivateFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    try {
        $user = if ($env:USERDOMAIN -and $env:USERNAME) { "$($env:USERDOMAIN)\$($env:USERNAME)" } elseif ($env:USERNAME) { $env:USERNAME } else { $null }
        if ($user) {
            $null = Invoke-NativeCapture -FilePath 'icacls.exe' -Arguments @($Path, '/inheritance:r', '/grant:r', "${user}:(R,W)")
        }
    } catch {}
}

function Initialize-EnvFile {
    param(
        [Parameter(Mandatory = $true)][string]$TargetFile,
        [Parameter(Mandatory = $true)][string]$ExampleFile,
        [Parameter(Mandatory = $true)][string]$CreateMessage
    )
    if (Test-Path -LiteralPath $TargetFile) {
        $item = Get-Item -LiteralPath $TargetFile -Force
        $isReparse = [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
        if ($isReparse -or $item.PSIsContainer) {
            throw "Expected a regular credentials file at $TargetFile."
        }
        Protect-PrivateFile -Path $TargetFile
        Write-Host "==> Kept existing $TargetFile."
    } else {
        $parent = Split-Path -Parent $TargetFile
        if ($parent -and -not (Test-Path -LiteralPath $parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        Copy-Item -LiteralPath $ExampleFile -Destination $TargetFile
        Protect-PrivateFile -Path $TargetFile
        Write-Host "==> Created $TargetFile. $CreateMessage"
    }
}

# Resolve home directory (honors USERPROFILE / HOME overrides for isolated tests).
$HomeDir = if ($env:USERPROFILE) {
    $env:USERPROFILE
} elseif ($env:HOME) {
    $env:HOME
} else {
    [Environment]::GetFolderPath('UserProfile')
}

$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { '' }
if ($ScriptDir -and
    (Test-Path -LiteralPath (Join-Path $ScriptDir 'plugins\codex-bridge') -PathType Container) -and
    (Test-Path -LiteralPath (Join-Path $ScriptDir 'skills\all-in-1-swarm') -PathType Container)) {
    $RepoDir = $ScriptDir
    $DataDir = if ($env:ALL_IN_1_SWARM_DIR) { $env:ALL_IN_1_SWARM_DIR } else { Join-Path $HomeDir '.local\share\all-in-1-swarm' }
} else {
    $GitBin = Find-Binary -Name 'git'
    if (-not $GitBin) {
        throw 'Git is required to install all-in-1-swarm outside a local checkout.'
    }

    $InstallDir = if ($env:ALL_IN_1_SWARM_DIR) {
        $env:ALL_IN_1_SWARM_DIR
    } elseif ($env:LOCALAPPDATA) {
        Join-Path $env:LOCALAPPDATA 'all-in-1-swarm'
    } else {
        Join-Path $HomeDir '.local\share\all-in-1-swarm'
    }
    if (-not [System.IO.Path]::IsPathRooted($InstallDir)) {
        $InstallDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $InstallDir))
    }

    $DataDir = $InstallDir
    $InstallDir = Join-Path $DataDir 'source'
    if ((Test-Path -LiteralPath $InstallDir) -and ((Get-Item -LiteralPath $InstallDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing linked source directory'
    }
    $RepoUrl = if ($env:ALL_IN_1_SWARM_REPO) { $env:ALL_IN_1_SWARM_REPO } else { 'https://github.com/MaxInGaussian/all-in-1-swarm.git' }
    $RepoRef = if ($env:ALL_IN_1_SWARM_REF) { $env:ALL_IN_1_SWARM_REF } else { 'main' }

    if (Test-Path -LiteralPath (Join-Path $InstallDir '.git') -PathType Container) {
        $origin = Invoke-NativeCapture -FilePath $GitBin -Arguments @('-C', $InstallDir, 'remote', 'get-url', 'origin')
        if ($origin.ExitCode -ne 0 -or $origin.Output -cne $RepoUrl -or
            -not (Test-Path -LiteralPath (Join-Path $InstallDir 'evolve-engine\lib\machine.mjs') -PathType Leaf)) {
            throw "Refusing unrelated checkout at $InstallDir"
        }
        $statusRes = Invoke-NativeCapture -FilePath $GitBin -Arguments @('-C', $InstallDir, 'status', '--porcelain')
        if ($statusRes.ExitCode -ne 0) {
            throw "git status failed in $InstallDir"
        }
        if ([string]::IsNullOrWhiteSpace($statusRes.Output)) {
            if ((Invoke-NativeCommand -FilePath $GitBin -Arguments @('-C', $InstallDir, 'fetch', '--depth', '1', '--', 'origin', $RepoRef)) -ne 0) {
                throw "git fetch failed for $RepoRef"
            }
            if ((Invoke-NativeCommand -FilePath $GitBin -Arguments @('-C', $InstallDir, 'cat-file', '-e', 'FETCH_HEAD:evolve-engine/lib/machine.mjs')) -ne 0) {
                throw 'Incomplete checkout'
            }
            if ((Invoke-NativeCommand -FilePath $GitBin -Arguments @('-C', $InstallDir, 'checkout', '--detach', 'FETCH_HEAD')) -ne 0) {
                throw 'git checkout FETCH_HEAD failed'
            }
        } else {
            Write-Warning "$InstallDir has local changes. Using this checkout as-is."
        }
    } else {
        $installParent = Split-Path -Parent $InstallDir
        if ($installParent -and -not (Test-Path -LiteralPath $installParent)) {
            New-Item -ItemType Directory -Path $installParent -Force | Out-Null
        }
        if (Test-Path -LiteralPath $InstallDir) {
            throw "Refusing to replace existing directory $InstallDir"
        }
        $stage = Join-Path $installParent ('.swarm-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $stage -ErrorAction Stop | Out-Null
        try {
            foreach ($arguments in @(
                ,@('clone', '--no-checkout', '--depth', '1', '--', $RepoUrl, $stage)
                ,@('-C', $stage, 'fetch', '--depth', '1', '--', 'origin', $RepoRef)
                ,@('-C', $stage, 'checkout', '--detach', 'FETCH_HEAD')
                ,@('-C', $stage, 'rev-parse', '--verify', 'HEAD^{commit}')
            )) {
                if ((Invoke-NativeCommand -FilePath $GitBin -Arguments $arguments) -ne 0) {
                    throw "Cannot install revision $RepoRef"
                }
            }
            if (-not (Test-Path -LiteralPath (Join-Path $stage 'evolve-engine\lib\machine.mjs') -PathType Leaf)) {
                throw 'Incomplete checkout'
            }
            [System.IO.Directory]::Move($stage, $InstallDir)
        } finally {
            Remove-PathSafely -Path $stage
        }
    }
    $RepoDir = $InstallDir
}

$AgyConfigDir = Join-Path $HomeDir '.gemini\config'
$PluginsDir = Join-Path $AgyConfigDir 'plugins'
$SkillsDir = Join-Path $AgyConfigDir 'skills'
$FeishuBridgeDir = Join-Path $AgyConfigDir 'feishu-bridge'
$EvolveEngineDir = Join-Path $AgyConfigDir 'evolve-engine'
$ConfigDir = Join-Path $HomeDir '.config'
$EnvFile = Join-Path $ConfigDir 'coding-bridge.env'
$FeishuEnvFile = Join-Path $ConfigDir 'feishu-bridge.env'
$BinDir = Join-Path $HomeDir '.local\bin'

$NpmBinDir = if ($env:APPDATA) { Join-Path $env:APPDATA 'npm' } else { $null }
$LocalBinCandidates = @($BinDir, $NpmBinDir) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

$NodeBin = Resolve-ExplicitBinary -Explicit $env:NODE_BIN -DefaultName 'node'
if (-not $NodeBin) {
    throw 'Node.js (>= 20) not found in PATH. Please install Node.js first.'
}

$NodeVer = Invoke-NativeCapture -FilePath $NodeBin -Arguments @('-p', 'Number.parseInt(process.versions.node, 10)')
if ($NodeVer.ExitCode -ne 0 -or ([int]$NodeVer.Output -lt 20)) {
    throw "Node.js >= 20 is required (found major version: $($NodeVer.Output))."
}

$CodexBin = Resolve-ExplicitBinary -Explicit $env:CODEX_BIN -DefaultName 'codex' -ExtraDirs $LocalBinCandidates
$ClaudeBin = Resolve-ExplicitBinary -Explicit $env:CLAUDE_BIN -DefaultName 'claude' -ExtraDirs $LocalBinCandidates
$AgyExtra = @()
if ($env:LOCALAPPDATA) { $AgyExtra += (Join-Path $env:LOCALAPPDATA 'agy\bin') }
$AgyBin = Resolve-ExplicitBinary -Explicit $env:AGY_BIN -DefaultName 'agy' -ExtraDirs $AgyExtra
$LarkBin = Resolve-ExplicitBinary -Explicit $env:LARK_BIN -DefaultName 'lark-cli' -ExtraDirs $LocalBinCandidates

$GrokExtra = @((Join-Path $HomeDir '.grok\bin')) + $LocalBinCandidates
$GrokBin = Resolve-ExplicitBinary -Explicit $env:GROK_BIN -DefaultName 'grok' -ExtraDirs $GrokExtra

$CursorExplicit = if ($env:CURSOR_BIN) { $env:CURSOR_BIN } elseif ($env:CURSOR_AGENT_BIN) { $env:CURSOR_AGENT_BIN } else { $null }
$CursorExtra = @($BinDir, (Join-Path $HomeDir '.cursor\bin'))
if ($env:LOCALAPPDATA) {
    $CursorExtra += (Join-Path $env:LOCALAPPDATA 'cursor-agent')
    $CursorExtra += (Join-Path $env:LOCALAPPDATA 'Programs\cursor-agent')
}
if ($CursorExplicit) {
    $CursorBin = Resolve-ExplicitBinary -Explicit $CursorExplicit -DefaultName '' -ExtraDirs $CursorExtra
} else {
    $CursorBin = Find-Binary -Name 'cursor-agent' -ExtraDirs $CursorExtra
    if (-not $CursorBin) {
        # Fallback to `agent` only inside Cursor-specific or user bin dirs to avoid unrelated tools.
        $CursorBin = Find-Binary -Name 'agent' -ExtraDirs $CursorExtra
    }
}

$DevinExtra = @($BinDir)
if ($env:LOCALAPPDATA) {
    $DevinExtra += (Join-Path $env:LOCALAPPDATA 'devin')
    $DevinExtra += (Join-Path $env:LOCALAPPDATA 'Programs\devin')
}
$DevinBin = Resolve-ExplicitBinary -Explicit $env:DEVIN_BIN -DefaultName 'devin' -ExtraDirs $DevinExtra

Write-Host "==> Installing all-in-1-swarm from $RepoDir"
Write-Host "    node:     $NodeBin"
Write-Host "    codex:    $(if ($CodexBin) { $CodexBin } else { 'not found (install with: npm i -g @openai/codex)' })"
Write-Host "    claude:   $(if ($ClaudeBin) { $ClaudeBin } else { 'not found (install with: npm i -g @anthropic-ai/claude-code)' })"
Write-Host "    grok:     $(if ($GrokBin) { $GrokBin } else { 'not found' })"
Write-Host "    cursor:   $(if ($CursorBin) { $CursorBin } else { 'not found' })"
Write-Host "    devin:    $(if ($DevinBin) { $DevinBin } else { 'not found' })"
Write-Host "    lark-cli: $(if ($LarkBin) { $LarkBin } else { 'not found (optional — required for Feishu mobile bridge)' })"

foreach ($dir in @($PluginsDir, $SkillsDir, $ConfigDir, $BinDir)) {
    if (-not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
}

# 1. Install codex-bridge plugin and pin binary paths in mcp_config.json
$CodexPluginDest = Join-Path $PluginsDir 'codex-bridge'
Sync-Directory -Source (Join-Path $RepoDir 'plugins\codex-bridge') -Destination $CodexPluginDest

$pinCodexScript = @'
import { readFileSync, writeFileSync } from "node:fs";
const { cfgPath, nodeBin, codexBin } = JSON.parse(process.env.ALL_IN_1_PIN_JSON);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
cfg.mcpServers.codex.command = nodeBin;
if (codexBin) {
  cfg.mcpServers.codex.env = { ...(cfg.mcpServers.codex.env || {}), CODEX_BIN: codexBin };
}
writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
'@
$env:ALL_IN_1_PIN_JSON = (@{
    cfgPath  = (Join-Path $CodexPluginDest 'mcp_config.json')
    nodeBin  = $NodeBin
    codexBin = $(if ($CodexBin) { $CodexBin } else { '' })
} | ConvertTo-Json -Compress)
try {
    $pinCodexCode = Invoke-NativeWithStdin -FilePath $NodeBin -StdinText $pinCodexScript -Arguments @('--input-type=module', '-')
} finally {
    Remove-Item Env:ALL_IN_1_PIN_JSON -ErrorAction SilentlyContinue
}
if ($pinCodexCode -ne 0) { throw 'Failed to patch codex-bridge mcp_config.json.' }

# 2. Install coding-bridge plugin and pin binary paths in mcp_config.json
$CodingPluginDest = Join-Path $PluginsDir 'coding-bridge'
Sync-Directory -Source (Join-Path $RepoDir 'plugins\coding-bridge') -Destination $CodingPluginDest

$pinCodingScript = @'
import { readFileSync, writeFileSync } from "node:fs";
const { cfgPath, nodeBin, claudeBin, envFile, grokBin, cursorBin, devinBin } = JSON.parse(process.env.ALL_IN_1_PIN_JSON);
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
cfg.mcpServers.models.command = nodeBin;
cfg.mcpServers.models.env = {
  ...(cfg.mcpServers.models.env || {}),
  CODING_BRIDGE_ENV: envFile,
  ...(claudeBin ? { CLAUDE_BIN: claudeBin } : {}),
  ...(grokBin ? { GROK_BIN: grokBin } : {}),
  ...(cursorBin ? { CURSOR_BIN: cursorBin } : {}),
  ...(devinBin ? { DEVIN_BIN: devinBin } : {}),
};
writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
'@
$env:ALL_IN_1_PIN_JSON = (@{
    cfgPath   = (Join-Path $CodingPluginDest 'mcp_config.json')
    nodeBin   = $NodeBin
    claudeBin = $(if ($ClaudeBin) { $ClaudeBin } else { '' })
    envFile   = $EnvFile
    grokBin   = $(if ($GrokBin) { $GrokBin } else { '' })
    cursorBin = $(if ($CursorBin) { $CursorBin } else { '' })
    devinBin  = $(if ($DevinBin) { $DevinBin } else { '' })
} | ConvertTo-Json -Compress)
try {
    $pinCodingCode = Invoke-NativeWithStdin -FilePath $NodeBin -StdinText $pinCodingScript -Arguments @('--input-type=module', '-')
} finally {
    Remove-Item Env:ALL_IN_1_PIN_JSON -ErrorAction SilentlyContinue
}
if ($pinCodingCode -ne 0) { throw 'Failed to patch coding-bridge mcp_config.json.' }

# 3. Install dual-mode Windows .cmd shims into ~/.local/bin
$codexShimLines = @(
    '@echo off',
    'setlocal',
    "if not defined CODEX_BIN set `"CODEX_BIN=$(Escape-BatchValue $(if ($CodexBin) { $CodexBin } else { 'codex' }))`"",
    "`"$(Escape-BatchValue $NodeBin)`" `"$(Escape-BatchValue (Join-Path $CodexPluginDest 'scripts\codex-mcp-server.mjs'))`" --cli %*",
    'exit /b %ERRORLEVEL%'
)
Write-Utf8NoBom -Path (Join-Path $BinDir 'codex-bridge.cmd') -Content (($codexShimLines -join "`r`n") + "`r`n")

$codingShimLines = @(
    '@echo off',
    'setlocal',
    "if not defined CLAUDE_BIN set `"CLAUDE_BIN=$(Escape-BatchValue $(if ($ClaudeBin) { $ClaudeBin } else { 'claude' }))`"",
    "if not defined GROK_BIN set `"GROK_BIN=$(Escape-BatchValue $(if ($GrokBin) { $GrokBin } else { 'grok' }))`""
)
if ($CursorBin) {
    $codingShimLines += "if not defined CURSOR_BIN set `"CURSOR_BIN=$(Escape-BatchValue $CursorBin)`""
}
if ($DevinBin) {
    $codingShimLines += "if not defined DEVIN_BIN set `"DEVIN_BIN=$(Escape-BatchValue $DevinBin)`""
}
$codingShimLines += @(
    "if not defined CODING_BRIDGE_ENV set `"CODING_BRIDGE_ENV=$(Escape-BatchValue $EnvFile)`"",
    "`"$(Escape-BatchValue $NodeBin)`" `"$(Escape-BatchValue (Join-Path $CodingPluginDest 'scripts\coding-mcp-server.mjs'))`" --cli %*",
    'exit /b %ERRORLEVEL%'
)
Write-Utf8NoBom -Path (Join-Path $BinDir 'coding-bridge.cmd') -Content (($codingShimLines -join "`r`n") + "`r`n")

# 3b. Install Feishu mobile IM bridge runtime + all-in-1-swarm-feishu.cmd shim
$FeishuSrc = Join-Path $RepoDir 'feishu-bridge'
if (Test-Path -LiteralPath $FeishuSrc -PathType Container) {
    Remove-PathSafely -Path $FeishuBridgeDir
    New-Item -ItemType Directory -Path $FeishuBridgeDir -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $FeishuSrc 'bin') -Destination (Join-Path $FeishuBridgeDir 'bin') -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $FeishuSrc 'lib') -Destination (Join-Path $FeishuBridgeDir 'lib') -Recurse -Force
    if (Test-Path -LiteralPath (Join-Path $RepoDir 'setup_feishu.sh') -PathType Leaf) {
        Copy-Item -LiteralPath (Join-Path $RepoDir 'setup_feishu.sh') -Destination (Join-Path $FeishuBridgeDir 'setup_feishu.sh') -Force
    }
    if (Test-Path -LiteralPath (Join-Path $RepoDir 'feishu-bridge.env.example') -PathType Leaf) {
        Copy-Item -LiteralPath (Join-Path $RepoDir 'feishu-bridge.env.example') -Destination (Join-Path $FeishuBridgeDir 'feishu-bridge.env.example') -Force
    }

    $feishuShimLines = @(
        "@set `"ALL_IN_1_SWARM_DIR=$(Escape-BatchValue $DataDir)`"",
        '@echo off',
        'setlocal',
        "if not defined FEISHU_DEFAULT_AGY_BIN set `"FEISHU_DEFAULT_AGY_BIN=$(Escape-BatchValue $(if ($AgyBin) { $AgyBin } else { 'agy' }))`"",
        "if not defined FEISHU_DEFAULT_LARK_BIN set `"FEISHU_DEFAULT_LARK_BIN=$(Escape-BatchValue $(if ($LarkBin) { $LarkBin } else { 'lark-cli' }))`"",
        "if not defined FEISHU_BRIDGE_ENV set `"FEISHU_BRIDGE_ENV=$(Escape-BatchValue $FeishuEnvFile)`"",
        "`"$(Escape-BatchValue $NodeBin)`" `"$(Escape-BatchValue (Join-Path $FeishuBridgeDir 'bin\all-in-1-swarm-feishu.mjs'))`" %*",
        'exit /b %ERRORLEVEL%'
    )
    Write-Utf8NoBom -Path (Join-Path $BinDir 'all-in-1-swarm-feishu.cmd') -Content (($feishuShimLines -join "`r`n") + "`r`n")
}

# 4. Install the evolution runtime and link/copy global skills
$EvolveSrc = Join-Path $RepoDir 'evolve-engine'
if (Test-Path -LiteralPath $EvolveSrc -PathType Container) {
    Sync-Directory -Source $EvolveSrc -Destination $EvolveEngineDir

    $evolveShimLines = @(
        "@set `"ALL_IN_1_SWARM_DIR=$(Escape-BatchValue $DataDir)`"",
        '@echo off',
        'setlocal',
        "`"$(Escape-BatchValue $NodeBin)`" `"$(Escape-BatchValue (Join-Path $EvolveEngineDir 'bin\all-in-1-swarm-evolve.mjs'))`" %*",
        'exit /b %ERRORLEVEL%'
    )
    Write-Utf8NoBom -Path (Join-Path $BinDir 'all-in-1-swarm-evolve.cmd') -Content (($evolveShimLines -join "`r`n") + "`r`n")
}

$env:ALL_IN_1_SWARM_DIR = $DataDir
if ((Invoke-NativeCommand -FilePath $NodeBin -Arguments @((Join-Path $EvolveEngineDir 'bin\admin.mjs'), 'migrate')) -ne 0) {
    throw 'State migration failed. Legacy data retained.'
}
$adminShim = "@echo off`r`nset `"ALL_IN_1_SWARM_DIR=$(Escape-BatchValue $DataDir)`"`r`n`"$(Escape-BatchValue $NodeBin)`" `"$(Escape-BatchValue (Join-Path $EvolveEngineDir 'bin\admin.mjs'))`" %*`r`n"
Write-Utf8NoBom -Path (Join-Path $BinDir 'all-in-1-swarm.cmd') -Content $adminShim

foreach ($skill in @('all-in-1-swarm', 'all-in-1-swarm-evolve', 'all-in-1-swarm-optimize')) {
    $srcSkill = Join-Path $RepoDir "skills\$skill"
    if (-not (Test-Path -LiteralPath $srcSkill -PathType Container)) { continue }
    $dstSkill = Join-Path $SkillsDir $skill
    Remove-PathSafely -Path $dstSkill
    try {
        New-Item -ItemType Junction -Path $dstSkill -Target $srcSkill | Out-Null
    } catch {
        Copy-Item -LiteralPath $srcSkill -Destination $dstSkill -Recurse -Force
    }
}

# 5. Initialize ~/.config/coding-bridge.env (never overwrite existing keys)
Initialize-EnvFile `
    -TargetFile $EnvFile `
    -ExampleFile (Join-Path $RepoDir 'coding-bridge.env.example') `
    -CreateMessage 'Edit it to add your API keys.'

# 5b. Initialize ~/.config/feishu-bridge.env (never overwrite existing config)
$FeishuEnvExample = Join-Path $RepoDir 'feishu-bridge.env.example'
if (Test-Path -LiteralPath $FeishuEnvExample -PathType Leaf) {
    Initialize-EnvFile `
        -TargetFile $FeishuEnvFile `
        -ExampleFile $FeishuEnvExample `
        -CreateMessage 'Edit it to enable Feishu mobile control.'
}

# 5c. Check / optionally add ~/.local/bin to User PATH
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$userPathParts = if ($userPath) { $userPath.Split([System.IO.Path]::PathSeparator) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } } else { @() }
$inUserPath = ($userPathParts | Where-Object { $_.TrimEnd('\') -ieq $BinDir.TrimEnd('\') }).Count -gt 0
if (-not $inUserPath) {
    if ($AddToPath) {
        $newUserPath = if ($userPath) { "$userPath;$BinDir" } else { $BinDir }
        [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
        $env:PATH = "$env:PATH;$BinDir"
        Write-Host "==> Added $BinDir to User PATH (restart terminals to pick it up everywhere)."
    } else {
        Write-Host "==> Note: $BinDir is not in your User PATH."
        Write-Host "    Re-run with -AddToPath or invoke shims via `"$BinDir\coding-bridge.cmd`"."
    }
}

# 6. Validate plugins if Antigravity CLI (agy) is available
if ($AgyBin) {
    Write-Host '==> Validating installed plugins with agy...'
    if ((Invoke-NativeCommand -FilePath $AgyBin -Arguments @('plugin', 'validate', '--strict', $CodexPluginDest)) -ne 0) {
        throw "agy plugin validate failed for $CodexPluginDest"
    }
    if ((Invoke-NativeCommand -FilePath $AgyBin -Arguments @('plugin', 'validate', '--strict', $CodingPluginDest)) -ne 0) {
        throw "agy plugin validate failed for $CodingPluginDest"
    }
}

Write-Host ''
Write-Host 'Done! Next steps:'
Write-Host '  1. Authenticate Codex OAuth (no OPENAI_API_KEY needed):  codex login'
Write-Host '  2. Optional: sign in to Grok / Cursor / Devin CLI OAuth: grok login | cursor-agent login | devin auth login'
Write-Host "  3. Add API keys for Anthropic-compatible models in:      $EnvFile"
Write-Host '  4. Start a new Antigravity chat and run:                 /all-in-1-swarm <your task>'
Write-Host '  5. Optional Feishu mobile control:                       all-in-1-swarm-feishu setup'
Write-Host '  6. Start a scored improvement run:                       /all-in-1-swarm-evolve or /all-in-1-swarm-optimize'

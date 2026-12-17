import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { PROBE_TIMEOUT_SEC, validateCwd, clampTimeoutSec, runProcess } from "./process.mjs";
import { catalog, resolveCodexBin } from "./capabilities.mjs";
import { parseCodexJsonl, formatCodexResult } from "./diagnostics.mjs";

export const VALID_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

export async function appendCommonModelArgs(args, input) {
  const { model, reasoning_effort: effort, speed } = input;
  if (model) {
    if (typeof model !== "string" || !model.trim() || model.startsWith("-")) throw new Error("INVALID_MODEL");
    args.push("-m", model.trim());
  }
  if (effort != null && !VALID_REASONING_EFFORTS.includes(effort)) throw new Error("INVALID_EFFORT");
  if (speed != null && !["fast","standard"].includes(speed)) throw new Error("INVALID_SPEED");
  if (effort || speed) {
    const models=await catalog();
    let configured=process.env.CODEX_MODEL;
    const file=join(process.env.CODEX_HOME || join(homedir(),".codex"),"config.toml");
    if(!model && existsSync(file)) {
      const sections=readFileSync(file,"utf8").split(/(?=^\s*\[)/m);
      const section=input.profile ? sections.find(s=>s.trimStart().startsWith("[profiles."+input.profile+"]")) : sections[0];
      configured=section?.match(/^\s*model\s*=\s*["']([^"']+)["']/m)?.[1] ?? configured;
    }
    const m = model || configured ? models.find(x=>x.slug===(model || configured)) :
      models.find(x=>x.is_default);
    if (!model && m && speed) {
      input.model=m.slug;
      args.push("-m",m.slug);
    }
    if (effort && (m?.supported_reasoning_efforts?.length || ["persistent","ultra"].includes(effort))
      && !m?.supported_reasoning_efforts?.includes(effort)) throw new Error("UNSUPPORTED_EFFORT");
    if (speed) {
      const tiers = [...(m?.service_tiers ?? []), ...(m?.additional_speed_tiers ?? [])]
        .map(t => typeof t === "string" ? t : t?.id);
      const selected = (speed === "fast" ? ["priority","fast"] : ["standard","default"])
        .find(t => tiers.includes(t));
      if (!selected && speed==="fast") throw new Error("UNSUPPORTED_SPEED. Specify a model with a fast tier.");
      // Standard is the normal service class and is often omitted from
      // catalogs listing only extra tiers. Override inherited priority.
      args.push("-c", "service_tier="+JSON.stringify(selected ?? "standard"));
    }
  }
  if (effort) args.push("-c", 'model_reasoning_effort='+JSON.stringify(effort));
  args.push("-c", 'web_search='+(input.allow_web_search ? '"live"' : '"disabled"'));
  if (input.profile || input.output_schema || input.strict_config) {
    const res = await runProcess(resolveCodexBin(),["exec","--help"],{cwd:homedir(),timeoutSec:4});
    for (const [key,flag] of [["profile","--profile"],["output_schema","--output-schema"],["strict_config","--strict-config"]]) {
      if (!input[key]) continue;
      if (!res.stdout.includes(flag)) throw new Error("UNSUPPORTED_OPTION "+flag);
      args.splice(args.indexOf("exec")+1,0,flag,...(key === "strict_config" ? [] : [input[key]]));
    }
  }
}

export function resolveImageInputs(images, cwd) {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images)) {
    throw new Error("`images` / `reference_images` must be an array of file paths.");
  }
  const resolved = [];
  for (const rawPath of images) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error("Each image path must be a non-empty string.");
    }
    const trimmed = rawPath.trim();
    const absPath = isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`Image file does not exist or is not a file: ${absPath}`);
    }
    resolved.push(absPath);
  }
  return resolved;
}

export function appendImageArgs(args, resolvedImages) {
  for (const imgPath of resolvedImages) {
    args.push("-i", imgPath);
  }
}

export async function probeImageInfo(filePath) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    return { exists: false };
  }
  const info = {
    exists: true,
    file_size_bytes: statSync(filePath).size,
    width: null,
    height: null,
    format: null,
    has_alpha: null,
  };

  // Fast PNG IHDR fallback if sips is unavailable
  try {
    const buf = readFileSync(filePath);
    if (
      buf.length >= 26 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      info.format = "png";
      info.width = buf.readUInt32BE(16);
      info.height = buf.readUInt32BE(20);
      const colorType = buf[25];
      info.has_alpha = colorType === 4 || colorType === 6;
    }
  } catch {}

  if (existsSync("/usr/bin/sips")) {
    const res = await runProcess(
      "/usr/bin/sips",
      ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", "-g", "hasAlpha", filePath],
      { cwd: dirname(filePath), timeoutSec: PROBE_TIMEOUT_SEC }
    );
    if (res.exitCode === 0) {
      const w = res.stdout.match(/pixelWidth:\s*(\d+)/);
      const h = res.stdout.match(/pixelHeight:\s*(\d+)/);
      const fmt = res.stdout.match(/format:\s*(\S+)/);
      const alpha = res.stdout.match(/hasAlpha:\s*(yes|no)/i);
      if (w) info.width = Number(w[1]);
      if (h) info.height = Number(h[1]);
      if (fmt) info.format = fmt[1];
      if (alpha) info.has_alpha = alpha[1].toLowerCase() === "yes";
    }
  }

  return info;
}

export async function preflightCodexAction(action, input) {
  const cwd = validateCwd(input.cwd);
  if (action === "run") {
    if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new Error("`prompt` is required.");
    }
    const sandbox = input.sandbox === undefined ? "read-only" : input.sandbox;
    if (!["workspace-write", "read-only", "danger-full-access"].includes(sandbox)) {
      throw new Error("INVALID_SANDBOX");
    }
    resolveImageInputs(input.images, cwd);
    await appendCommonModelArgs(["-a", "never", "exec"], input);
    return;
  }
  if (action === "reply") {
    if (!input.thread_id || typeof input.thread_id !== "string" || !input.thread_id.trim()) {
      throw new Error("`thread_id` is required.");
    }
    if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new Error("`prompt` is required.");
    }
    resolveImageInputs(input.images, cwd);
    await appendCommonModelArgs(["-a", "never", "exec"], input);
    return;
  }
  if (action === "generate_image") {
    if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new Error("`prompt` is required.");
    }
    if (!input.output_path || typeof input.output_path !== "string" || !input.output_path.trim()) {
      throw new Error("`output_path` is required.");
    }
    const resolvedOutput = isAbsolute(input.output_path.trim())
      ? input.output_path.trim()
      : resolve(cwd, input.output_path.trim());
    const overwrite = input.overwrite !== false;
    if (!overwrite && existsSync(resolvedOutput)) {
      throw new Error(`Destination file already exists and overwrite=false: ${resolvedOutput}`);
    }
    resolveImageInputs(input.reference_images, cwd);
    await appendCommonModelArgs(["-a", "never", "exec"], {
      ...input,
      reasoning_effort: input.reasoning_effort ?? "low",
    });
    return;
  }
  if (action === "review") {
    if (input.output_schema !== undefined) throw Error("REVIEW_SCHEMA_UNSUPPORTED");
    const target = input.target === undefined ? "uncommitted" : input.target;
    if (
      !["uncommitted", "base", "commit"].includes(target) ||
      (target === "base" && !/^[\w][\w./-]*$/.test(input.base_branch ?? "")) ||
      (target === "commit" && !/^[a-f0-9]{7,64}$/i.test(input.commit_sha ?? ""))
    ) {
      throw new Error("INVALID_TARGET");
    }
    await appendCommonModelArgs(["-a", "never", "exec"], input);
    return;
  }
  throw new Error("INVALID_ACTION");
}

export async function handleCodexRun(input, hooks = {}) {
  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const sandbox = input.sandbox === undefined ? "read-only" : input.sandbox;
  if (!["workspace-write", "read-only", "danger-full-access"].includes(sandbox)) throw new Error("INVALID_SANDBOX");
  const skipGitRepoCheck = input.skip_git_repo_check !== false;
  const ephemeral = input.ephemeral === true;
  const timeoutSec = hooks.timeoutSecOverride !== undefined ? hooks.timeoutSecOverride : clampTimeoutSec(input.timeout_seconds);
  const resolvedImages = resolveImageInputs(input.images, cwd);

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "--json",
      "-C",
      cwd,
      "-s",
      sandbox,
    ];
    // Place -i flags before -o so clap never treats positional `-` as an image path.
    appendImageArgs(args, resolvedImages);
    args.push("-o", lastMsgPath);
    if (skipGitRepoCheck) args.push("--skip-git-repo-check");
    if (ephemeral) args.push("--ephemeral");
    await appendCommonModelArgs(args, input);
    args.push("-");
    if (input.dry_run) return {text:JSON.stringify({bin:resolveCodexBin(),args,cwd,dry_run:true})};

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: input.prompt,
      timeoutSec,
      onSpawn: hooks.onSpawn,
      onStdout: hooks.onStdout,
      onStderr: hooks.onStderr,
      signal: hooks.signal,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    const res = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    if (proc.cancelled) {
      const payload = JSON.parse(res.text);
      payload.ok = false;
      payload.cancelled = true;
      return { isError: true, text: JSON.stringify(payload, null, 2) };
    }
    return res;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function handleCodexReply(input, hooks = {}) {
  if(input.dry_run) throw Error("UNSUPPORTED_DRY_RUN");
  const cwd = validateCwd(input.cwd);
  if (!input.thread_id || typeof input.thread_id !== "string" || !input.thread_id.trim()) {
    throw new Error("`thread_id` is required.");
  }
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }

  const skipGitRepoCheck = input.skip_git_repo_check !== false;
  const timeoutSec = hooks.timeoutSecOverride !== undefined ? hooks.timeoutSecOverride : clampTimeoutSec(input.timeout_seconds);
  const resolvedImages = resolveImageInputs(input.images, cwd);

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "-C", cwd, "-s", input.sandbox,
      "resume",
      "--json",
    ];
    appendImageArgs(args, resolvedImages);
    args.push("-o", lastMsgPath);
    if (skipGitRepoCheck) args.push("--skip-git-repo-check");
    await appendCommonModelArgs(args, input);
    args.push(input.thread_id.trim(), "-");

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: input.prompt,
      timeoutSec,
      onSpawn: hooks.onSpawn,
      onStdout: hooks.onStdout,
      onStderr: hooks.onStderr,
      signal: hooks.signal,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    if (!parsed.threadId) parsed.threadId = input.thread_id.trim();
    const res = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    if (proc.cancelled) {
      const payload = JSON.parse(res.text);
      payload.ok = false;
      payload.cancelled = true;
      return { isError: true, text: JSON.stringify(payload, null, 2) };
    }
    return res;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function handleCodexGenerateImage(input, hooks = {}) {
  if(input.dry_run) throw Error("UNSUPPORTED_DRY_RUN");
  const cwd = validateCwd(input.cwd);
  if (!input.prompt || typeof input.prompt !== "string" || !input.prompt.trim()) {
    throw new Error("`prompt` is required.");
  }
  if (!input.output_path || typeof input.output_path !== "string" || !input.output_path.trim()) {
    throw new Error("`output_path` is required.");
  }

  const resolvedOutput = isAbsolute(input.output_path.trim())
    ? input.output_path.trim()
    : resolve(cwd, input.output_path.trim());

  const overwrite = input.overwrite !== false;
  if (!overwrite && existsSync(resolvedOutput)) {
    throw new Error(
      `Destination file already exists and overwrite=false: ${resolvedOutput}`
    );
  }

  mkdirSync(dirname(resolvedOutput), { recursive: true });

  const resolvedRefs = resolveImageInputs(input.reference_images, cwd);
  const size =
    typeof input.size === "string" && input.size.trim() ? input.size.trim() : "auto";
  const transparent = input.transparent === true;
  const timeoutSec = hooks.timeoutSecOverride !== undefined ? hooks.timeoutSecOverride : clampTimeoutSec(input.timeout_seconds);
  const reasoningEffort = input.reasoning_effort ?? "low";
  const instructionLines = [
    "Generate or edit an image using ONLY your built-in `image_gen` tool (ChatGPT OAuth mode; NEVER fall back to scripts/image_gen.py or ask for OPENAI_API_KEY).",
    "",
    `Image prompt: ${input.prompt.trim()}`,
    `Target size: ${size}`,
    `Transparent background: ${transparent ? "YES — request a transparent background and preserve the alpha channel in the final saved file." : "No (standard opaque image unless specified in the prompt)."}`,
    resolvedRefs.length > 0
      ? `Reference images attached (${resolvedRefs.length}): ${resolvedRefs.join(", ")}. Follow them as visual reference / edit source according to the prompt.`
      : "Reference images: none.",
    "",
    `Save requirement: Copy the final generated image from $CODEX_HOME/generated_images/... directly to \`${resolvedOutput}\` (${overwrite ? "overwrite if it already exists" : "do not overwrite existing files"}). Keep the generated image intact without unrequested downscaling. After copying, verify the file exists and reply concisely with the saved path and dimensions.`,
  ];

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    const args = [
      "-a",
      "never",
      "exec",
      "--json",
      "-C",
      cwd,
      "-s",
      "workspace-write",
    ];
    appendImageArgs(args, resolvedRefs);
    args.push("-o", lastMsgPath, "--skip-git-repo-check");
    await appendCommonModelArgs(args, {
      ...input,
      reasoning_effort: reasoningEffort,
    });
    args.push("-");

    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      stdinText: instructionLines.join("\n"),
      timeoutSec,
      onSpawn: hooks.onSpawn,
      onStdout: hooks.onStdout,
      onStderr: hooks.onStderr,
      signal: hooks.signal,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    const base = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    const payload = JSON.parse(base.text);
    const imgInfo = await probeImageInfo(resolvedOutput);

    const ok = Boolean(!proc.cancelled && payload.ok && imgInfo.exists && (imgInfo.file_size_bytes || 0) > 0);
    const enriched = {
      ok,
      output_path: resolvedOutput,
      ...imgInfo,
      reference_images: resolvedRefs,
      thread_id: payload.thread_id,
      exit_code: payload.exit_code,
      timed_out: payload.timed_out,
      ...(proc.cancelled ? { cancelled: true } : {}),
      final_message: payload.final_message,
      usage: payload.usage,
    };

    if (!imgInfo.exists) {
      enriched.errors = [
        ...(payload.errors || []),
        `Expected generated image was not found at ${resolvedOutput}.`,
      ];
    } else if (payload.errors) {
      enriched.errors = payload.errors;
    }
    if (!ok && payload.stderr_tail) {
      enriched.stderr_tail = payload.stderr_tail;
    }

    return {
      isError: !ok,
      text: JSON.stringify(enriched, null, 2),
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function handleCodexReview(input, hooks = {}) {
  if(input.output_schema!==undefined) throw Error("REVIEW_SCHEMA_UNSUPPORTED");
  const cwd = validateCwd(input.cwd);
  const target = input.target === undefined ? "uncommitted" : input.target;
  if (!["uncommitted","base","commit"].includes(target) ||
      (target === "base" && !/^[\w][\w./-]*$/.test(input.base_branch ?? "")) ||
      (target === "commit" && !/^[a-f0-9]{7,64}$/i.test(input.commit_sha ?? ""))) throw new Error("INVALID_TARGET");
  const timeoutSec = hooks.timeoutSecOverride !== undefined ? hooks.timeoutSecOverride : clampTimeoutSec(input.timeout_seconds);
  const customPrompt =
    typeof input.prompt === "string" && input.prompt.trim()
      ? input.prompt.trim()
      : null;

  const tmpDir = mkdtempSync(join(tmpdir(), "codex-mcp-"));
  const lastMsgPath = join(tmpDir, "last-message.txt");

  try {
    // Note: `codex exec review` does not allow combining a custom [PROMPT]
    // with --uncommitted/--base/--commit in some CLI versions, so if customPrompt
    // is given alongside a target we run a read-only `codex exec` review prompt
    // that inspects the requested git diff directly.
    if (customPrompt) {
      let scopeHint = "Review all uncommitted changes (`git status` and `git diff`).";
      if (target === "base" && input.base_branch) {
        scopeHint = `Review all changes against base branch \`${input.base_branch}\` (\`git diff ${input.base_branch}...HEAD\`).`;
      } else if (target === "commit" && input.commit_sha) {
        scopeHint = `Review commit \`${input.commit_sha}\` (\`git show ${input.commit_sha}\`).`;
      }
      const reviewPrompt = [
        "You are an independent, rigorous code reviewer. Do not modify any files.",
        scopeHint,
        "",
        "Additional review focus:",
        customPrompt,
        "",
        "Report concrete findings grouped by severity (Critical / Major / Minor) with file paths and line numbers, or explicitly state LGTM if no issues are found.",
      ].join("\n");

      const args = [
        "-a",
        "never",
        "exec",
        "--json",
        "-C",
        cwd,
        "-s",
        "read-only",
        "--ephemeral",
        "--skip-git-repo-check",
        "-o",
        lastMsgPath,
      ];
      await appendCommonModelArgs(args, input);
      args.push("-");

      if (input.dry_run) return {text:JSON.stringify({bin:resolveCodexBin(),args,cwd,dry_run:true})};
      const proc = await runProcess(resolveCodexBin(), args, {
        cwd,
        stdinText: reviewPrompt,
        timeoutSec,
        onSpawn: hooks.onSpawn,
        onStdout: hooks.onStdout,
        onStderr: hooks.onStderr,
        signal: hooks.signal,
      });
      const parsed = parseCodexJsonl(proc.stdout);
      const res = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
      if (proc.cancelled) {
        const payload = JSON.parse(res.text);
        payload.ok = false;
        payload.cancelled = true;
        return { isError: true, text: JSON.stringify(payload, null, 2) };
      }
      return res;
    }

    const args = ["-a", "never", "exec", "-s", "read-only", "review", "--json", "--ephemeral", "-o", lastMsgPath];
    if (target === "uncommitted") {
      args.push("--uncommitted");
    } else if (target === "base") {
      if (!input.base_branch) {
        throw new Error("`base_branch` is required when `target` is 'base'.");
      }
      args.push("--base", input.base_branch);
    } else if (target === "commit") {
      if (!input.commit_sha) {
        throw new Error("`commit_sha` is required when `target` is 'commit'.");
      }
      args.push("--commit", input.commit_sha);
    }
    await appendCommonModelArgs(args, input);

    if (input.dry_run) return {text:JSON.stringify({bin:resolveCodexBin(),args,cwd,dry_run:true})};
    const proc = await runProcess(resolveCodexBin(), args, {
      cwd,
      timeoutSec,
      onSpawn: hooks.onSpawn,
      onStdout: hooks.onStdout,
      onStderr: hooks.onStderr,
      signal: hooks.signal,
    });
    const parsed = parseCodexJsonl(proc.stdout);
    const res = formatCodexResult({ parsed, lastMessageFile: lastMsgPath, proc, cwd });
    if (proc.cancelled) {
      const payload = JSON.parse(res.text);
      payload.ok = false;
      payload.cancelled = true;
      return { isError: true, text: JSON.stringify(payload, null, 2) };
    }
    return res;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

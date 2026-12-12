import { createHash } from "node:crypto";
import { validateCwd, runProcess } from "./process.mjs";
import { handleAgentRun } from "./requests.mjs";

export async function collectReviewDiff(cwd, target, input, label = "Grok") {
  async function git(args) {
    const result = await runProcess("git", args, { cwd, timeoutSec: 300 });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error(`Unable to prepare ${label} review: ${result.stderr.trim() || "git command failed"}`);
    }
    return result.stdout;
  }
  const diffFlags = ["--no-ext-diff", "--no-textconv"];
  let diff;
  if (target === "uncommitted") {
    const status = await git(["status", "--short"]);
    const unstaged = await git(["diff", ...diffFlags, "--"]);
    const staged = await git(["diff", "--cached", ...diffFlags, "--"]);
    const files = (await git(["ls-files","--others","--exclude-standard","-z"])).split("\0").filter(Boolean);
    const patches = [];
    for (const file of files) {
      const res = await runProcess("git",["diff",...diffFlags,"--no-index","--","/dev/null",file],{cwd,timeoutSec:8});
      if (![0,1].includes(res.exitCode)) throw new Error("INCOMPLETE_REVIEW");
      patches.push(res.stdout);
    }
    diff = `Git status:\n${status}\nStaged diff:\n${staged}\nUnstaged diff:\n${unstaged}\n${patches.join("\n")}`;
  } else if (target === "range") {
    if (![input.base_sha,input.head_sha].every(x => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(x))) throw new Error("INVALID_RANGE");
    diff = await git(["diff",...diffFlags,input.base_sha,input.head_sha,"--"]);
  } else {
    const ref = target === "base" ? input.base_branch : input.commit_sha;
    const sha = (await git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
    diff = target === "base"
      ? await git(["diff", ...diffFlags, `${sha}...HEAD`, "--"])
      : await git(["show", "--format=fuller", ...diffFlags, sha, "--"]);
  }
  const digest = createHash("sha256").update(diff).digest("hex");
  if (target === "range" && digest !== input.expected_diff_sha256) throw new Error("DIFF_HASH_MISMATCH");
  const bytes = Buffer.from(diff);
  const prefix = new TextDecoder().decode(bytes.subarray(0,80000),{stream:true});
  const offsets = [...diff.matchAll(/^diff --git /gm)].map(m => m.index);
  const complete = prefix.length === diff.length && !/^Binary files .* differ$/m.test(diff);
  const coverage = {diff_sha256:digest, files_expected:offsets.length,
    files_examined:offsets.filter((start,i) => (offsets[i+1] ?? diff.length) <= prefix.length &&
      !/^Binary files .* differ$/m.test(diff.slice(start,offsets[i+1]))).length,
    bytes_expected:bytes.length,bytes_examined:Buffer.byteLength(prefix),complete};
  return {prefix,coverage};
}

export async function handleAgentReview(input) {
  const target = input.target ?? "uncommitted";
  if (!["range","uncommitted","base","commit"].includes(target) ||
    (target === "base" && !input.base_branch) || (target === "commit" && !input.commit_sha)) throw new Error("INVALID_TARGET");
  const {prefix,coverage} = await collectReviewDiff(validateCwd(input.cwd),target,input);
  if (!coverage.complete && input.require_complete !== false)
    return {isError:true,text:JSON.stringify({ok:false,error:"INCOMPLETE_REVIEW",...coverage})};
  const prompt = ["Independently review only the following Git evidence. Do not edit files. Report severity, file and line.",
    input.prompt ?? "",prefix].join("\n");
  const result = await handleAgentRun({...input,mode:"readonly",prompt,allow_web_search:false});
  return {...result,text:JSON.stringify({...JSON.parse(result.text),...coverage})};
}

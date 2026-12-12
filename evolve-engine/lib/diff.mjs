import { canonical, compare, requireThat, utf8 } from "./canonical.mjs";

export function lines(bytes) {
  const result = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 10) {
      result.push(bytes.subarray(start, i + 1));
      start = i + 1;
    }
  }
  if (start < bytes.length) result.push(bytes.subarray(start));
  return result;
}

/** Bounded Myers search with a linear replacement fallback. Positions are consumed baseline/result lines. */
export function editScript(before, after, version = 3) {
  if (version < 3) return legacyScript(before, after);
  const a = lines(before);
  const b = lines(after);
  const prefix = [];
  let begin = 0;
  while (begin < a.length && begin < b.length && a[begin].equals(b[begin])) {
    prefix.push({ sign: " ", bytes: a[begin], old: begin, next: begin });
    begin++;
  }
  let endA=a.length, endB=b.length;
  while (endA>begin && endB>begin && a[endA-1].equals(b[endB-1])) { endA--; endB--; }
  const n=endA-begin, m=endB-begin;
  const trace=[];
  const offset=1025;
  let v=new Int32Array(2051).fill(-1);
  v[offset+1]=0;
  const middle=[];
  const previous=(row,k,d)=> k===-d || (k!==d && row[offset+k-1]<row[offset+k+1]) ? k+1 : k-1;
  search: for(let d=0;d<=Math.min(n+m,1024);d++) {
    trace.push(v.slice());
    for(let k=-d;k<=d;k+=2) {
      const p=previous(v,k,d);
      let x=v[offset+p]+Number(p<k), y=x-k;
      while(x<n && y<m && a[begin+x].equals(b[begin+y])) {x++;y++;}
      v[offset+k]=x;
      if(x!==n || y!==m) continue;
      for(let depth=d;depth>0;depth--) {
        const diag=previous(trace[depth],x-y,depth);
        const px=trace[depth][offset+diag],py=px-diag;
        while(x>px && y>py) { middle.push(" "); x--; y--; }
        if(x===px) { middle.push("+"); y--; }
        else { middle.push("-"); x--; }
      }
      break search;
    }
  }
  let i=begin,j=begin;
  function emit(sign) {
    prefix.push({sign,bytes:sign==="+"?b[j]:a[i],old:i,next:j});
    if(sign!=="+") i++;
    if(sign!=="-") j++;
  }
  for(const sign of middle.reverse()) emit(sign);
  while(i<endA) emit("-");
  while(j<endB) emit("+");
  while(i<a.length) emit(" ");
  return prefix;
}
/** LCS with deterministic deletion ties. Positions are consumed baseline/result lines. */
function legacyScript(before, after) {
  const a = lines(before);
  const b = lines(after);
  const width = b.length + 1;
  const prefix = [];
  let begin = 0;
  while (begin < a.length && begin < b.length && a[begin].equals(b[begin])) {
    prefix.push({ sign: " ", bytes: a[begin], old: begin, next: begin });
    begin++;
  }
  const height = a.length - begin + 1;
  const stride = width - begin;
  requireThat(height * stride <= 32_000_000, "DIFF_COMPLEXITY_LIMIT");
  const table = new Uint32Array(height * stride);
  const index = (i, j) => (i - begin) * stride + j - begin;
  for (let i = a.length - 1; i >= begin; i--) {
    for (let j = b.length - 1; j >= begin; j--) {
      table[index(i, j)] = a[i].equals(b[j]) ? 1 + table[index(i + 1, j + 1)] :
        Math.max(table[index(i + 1, j)], table[index(i, j + 1)]);
    }
  }
  let i = begin;
  let j = begin;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].equals(b[j])) {
      prefix.push({ sign: " ", bytes: a[i], old: i++, next: j++ });
    } else if (i < a.length && (j === b.length || table[index(i + 1, j)] >= table[index(i, j + 1)])) {
      prefix.push({ sign: "-", bytes: a[i], old: i++, next: j });
    } else {
      prefix.push({ sign: "+", bytes: b[j], old: i, next: j++ });
    }
  }
  return prefix;
}

export const edits = script => script.filter(row => row.sign !== " ");
export const changedBytes = script => edits(script).reduce((sum, row) => sum + row.bytes.length, 0);

export function unified(changes, context = 3) {
  const chunks = [];
  for (const { path, before, after, script = editScript(before ?? Buffer.alloc(0), after ?? Buffer.alloc(0)) }
    of [...changes].sort((a, b) => compare(a.path, b.path))) {
    requireThat(!/[\r\n]/.test(path), "INVALID_PATH");
    chunks.push(`--- ${before === null ? "/dev/null" : `a/${path}`}\n+++ ${after === null ? "/dev/null" : `b/${path}`}\n`);
    const hunks = [];
    script.forEach(({ sign }, i) => {
      if (sign === " ") return;
      const start = Math.max(0, i - context);
      const end = Math.min(script.length, i + context + 1);
      const last = hunks.at(-1);
      if (last && start <= last[1]) last[1] = end;
      else hunks.push([start, end]);
    });
    for (const [start, end] of hunks) {
      const rows = script.slice(start, end);
      const oldCount = rows.filter(row => row.sign !== "+").length;
      const newCount = rows.filter(row => row.sign !== "-").length;
      chunks.push(`@@ -${rows[0].old + Number(oldCount > 0)},${oldCount} +${rows[0].next + Number(newCount > 0)},${newCount} @@\n`);
      for (const row of rows) {
        chunks.push(row.sign, utf8(row.bytes));
        if (row.bytes.at(-1) !== 10) chunks.push("\n\\ No newline at end of file\n");
      }
    }
  }
  return chunks.join("");
}

export const tokenize = text => text.match(/[A-Za-z_][A-Za-z_0-9]*|[0-9]+|[^\s]/gu) ?? [];
export const editRecords = (unit, script) => edits(script)
  .map(row => canonical([unit, row.old, row.sign, tokenize(utf8(row.bytes))]));

// A small line diff for `oops show`.
const CONTEXT = 2;

export const isBinary = (data) => data.subarray(0, 8000).includes(0);

export function lineDiff(before, after) {
  const split = (s) => { const l = s.split(/\r?\n/); if (l.at(-1) === '') l.pop(); return l; };
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a.at(-1 - end) === b.at(-1 - end)) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);

  const ops = [];
  if (x.length * y.length > 4e6) { // too big to compare line by line: show it as one replacement
    x.forEach((text) => ops.push({ sign: '-', text }));
    y.forEach((text) => ops.push({ sign: '+', text }));
  } else {
    const w = y.length + 1;
    const lcs = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) lcs[i * w + j] = x[i] === y[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { ops.push({ sign: ' ', text: x[i] }); i++; j++; }
      else if (i < x.length && (j === y.length || lcs[(i + 1) * w + j] >= lcs[i * w + j + 1])) ops.push({ sign: '-', text: x[i++] });
      else ops.push({ sign: '+', text: y[j++] });
    }
  }
  const same = (text) => ({ sign: ' ', text });
  const all = [
    ...a.slice(Math.max(0, start - CONTEXT), start).map(same),
    ...ops,
    ...a.slice(a.length - end, a.length - end + CONTEXT).map(same),
  ];
  // Fold unchanged stretches down to a little context.
  const near = new Uint8Array(all.length);
  all.forEach((o, i) => { if (o.sign !== ' ') near.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1); });
  const out = [];
  all.forEach((o, i) => { if (near[i]) out.push(o); else if (out.length && out.at(-1).sign !== '…') out.push({ sign: '…', text: '' }); });
  if (out.at(-1)?.sign === '…') out.pop();
  return out;
}

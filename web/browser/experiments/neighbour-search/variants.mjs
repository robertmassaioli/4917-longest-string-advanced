import { readFileSync } from "node:fs";
const shader = readFileSync(new URL("tree.wgsl", import.meta.url), "utf8");
const setup = (constants = {}, edits = []) => ({ edits, options: { blocksPerGroup: 16, groups: 2,
  constants: { FIRST_LIMIT: 64, ...constants }, forkCapacity: 1 << 20, pendingCapacity: 3 << 20 } });
const between = (from, to) => shader.slice(shader.indexOf(from), shader.indexOf(to, shader.indexOf(from)));
const arithmetic = between("        switch op {\n          case 1u", "        pc = operand;");
const noBranches = [arithmetic, `        r0 = (r0 + select(0u, r1, op == 1u) + select(0u, 16u - r1, op == 2u) + select(0u, 1u, op == 3u) + select(0u, 15u, op == 5u)) & 15u;
        r1 = (r1 + select(0u, 1u, op == 4u) + select(0u, 15u, op == 6u)) & 15u;
`];
const step = between("      if (steps == limit)", "    if (end >= 2u) {").replace(/\n    }\n$/, "\n");
// The second copy must not leave the loop early for the limit, so the limit is even.
const twice = [step, `{\n${step}}\n{\n${step.replace("      if (steps == limit) { end = 3u; break; }\n", "")}}\n`];
const oneSaved = ["if (all(now == a) || all(now == b) || all(now == c))", "if (all(now == a))"];
const twoSaved = ["if (all(now == a) || all(now == b) || all(now == c))", "if (all(now == a) || all(now == b))"];
const growth = by => ["FIRST_LIMIT << min(info.wave - 1u, 20u)", `FIRST_LIMIT << min((info.wave - 1u) * ${by}u, 20u)`];
const both = [step, twice[1].replaceAll(arithmetic, noBranches[1])];
const fourSaved = [["    var c = a;\n", "    var c = a;\n    var d = a;\n"]];
const four = text => text.replaceAll("all(now == c))", "all(now == c) || all(now == d))").replaceAll("{ c = b;", "{ d = c; c = b;");
export const variants = {
  "base": setup(),
  "both": setup({}, [both]),
  "both, x4": setup({}, [both, growth(2)]),
  "both, x8": setup({}, [both, growth(3)]),
  "both, x4, four saved": setup({}, [[both[0], four(both[1])], growth(2), ...fourSaved]),
  "both, x4, proof again": setup({ PROOF_AGAIN: 1 }, [both, growth(2)]),
};

// Loop-detection variants for solver-search-wide-tiled.wgsl. Only the detection part of
// evaluate() changes; instruction rules, pruning and result layout are the product's.
const START = "  var tortoise = initial;";
const END = "@compute @workgroup_size(256)\nfn search(";

const one = (setup, check) => `  var s = initial;
  var lo = 0u;
  var hi = 0u;
${setup}
  loop {
    let before = s.pc;
    let terminal = advance(&s, &lo, &hi);
    if (terminal != 0u) { return vec3<u32>(select(0u, 3u, terminal == 3u), lo, 0u); }
${check}
  }
}

`;
const saved = `  var saved = initial;
  var power = 1u;
  var visits = 0u;`;
const brent = `    if (same(s, saved)) { return vec3<u32>(1u, 0u, 0u); }
    visits += 1u;
    if (visits == power) { saved = s; power *= 2u; visits = 0u; }`;
// Three steps for each check, like one Floyd round, but all by one machine.
const unrolled = steps => `  var s = initial;
  var lo = 0u;
  var hi = 0u;
${saved}
  loop {
${`    {
      let terminal = advance(&s, &lo, &hi);
      if (terminal != 0u) { return vec3<u32>(select(0u, 3u, terminal == 3u), lo, 0u); }
    }
`.repeat(steps)}${brent}
  }
}

`;
const table = size => one(`${saved}
  var table_lo: array<u32, ${size}>;
  var table_hi: array<u32, ${size}>;
  var table_place: array<u32, ${size}>;`,
`    if (s.pc <= before) {
      // Bit 12 marks a filled entry, as the arrays start at zero.
      let place = 4096u | (s.r0 << 8u) | (s.r1 << 4u) | s.pc;
      let key = ((s.lo ^ (s.hi * 0x9e3779b1u) ^ (place << 7u)) * 0x85ebca6bu) >> 20u;
      let slot = key & ${size - 1}u;
      if (table_place[slot] == place && table_lo[slot] == s.lo && table_hi[slot] == s.hi) {
        return vec3<u32>(1u, 0u, 0u);
      }
      table_lo[slot] = s.lo;
      table_hi[slot] = s.hi;
      table_place[slot] = place;
${brent.replace(/^/gm, "  ")}
    }`);

const bodies = {
  "Brent, every step": one(saved, brent),
  "one landmark": one(saved, `    if (s.pc <= before) {\n${brent.replace(/^/gm, "  ")}\n    }`),
  "Brent, every 2 steps": unrolled(2),
  "Brent, every 3 steps": unrolled(3),
  "table of 8": table(8),
  "table of 16": table(16),
  "table of 64": table(64),
};

export function gpuVariants(source) {
  const from = source.indexOf(START), to = source.indexOf(END);
  if (from < 0 || to < 0) throw new Error("the shader's detection code has moved");
  return { "Floyd (today)": source, ...Object.fromEntries(Object.entries(bodies)
    .map(([name, body]) => [name, source.slice(0, from) + body + source.slice(to)])) };
}

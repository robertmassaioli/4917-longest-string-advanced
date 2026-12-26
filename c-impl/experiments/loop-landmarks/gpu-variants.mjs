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

const landmark = body => `    if (s.pc <= before) {\n${body.replace(/^/gm, "  ")}\n    }`;
// The same check with no branches inside, so lanes in a group never split on it.
const selected = `    let here = s.pc <= before;
    if (here && same(s, saved)) { return vec3<u32>(1u, 0u, 0u); }
    visits += u32(here);
    let refresh = visits == power;
    saved.lo = select(saved.lo, s.lo, refresh);
    saved.hi = select(saved.hi, s.hi, refresh);
    saved.r0 = select(saved.r0, s.r0, refresh);
    saved.r1 = select(saved.r1, s.r1, refresh);
    saved.pc = select(saved.pc, s.pc, refresh);
    power = select(power, power * 2u, refresh);
    visits = select(visits, 0u, refresh);`;
// Keeps the previous saved state as well as the newest.
const pair = brent.replace("if (same(s, saved))", "if (same(s, saved) || same(s, older))").replace("{ saved = s;", "{ older = saved; saved = s;");
// N saved states: the newest on Brent's schedule, the others the ones before it.
const several = n => {
  const names = ["saved", ...Array.from({ length: n - 1 }, (_, i) => `older${i}`)];
  const shift = names.slice(1).map((name, i) => `${name} = ${names[i]};`).reverse().join(" ");
  return [saved + names.slice(1).map(name => `\n  var ${name} = initial;`).join(""),
    landmark(brent.replace("if (same(s, saved))", `if (${names.map(name => `same(s, ${name})`).join(" || ")})`)
      .replace("{ saved = s;", `{ ${shift} saved = s;`))];
};
// One state on Brent's schedule and one that is always the last landmark passed.
const recent = [`${saved}\n  var last = initial;`, landmark(`${brent.replace("if (same(s, saved))", "if (same(s, saved) || same(s, last))")}
    last = s;`)];
const twice = (setup, check) => {
  const text = one(setup, check), from = text.indexOf("    let before"), to = text.lastIndexOf("  }\n}");
  const step = `    {\n${text.slice(from, to)}    }\n`;
  return text.slice(0, from) + step + step + text.slice(to);
};

const bodies = {
  "landmark, no branches": one(saved, selected),
  "landmark, two saved": one(`${saved}\n  var older = initial;`, landmark(pair)),
  "landmark, x3 refresh": one(saved, landmark(brent.replace("power *= 2u", "power *= 3u"))),
  "landmark, three saved": one(...several(3)),
  "landmark, four saved": one(...several(4)),
  "landmark, six saved": one(...several(6)),
  "landmark, saved + last": one(...recent),
  "landmark, 2 steps a loop": twice(saved, landmark(brent)),
  "two saved, 2 steps a loop": twice(...several(2)),
  "three saved, 2 steps a loop": twice(...several(3)),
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

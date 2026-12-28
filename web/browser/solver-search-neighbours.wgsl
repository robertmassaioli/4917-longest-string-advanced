// Searches blocks of neighbouring programs as a tree, breadth first. A cell stays
// undecided until it is first read; the program then waits in `forks` and the next wave
// runs its 16 children. A program that outlasts its step limit waits in `pending`, so
// long programs are regrouped together instead of holding up short ones.
//
// The ideas are proved in formalisation/Formalisation/TreeSearch.lean. How the search is
// used is described in ai-planning/055-neighbour-search-on-webgpu.md.
//
// Undecided cells hold zero, so only a zero needs checking. Memory has cell i in bits
// 4i..4i+3. An item is one family of programs:
//   x, y  memory
//   z     known cells (0..15), cells that could be the last non-zero one (16..31)
//   w     r0, r1, pc (0..11), output (12..25), undecided starting cells (26..28),
//         no 8, B or C among the decided starting cells (29)
override FIRST_LIMIT: u32 = 64u; // must be even: two steps are run per pass
override FORK_CAPACITY: u32 = 65536u;
override PENDING_CAPACITY: u32 = 1048576u;
const GROUP = 256u;

struct Block { first_lo: u32, first_hi: u32, roots: u32, pad: u32 };
struct Info { forks: u32, pending: u32, wave: u32, overflow: u32 };

@group(0) @binding(0) var<storage, read> forks_in: array<vec4<u32>>;
@group(0) @binding(1) var<storage, read> pending_in: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read_write> forks_out: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> pending_out: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> queued: array<atomic<u32>, 2>;
@group(0) @binding(5) var<storage, read> info: Info;
// pruned, halted, cycled, errors, sixteen best scores, then left over, overflow, waves, items,
// and the longest each queue got
@group(0) @binding(6) var<storage, read_write> summary: array<atomic<u32>, 26>;

@group(1) @binding(0) var<uniform> block: Block;
@group(1) @binding(1) var<storage, read_write> info_out: Info;
@group(1) @binding(2) var<storage, read_write> dispatch: array<u32, 3>;

var<workgroup> tally: array<atomic<u32>, 20>;

fn cell(lo: u32, hi: u32, at: u32) -> u32 {
  return (select(lo, hi, at >= 8u) >> ((at & 7u) * 4u)) & 15u;
}
fn reverse_nibbles(v: u32) -> u32 {
  let b = ((v >> 4u) & 0x0f0f0f0fu) | ((v & 0x0f0f0f0fu) << 4u);
  return (b >> 24u) | ((b >> 8u) & 0xff00u) | ((b << 8u) & 0xff0000u) | (b << 24u);
}
fn is_loud(v: u32) -> bool { return v == 8u || v == 11u || v == 12u; }

// The undecided cell that the next instruction needs. Only called when there is one.
fn needed(lo: u32, hi: u32, known: u32, pc: u32) -> u32 {
  if (((known >> pc) & 1u) == 0u) { return pc; }
  let operand = (pc + 1u) & 15u;
  if (((known >> operand) & 1u) == 0u) { return operand; }
  return cell(lo, hi, operand);
}

// True when nothing reachable can halt, needs an undecided cell to know where it goes,
// or stores to a cell that is run or that holds a jump or store target.
fn never_halts(lo: u32, hi: u32, known: u32, pc: u32) -> bool {
  var seen = 0u;
  var written = 0u;
  var control = 0u;
  var todo = 1u << pc;
  loop {
    if (todo == 0u) { return true; }
    let at = firstTrailingBit(todo);
    let op = cell(lo, hi, at);
    if (op == 0u) { return false; }
    let operand = (at + 1u) & 15u;
    seen |= 1u << at;
    control |= 1u << at;
    var next = 1u << select((at + 2u) & 15u, operand, op < 8u);
    if (op >= 11u) {
      if (((known >> operand) & 1u) == 0u) { return false; }
      control |= 1u << operand;
      let goal = 1u << cell(lo, hi, operand);
      if (op <= 12u) { written |= goal; }
      else if (op == 13u) { next = goal; }
      else { next |= goal; }
    }
    if ((written & control) != 0u) { return false; }
    todo = (todo | next) & ~seen;
  }
}

// One item for each block of 2^20 programs.
@compute @workgroup_size(1)
fn seed() {
  for (var i = 0u; i < block.roots; i += 1u) {
    let first = block.first_lo + (i << 20u);
    let lo = reverse_nibbles(block.first_hi + select(0u, 1u, first < block.first_lo));
    let hi = reverse_nibbles(first) & 0xfffu;
    var last = 0u;
    if (hi != 0u) { last = 8u + firstLeadingBit(hi) / 4u; }
    else if (lo != 0u) { last = firstLeadingBit(lo) / 4u; }
    var silent = 1u;
    for (var c = 0u; c < 11u; c += 1u) { if (is_loud(cell(lo, hi, c))) { silent = 0u; } }
    pending_out[i] = vec4<u32>(lo, hi, 0x7ffu | ((0xf800u | (1u << last)) << 16u), (5u << 26u) | (silent << 29u));
  }
  atomicStore(&queued[0], 0u);
  atomicStore(&queued[1], block.roots);
  info_out.wave = 0u;
  info_out.overflow = 0u;
}

// Sets up the next wave from what the last one queued.
@compute @workgroup_size(1)
fn prepare() {
  let forks = atomicLoad(&queued[0]);
  let pending = atomicLoad(&queued[1]);
  // A wave may also not need more than 65,535 workgroups, WebGPU's limit.
  if (forks > FORK_CAPACITY || pending > PENDING_CAPACITY ||
      forks * 16u + pending > 65535u * GROUP) { info_out.overflow = 1u; }
  info_out.forks = min(forks, FORK_CAPACITY);
  info_out.pending = min(pending, PENDING_CAPACITY);
  if (info_out.overflow != 0u) { info_out.forks = 0u; info_out.pending = 0u; } // the caller will split this group
  let items = info_out.forks * 16u + info_out.pending;
  if (items != 0u) { info_out.wave += 1u; }
  dispatch[0] = (items + GROUP - 1u) / GROUP;
  dispatch[1] = 1u;
  dispatch[2] = 1u;
  atomicStore(&queued[0], 0u);
  atomicStore(&queued[1], 0u);
  atomicStore(&summary[20], items);
  atomicStore(&summary[21], info_out.overflow);
  atomicStore(&summary[22], info_out.wave);
  atomicAdd(&summary[23], items);
  atomicMax(&summary[24], forks);
  atomicMax(&summary[25], pending);
}

@compute @workgroup_size(256)
fn wave(@builtin(global_invocation_id) invocation: vec3<u32>, @builtin(local_invocation_index) lane: u32) {
  let index = invocation.x;
  let children = info.forks * 16u;
  if (index < children + info.pending) {
    var item: vec4<u32>;
    var limit = FIRST_LIMIT;
    let is_child = index < children;
    if (is_child) { item = forks_in[index >> 4u]; }
    else {
      item = pending_in[index - children];
      limit = FIRST_LIMIT << min((info.wave - 1u) * 2u, 20u);
    }
    var lo = item.x;
    var hi = item.y;
    var known = item.z & 0xffffu;
    var ends = item.z >> 16u;
    var r0 = item.w & 15u;
    var r1 = (item.w >> 4u) & 15u;
    var pc = (item.w >> 8u) & 15u;
    var output = (item.w >> 12u) & 0x3fffu;
    var free = (item.w >> 26u) & 7u;
    var silent = (item.w >> 29u) & 1u;
    // 0 halted, 1 loops, 2 needs an undecided cell, 3 out of steps, 4 running
    var end = 4u;
    if (is_child) {
      let value = index & 15u;
      let at = needed(lo, hi, known, pc);
      if (at < 8u) { lo |= value << (at * 4u); } else { hi |= value << ((at - 8u) * 4u); }
      known |= 1u << at;
      free -= 1u;
      if (value == 0u) { ends &= ~(1u << at); } else { ends &= ~((1u << at) - 1u); }
      if (is_loud(value)) { silent = 0u; }
      if (never_halts(lo, hi, known, pc)) { end = 1u; }
    }
    if (!is_child && never_halts(lo, hi, known, pc)) { end = 1u; }
    var a = vec4<u32>(lo, hi, known, (r0 << 8u) | (r1 << 4u) | pc);
    var b = a;
    var c = a;
    var power = 1u;
    var visits = 0u;
    var steps = 0u;
    loop {
      if (end != 4u) { break; }
{
      if (steps == limit) { end = 3u; break; }
      steps += 1u;
      let op = cell(lo, hi, pc);
      if (op == 0u) { end = select(2u, 0u, ((known >> pc) & 1u) != 0u); break; }
      let before = pc;
      let operand = (pc + 1u) & 15u;
      if (op < 8u) {
        r0 = (r0 + select(0u, r1, op == 1u) + select(0u, 16u - r1, op == 2u) + select(0u, 1u, op == 3u) + select(0u, 15u, op == 5u)) & 15u;
        r1 = (r1 + select(0u, 1u, op == 4u) + select(0u, 15u, op == 6u)) & 15u;
        pc = operand;
      } else {
        let x = cell(lo, hi, operand);
        if (x == 0u && ((known >> operand) & 1u) == 0u) { end = 2u; break; }
        let after = (pc + 2u) & 15u;
        pc = after;
        switch op {
          case 8u: { output += select(2u, 1u, x < 10u); }
          case 9u, 10u: {
            let v = cell(lo, hi, x);
            if (v == 0u && ((known >> x) & 1u) == 0u) { pc = before; end = 2u; }
            else if (op == 9u) { r0 = v; } else { r1 = v; }
          }
          case 11u, 12u: {
            let shift = (x & 7u) * 4u;
            let value = select(r1, r0, op == 11u) << shift;
            if (x < 8u) { lo = (lo & ~(15u << shift)) | value; } else { hi = (hi & ~(15u << shift)) | value; }
            known |= 1u << x;
          }
          case 13u: { pc = x; }
          case 14u: { pc = select(after, x, r0 == 0u); }
          default: { pc = select(after, x, r0 != 0u); }
        }
        if (end == 2u) { break; }
      }
      if (pc <= before) {
        let now = vec4<u32>(lo, hi, known, (r0 << 8u) | (r1 << 4u) | pc);
        if (all(now == a) || all(now == b) || all(now == c)) { end = 1u; break; }
        visits += 1u;
        if (visits == power) { c = b; b = a; a = now; power *= 2u; visits = 0u; }
      }
}
{
      steps += 1u;
      let op = cell(lo, hi, pc);
      if (op == 0u) { end = select(2u, 0u, ((known >> pc) & 1u) != 0u); break; }
      let before = pc;
      let operand = (pc + 1u) & 15u;
      if (op < 8u) {
        r0 = (r0 + select(0u, r1, op == 1u) + select(0u, 16u - r1, op == 2u) + select(0u, 1u, op == 3u) + select(0u, 15u, op == 5u)) & 15u;
        r1 = (r1 + select(0u, 1u, op == 4u) + select(0u, 15u, op == 6u)) & 15u;
        pc = operand;
      } else {
        let x = cell(lo, hi, operand);
        if (x == 0u && ((known >> operand) & 1u) == 0u) { end = 2u; break; }
        let after = (pc + 2u) & 15u;
        pc = after;
        switch op {
          case 8u: { output += select(2u, 1u, x < 10u); }
          case 9u, 10u: {
            let v = cell(lo, hi, x);
            if (v == 0u && ((known >> x) & 1u) == 0u) { pc = before; end = 2u; }
            else if (op == 9u) { r0 = v; } else { r1 = v; }
          }
          case 11u, 12u: {
            let shift = (x & 7u) * 4u;
            let value = select(r1, r0, op == 11u) << shift;
            if (x < 8u) { lo = (lo & ~(15u << shift)) | value; } else { hi = (hi & ~(15u << shift)) | value; }
            known |= 1u << x;
          }
          case 13u: { pc = x; }
          case 14u: { pc = select(after, x, r0 == 0u); }
          default: { pc = select(after, x, r0 != 0u); }
        }
        if (end == 2u) { break; }
      }
      if (pc <= before) {
        let now = vec4<u32>(lo, hi, known, (r0 << 8u) | (r1 << 4u) | pc);
        if (all(now == a) || all(now == b) || all(now == c)) { end = 1u; break; }
        visits += 1u;
        if (visits == power) { c = b; b = a; a = now; power *= 2u; visits = 0u; }
      }
}
    }
    if (end >= 2u) {
      let saved = vec4<u32>(lo, hi, known | (ends << 16u),
        r0 | (r1 << 4u) | (pc << 8u) | (min(output, 0x3fffu) << 12u) | (free << 26u) | (silent << 29u));
      if (end == 2u) {
        let slot = atomicAdd(&queued[0], 1u);
        if (slot < FORK_CAPACITY) { forks_out[slot] = saved; }
      } else {
        let slot = atomicAdd(&queued[1], 1u);
        if (slot < PENDING_CAPACITY) { pending_out[slot] = saved; }
      }
    } else {
      // Of an undecided cell's 16 values, 13 do not print or store.
      var pruned = 0u;
      if (silent != 0u) {
        pruned = 1u;
        for (var i = 0u; i < free; i += 1u) { pruned *= 13u; }
        atomicAdd(&tally[0], pruned);
      }
      atomicAdd(&tally[1u + end], (1u << (4u * free)) - pruned);
      if (end == 0u && output != 0u) {
        loop {
          if (ends == 0u) { break; }
          atomicMax(&tally[4u + firstTrailingBit(ends)], output);
          ends &= ends - 1u;
        }
      }
    }
  }
  workgroupBarrier();
  if (lane < 20u) {
    let value = atomicLoad(&tally[lane]);
    if (value != 0u) {
      if (lane < 4u) { atomicAdd(&summary[lane], value); } else { atomicMax(&summary[lane], value); }
    }
  }
}

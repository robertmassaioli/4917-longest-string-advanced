struct State { lo: u32, hi: u32, r0: u32, r1: u32, pc: u32 };
struct SearchParams { start_lo: u32, start_hi: u32, count: u32, length: u32, budget: u32, id_mode: u32 };
struct TileParams { count: u32, tile_count: u32, pad0: u32, pad1: u32 };
override PROFILE_ROUNDS: bool = false;

@group(0) @binding(0) var<uniform> search_params: SearchParams;
// One packed word per candidate: status in bits 0..2, 14-bit score in bits 3..16,
// and effective length in bits 17..20.
@group(0) @binding(1) var<storage, read_write> candidate_results: array<u32>;
// Twenty-one words per 256-candidate tile: four outcome counts, one unresolved
// count (which must remain zero with exact cycle detection), and sixteen
// effective-length best scores. Trace mode appends one round-count word per tile.
@group(0) @binding(2) var<storage, read_write> tile_summaries: array<u32>;
@group(0) @binding(3) var<storage, read> candidate_ids: array<vec2<u32>>;

@group(1) @binding(0) var<uniform> tile_params: TileParams;
@group(1) @binding(1) var<storage, read> classify_results: array<u32>;
@group(1) @binding(2) var<storage, read> best_scores: array<u32>;
@group(1) @binding(3) var<storage, read_write> scan_data: array<u32>;
@group(1) @binding(4) var<storage, read_write> compact_records: array<vec2<u32>>;

var<workgroup> local_scan: array<u32, 256>;
var<workgroup> local_summary: array<atomic<u32>, 22>;

fn cell(s: State, address: u32) -> u32 {
  if (address < 8u) { return (s.lo >> (address * 4u)) & 15u; }
  return (s.hi >> ((address - 8u) * 4u)) & 15u;
}
fn write_cell(s: ptr<function, State>, address: u32, value: u32) {
  let shift = (address & 7u) * 4u;
  let mask = 15u << shift;
  if (address < 8u) { (*s).lo = ((*s).lo & ~mask) | ((value & 15u) << shift); }
  else { (*s).hi = ((*s).hi & ~mask) | ((value & 15u) << shift); }
}
fn same(a: State, b: State) -> bool {
  return a.lo == b.lo && a.hi == b.hi && a.r0 == b.r0 && a.r1 == b.r1 && a.pc == b.pc;
}
fn advance(s: ptr<function, State>, output_lo: ptr<function, u32>, output_hi: ptr<function, u32>) -> u32 {
  let pc = (*s).pc;
  let op = cell(*s, pc);
  let operand_pc = (pc + 1u) & 15u;
  let after_operand = (pc + 2u) & 15u;
  let operand = cell(*s, operand_pc);
  let loaded_value = cell(*s, operand);
  switch op {
    case 0u: { (*s).pc = operand_pc; return 1u; }
    case 1u: { (*s).r0 = ((*s).r0 + (*s).r1) & 15u; (*s).pc = operand_pc; }
    case 2u: { (*s).r0 = ((*s).r0 + 16u - (*s).r1) & 15u; (*s).pc = operand_pc; }
    case 3u: { (*s).r0 = ((*s).r0 + 1u) & 15u; (*s).pc = operand_pc; }
    case 4u: { (*s).r1 = ((*s).r1 + 1u) & 15u; (*s).pc = operand_pc; }
    case 5u: { (*s).r0 = ((*s).r0 + 15u) & 15u; (*s).pc = operand_pc; }
    case 6u: { (*s).r1 = ((*s).r1 + 15u) & 15u; (*s).pc = operand_pc; }
    case 7u: { (*s).pc = operand_pc; }
    case 8u: {
      let amount = select(2u, 1u, operand < 10u);
      let previous = *output_lo;
      *output_lo += amount;
      if (*output_lo < previous) {
        if (*output_hi == 0xffffffffu) { return 3u; }
        *output_hi += 1u;
      }
      (*s).pc = after_operand;
    }
    case 9u: { (*s).r0 = loaded_value; (*s).pc = after_operand; }
    case 10u: { (*s).r1 = loaded_value; (*s).pc = after_operand; }
    case 11u: { write_cell(s, operand, (*s).r0); (*s).pc = after_operand; }
    case 12u: { write_cell(s, operand, (*s).r1); (*s).pc = after_operand; }
    case 13u: { (*s).pc = operand; }
    case 14u: { (*s).pc = select(after_operand, operand, (*s).r0 == 0u); }
    case 15u: { (*s).pc = select(after_operand, operand, (*s).r0 != 0u); }
    default: { return 3u; }
  }
  return 0u;
}
fn nibble(id_lo: u32, id_hi: u32, index: u32) -> u32 {
  let shift = (15u - index) * 4u;
  if (shift < 32u) { return (id_lo >> shift) & 15u; }
  return (id_hi >> (shift - 32u)) & 15u;
}
fn effective_length(id_lo: u32, id_hi: u32) -> u32 {
  var length = 16u;
  loop {
    if (length <= 1u || nibble(id_lo, id_hi, length - 1u) != 0u) { break; }
    length -= 1u;
  }
  return length;
}
// Map adjacent invocations onto candidates with a shared high-order program
// prefix. A workgroup's 256 lanes vary logical bits 12..19 while the workgroup
// ID fixes logical bits 0..11, keeping the first three program nibbles alike.
fn permute_full_batch_index(physical_index: u32) -> u32 {
  return (physical_index & 0x00f00u) |
    ((physical_index & 0x000ffu) << 12u) |
    ((physical_index >> 12u) & 0x000ffu);
}
fn evaluate(id_lo: u32, id_hi: u32) -> vec3<u32> {
  var initial = State(0u, 0u, 0u, 0u, 0u);
  var has_output_or_store = false;
  for (var i = 0u; i < 16u; i += 1u) {
    let digit = nibble(id_lo, id_hi, i);
    write_cell(&initial, i, digit);
    has_output_or_store = has_output_or_store || digit == 8u || digit == 11u || digit == 12u;
  }
  if (!has_output_or_store) { return vec3<u32>(4u, 0u, 0u); }
  var s = initial;
  var output_lo = 0u;
  var output_hi = 0u;
  var rounds = 0u;
  // Exact loop detection. Every loop has to jump back or wrap past cell 15, so only
  // those steps are checked. The newest saved state is refreshed after 1, 2, 4, ...
  // of them, as in Brent's method, so one is saved inside any loop in the end. The two
  // before it are kept as well. Two steps per pass is faster than one.
  var saved = initial;
  var older = initial;
  var oldest = initial;
  var power = 1u;
  var visits = 0u;
  loop {
    if (PROFILE_ROUNDS && rounds < 0xffffffffu) { rounds += 1u; }
    {
      let before = s.pc;
      let terminal = advance(&s, &output_lo, &output_hi);
      if (terminal != 0u) { return vec3<u32>(select(0u, 3u, terminal == 3u), output_lo, rounds); }
      if (s.pc <= before) {
        if (same(s, saved) || same(s, older) || same(s, oldest)) { return vec3<u32>(1u, 0u, rounds); }
        visits += 1u;
        if (visits == power) { oldest = older; older = saved; saved = s; power *= 2u; visits = 0u; }
      }
    }
    {
      let before = s.pc;
      let terminal = advance(&s, &output_lo, &output_hi);
      if (terminal != 0u) { return vec3<u32>(select(0u, 3u, terminal == 3u), output_lo, rounds); }
      if (s.pc <= before) {
        if (same(s, saved) || same(s, older) || same(s, oldest)) { return vec3<u32>(1u, 0u, rounds); }
        visits += 1u;
        if (visits == power) { oldest = older; older = saved; saved = s; power *= 2u; visits = 0u; }
      }
    }
  }
}

@compute @workgroup_size(256)
fn search(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) local: vec3<u32>,
          @builtin(global_invocation_id) invocation: vec3<u32>) {
  let lane = local.x;
  let summary_stride = select(21u, 22u, PROFILE_ROUNDS);
  let tile_base = group.x * summary_stride;
  if (lane < summary_stride) { atomicStore(&local_summary[lane], 0u); }
  workgroupBarrier();
  let index = invocation.x;
  if (index < search_params.count) {
    // Only permute complete, sequential 2^20-candidate batches. Partial
    // batches keep their direct indexing; explicit-ID searches must preserve
    // the caller's candidate_ids order as well.
    var candidate_index = index;
    if (search_params.count == 1048576u && search_params.id_mode == 0u) {
      candidate_index = permute_full_batch_index(index);
    }
    var id_lo = search_params.start_lo + candidate_index;
    var id_hi = search_params.start_hi + select(0u, 1u, id_lo < search_params.start_lo);
    if (search_params.id_mode != 0u) {
      id_lo = candidate_ids[index].x;
      id_hi = candidate_ids[index].y;
    }
    let value = evaluate(id_lo, id_hi);
    let status = value.x;
    let score = select(value.y, 0u, status != 0u);
    let length_index = effective_length(id_lo, id_hi) - 1u;
    candidate_results[candidate_index] = status | (score << 3u) | (length_index << 17u);
    if (status == 4u) { atomicAdd(&local_summary[0], 1u); }
    else if (status == 0u) { atomicAdd(&local_summary[1], 1u); }
    else if (status == 1u) { atomicAdd(&local_summary[2], 1u); }
    else if (status == 3u) { atomicAdd(&local_summary[3], 1u); }
    else if (status == 2u) { atomicAdd(&local_summary[4], 1u); }
    if (status == 0u) {
      atomicMax(&local_summary[5u + length_index], score);
    }
    if (PROFILE_ROUNDS) {
      atomicMax(&local_summary[21], value.z);
    }
  }
  workgroupBarrier();
  if (lane < summary_stride) { tile_summaries[tile_base + lane] = atomicLoad(&local_summary[lane]); }
}

fn is_kept(index: u32) -> vec2<u32> {
  let record = classify_results[index];
  let status = record & 7u;
  if (status == 2u) { return vec2<u32>(1u, 1u); }
  if (status != 0u) { return vec2<u32>(0u, 0u); }
  let length_index = (record >> 17u) & 15u;
  let output_score = (record >> 3u) & 16383u;
  // Programs of effective length seven or more only produce useful winners
  // when they beat the maximum output length already covered by shorter work.
  let useful = select(1u, 0u, length_index >= 6u && output_score <= 15u);
  let winner = select(0u, 1u, output_score == best_scores[length_index] && useful != 0u);
  return vec2<u32>(winner, 0u);
}

@compute @workgroup_size(256)
fn count_kept(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) local: vec3<u32>) {
  let lane = local.x;
  let index = group.x * 256u + lane;
  var flag = 0u;
  if (index < tile_params.count) {
    let keep = is_kept(index);
    flag = keep.x;
  }
  local_scan[lane] = flag;
  workgroupBarrier();
  for (var stride = 1u; stride < 256u; stride *= 2u) {
    var addend = 0u;
    if (lane >= stride) { addend = local_scan[lane - stride]; }
    workgroupBarrier();
    local_scan[lane] += addend;
    workgroupBarrier();
  }
  if (lane == 255u) { scan_data[group.x] = local_scan[lane]; }
}

@compute @workgroup_size(1)
fn scan_tiles() {
  var running = 0u;
  for (var tile = 0u; tile < tile_params.tile_count; tile += 1u) {
    scan_data[tile_params.tile_count + tile] = running;
    running += scan_data[tile];
  }
  scan_data[tile_params.tile_count * 2u] = running;
}

@compute @workgroup_size(256)
fn scatter_kept(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_id) local: vec3<u32>) {
  let lane = local.x;
  let index = group.x * 256u + lane;
  var keep = vec2<u32>(0u, 0u);
  if (index < tile_params.count) { keep = is_kept(index); }
  let flag = keep.x;
  local_scan[lane] = flag;
  workgroupBarrier();
  for (var stride = 1u; stride < 256u; stride *= 2u) {
    var addend = 0u;
    if (lane >= stride) { addend = local_scan[lane - stride]; }
    workgroupBarrier();
    local_scan[lane] += addend;
    workgroupBarrier();
  }
  if (flag != 0u) {
    let tile = group.x;
    let destination = scan_data[tile_params.tile_count + tile] + local_scan[lane] - 1u;
    compact_records[destination] = vec2<u32>(index | (keep.y << 31u), classify_results[index]);
  }
}

struct State { lo: u32, hi: u32, r0: u32, r1: u32, pc: u32 };
struct Params { start_id: u32, count: u32, length: u32, budget: u32 };
struct CandidateResult { status: u32, steps: u32, output_lo: u32, output_hi: u32 };
@group(0) @binding(0) var<uniform> params: Params;
// Output words are laid out as:
//   [pending_count, 0, 0, 0, workgroup summaries..., pending IDs...]
// Each 8-word summary is [pruned, halted, cycled, errors, best_lo, best_hi,
// winner_count, first_winner_id]. Pending IDs are atomically compacted.
@group(0) @binding(1) var<storage, read_write> results: array<atomic<u32>>;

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

// Returns 0 to continue, 1 for halt, and 3 for an execution error.
fn advance(s: ptr<function, State>, output_lo: ptr<function, u32>,
           output_hi: ptr<function, u32>) -> u32 {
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

fn evaluate(id: u32) -> CandidateResult {
  var state = State(0u, 0u, 0u, 0u, 0u);
  var has_output_or_store = false;
  for (var i = 0u; i < params.length; i += 1u) {
    let shift = (params.length - i - 1u) * 4u;
    let digit = (id >> shift) & 15u;
    write_cell(&state, i, digit);
    has_output_or_store = has_output_or_store || digit == 8u || digit == 11u || digit == 12u;
  }
  if (!has_output_or_store) { return CandidateResult(4u, 0u, 0u, 0u); }

  var tortoise = state;
  var output_lo = 0u;
  var output_hi = 0u;
  var power = 1u;
  var distance = 0u;
  let budget = min(params.budget, 256u);
  for (var i = 0u; i < budget; i += 1u) {
    let terminal = advance(&state, &output_lo, &output_hi);
    if (terminal != 0u) {
      return CandidateResult(select(0u, terminal, terminal == 3u), i + 1u, output_lo, output_hi);
    }
    distance += 1u;
    if (same(tortoise, state)) { return CandidateResult(1u, i + 1u, 0u, 0u); }
    if (distance == power) {
      tortoise = state;
      power *= 2u;
      distance = 0u;
    }
  }
  return CandidateResult(2u, budget, output_lo, output_hi);
}

@compute @workgroup_size(64)
fn search(@builtin(global_invocation_id) invocation: vec3<u32>,
          @builtin(local_invocation_index) lane: u32,
          @builtin(workgroup_id) group: vec3<u32>) {
  let index = invocation.x;
  let in_range = index < params.count;
  var result = CandidateResult(2u, 0u, 0u, 0u);
  if (in_range) { result = evaluate(params.start_id + index); }

  var local_id = 0xffffffffu;
  if (in_range) { local_id = params.start_id + index; }
  var local_best_lo = 0u;
  var local_best_hi = 0u;
  if (in_range && result.status == 0u) {
    local_best_lo = result.output_lo;
    local_best_hi = result.output_hi;
  }
  work_pruned[lane] = select(0u, 1u, in_range && result.status == 4u);
  work_halted[lane] = select(0u, 1u, in_range && result.status == 0u);
  work_cycled[lane] = select(0u, 1u, in_range && result.status == 1u);
  work_errors[lane] = select(0u, 1u, in_range && result.status == 3u);
  work_best_lo[lane] = local_best_lo;
  work_best_hi[lane] = local_best_hi;
  work_first_id[lane] = select(0xffffffffu, local_id, in_range && result.status == 0u);
  workgroupBarrier();

  if (in_range && result.status == 2u) {
    let pending_index = atomicAdd(&results[0], 1u);
    let groups = (params.count + 63u) / 64u;
    let pending_base = 4u + groups * 8u;
    atomicStore(&results[pending_base + pending_index], local_id);
  }

  // Reduce integer counters and the highest 64-bit score across this group.
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      work_pruned[lane] += work_pruned[lane + stride];
      work_halted[lane] += work_halted[lane + stride];
      work_cycled[lane] += work_cycled[lane + stride];
      work_errors[lane] += work_errors[lane + stride];
      let other_hi = work_best_hi[lane + stride];
      let other_lo = work_best_lo[lane + stride];
      if (other_hi > work_best_hi[lane] ||
          (other_hi == work_best_hi[lane] && other_lo > work_best_lo[lane])) {
        work_best_hi[lane] = other_hi;
        work_best_lo[lane] = other_lo;
      }
    }
    workgroupBarrier();
  }

  // Count only halted programs with the group's maximum output and select the
  // lowest candidate ID so merging summaries stays deterministic.
  let is_group_winner = in_range && result.status == 0u &&
    result.output_hi == work_best_hi[0] && result.output_lo == work_best_lo[0];
  work_winners[lane] = select(0u, 1u, is_group_winner);
  work_first_id[lane] = select(0xffffffffu, local_id, is_group_winner);
  workgroupBarrier();
  for (var stride = 32u; stride > 0u; stride >>= 1u) {
    if (lane < stride) {
      work_winners[lane] += work_winners[lane + stride];
      work_first_id[lane] = min(work_first_id[lane], work_first_id[lane + stride]);
    }
    workgroupBarrier();
  }
  if (lane == 0u) {
    let summary = 4u + group.x * 8u;
    atomicStore(&results[summary], work_pruned[0]);
    atomicStore(&results[summary + 1u], work_halted[0]);
    atomicStore(&results[summary + 2u], work_cycled[0]);
    atomicStore(&results[summary + 3u], work_errors[0]);
    atomicStore(&results[summary + 4u], work_best_lo[0]);
    atomicStore(&results[summary + 5u], work_best_hi[0]);
    atomicStore(&results[summary + 6u], work_winners[0]);
    atomicStore(&results[summary + 7u], work_first_id[0]);
  }
}

var<workgroup> work_pruned: array<u32, 64>;
var<workgroup> work_halted: array<u32, 64>;
var<workgroup> work_cycled: array<u32, 64>;
var<workgroup> work_errors: array<u32, 64>;
var<workgroup> work_best_lo: array<u32, 64>;
var<workgroup> work_best_hi: array<u32, 64>;
var<workgroup> work_winners: array<u32, 64>;
var<workgroup> work_first_id: array<u32, 64>;

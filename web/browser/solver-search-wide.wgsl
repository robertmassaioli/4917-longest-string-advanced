struct State { lo: u32, hi: u32, r0: u32, r1: u32, pc: u32 };
struct Params { start_lo: u32, start_hi: u32, count: u32, length: u32, budget: u32 };
struct CandidateResult { status: u32, steps: u32, output_lo: u32, output_hi: u32 };
@group(0) @binding(0) var<uniform> params: Params;
// Three words per candidate: status, output score low word, output score high word.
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

fn nibble(id_lo: u32, id_hi: u32, index: u32) -> u32 {
  let shift = (15u - index) * 4u;
  if (shift < 32u) { return (id_lo >> shift) & 15u; }
  return (id_hi >> (shift - 32u)) & 15u;
}

fn evaluate(id_lo: u32, id_hi: u32) -> CandidateResult {
  var state = State(0u, 0u, 0u, 0u, 0u);
  var has_output_or_store = false;
  for (var i = 0u; i < 16u; i += 1u) {
    let digit = nibble(id_lo, id_hi, i);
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
fn search(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let index = invocation.x;
  if (index >= params.count) { return; }
  let id_lo = params.start_lo + index;
  let carry = select(0u, 1u, id_lo < params.start_lo);
  let id_hi = params.start_hi + carry;
  let result = evaluate(id_lo, id_hi);
  let offset = index * 3u;
  atomicStore(&results[offset], result.status);
  atomicStore(&results[offset + 1u], result.output_lo);
  atomicStore(&results[offset + 2u], result.output_hi);
}

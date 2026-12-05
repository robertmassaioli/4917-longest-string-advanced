struct State { lo: u32, hi: u32, r0: u32, r1: u32, pc: u32 };
struct Params { id_lo: u32, id_hi: u32, length: u32, budget: u32 };
struct Result { status: u32, steps: u32, output_lo: u32, output_hi: u32 }
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var<storage, read_write> result: Result;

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
fn advance(s: ptr<function, State>) -> bool {
  let pc = (*s).pc;
  let op = cell(*s, pc);
  let operand_pc = (pc + 1u) & 15u;
  let after_operand = (pc + 2u) & 15u;
  let operand = cell(*s, operand_pc);
  let loaded_value = cell(*s, operand);
  switch op {
    case 0u: { (*s).pc = operand_pc; return true; }
    case 1u: { (*s).r0 = ((*s).r0 + (*s).r1) & 15u; (*s).pc = operand_pc; }
    case 2u: { (*s).r0 = ((*s).r0 + 16u - (*s).r1) & 15u; (*s).pc = operand_pc; }
    case 3u: { (*s).r0 = ((*s).r0 + 1u) & 15u; (*s).pc = operand_pc; }
    case 4u: { (*s).r1 = ((*s).r1 + 1u) & 15u; (*s).pc = operand_pc; }
    case 5u: { (*s).r0 = ((*s).r0 + 15u) & 15u; (*s).pc = operand_pc; }
    case 6u: { (*s).r1 = ((*s).r1 + 15u) & 15u; (*s).pc = operand_pc; }
    case 7u: { (*s).pc = operand_pc; }
    case 8u: {
      let amount = select(2u, 1u, operand < 10u);
      let old = result.output_lo;
      result.output_lo += amount;
      if (result.output_lo < old) {
        if (result.output_hi == 0xffffffffu) { result.status = 3u; return true; }
        result.output_hi += 1u;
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
    default: { result.status = 3u; return true; }
  }
  return false;
}

@compute @workgroup_size(1)
fn main() {
  var state = State(0u, 0u, 0u, 0u, 0u);
  for (var i = 0u; i < params.length; i += 1u) {
    let shift = (params.length - i - 1u) * 4u;
    var digit = 0u;
    if (shift < 32u) { digit = (params.id_lo >> shift) & 15u; }
    else { digit = (params.id_hi >> (shift - 32u)) & 15u; }
    write_cell(&state, i, digit);
  }
  var seen: array<State, 257>;
  seen[0] = state;
  let budget = min(params.budget, 256u);
  result.status = 2u;
  result.steps = 0u;
  result.output_lo = 0u;
  result.output_hi = 0u;
  for (var i = 0u; i < budget; i += 1u) {
    if (advance(&state)) {
      if (result.status != 3u) { result.status = 0u; }
      result.steps = i + 1u;
      return;
    }
    result.steps = i + 1u;
    for (var j = 0u; j <= i; j += 1u) {
      if (same(state, seen[j])) { result.status = 1u; return; }
    }
    seen[i + 1u] = state;
  }
  result.status = 2u;
}

#ifndef I4917_TREE_SEARCH_HPP
#define I4917_TREE_SEARCH_HPP

// Searches a block of neighbouring programs as a tree. A cell stays undecided until
// it is first read, so programs that differ only in cells they never read are run
// once. Exact: every family it reports halts, or loops, as each member would alone.
//
// Memory is packed with cell i in bits 4i to 4i+3. Candidate IDs are the other way
// round, with cell 0 in the top nibble.
//
// The rules used to stop early are proved in formalisation/Formalisation/TreeSearch.lean.

#include <cstdint>

#if defined(_MSC_VER) && !defined(__clang__)
#include <intrin.h>
#endif

namespace i4917_detail {

inline unsigned lowest_cell(uint16_t cells) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long index;
    _BitScanForward(&index, cells);
    return static_cast<unsigned>(index);
#else
    return static_cast<unsigned>(__builtin_ctz(cells));
#endif
}

inline uint16_t cell_set(unsigned cell) { return static_cast<uint16_t>(1U << cell); }

inline unsigned cell_value(uint64_t memory, unsigned cell) {
    return static_cast<unsigned>(memory >> (4U * cell)) & 15U;
}

// The four memory bits of every cell in the set.
inline uint64_t cell_bits(uint16_t cells) {
    uint64_t bits = cells;
    bits = (bits | bits << 24U) & UINT64_C(0x000000ff000000ff);
    bits = (bits | bits << 12U) & UINT64_C(0x000f000f000f000f);
    bits = (bits | bits << 6U) & UINT64_C(0x0303030303030303);
    bits = (bits | bits << 3U) & UINT64_C(0x1111111111111111);
    return bits * 15U;
}

// Converts between packed memory and candidate IDs.
inline uint64_t reverse_cells(uint64_t value) {
    value = value >> 32U | value << 32U;
    value = (value & UINT64_C(0xffff0000ffff0000)) >> 16U | (value & UINT64_C(0x0000ffff0000ffff)) << 16U;
    value = (value & UINT64_C(0xff00ff00ff00ff00)) >> 8U | (value & UINT64_C(0x00ff00ff00ff00ff)) << 8U;
    return (value & UINT64_C(0xf0f0f0f0f0f0f0f0)) >> 4U | (value & UINT64_C(0x0f0f0f0f0f0f0f0f)) << 4U;
}

struct TreeMachine {
    uint64_t memory;
    uint16_t known; // cells whose current value is decided; the others hold zero bits
    uint8_t r0, r1, pc;
};

inline bool same_machine(const TreeMachine &a, const TreeMachine &b) {
    return a.memory == b.memory && a.known == b.known && a.pc == b.pc && a.r0 == b.r0 && a.r1 == b.r1;
}

// Everything the program could reach from one address, following both sides of each
// conditional jump. `safe` means that none of it can halt, needs an undecided cell to
// know where it goes, or stores to a cell that is run or that holds a jump or store
// target. A safe program can never halt, whatever its other cells hold.
struct Reach {
    bool done = false, safe = false;
    uint16_t written = 0, control = 0;
};

// `covered` holds addresses that the caller has already accounted for.
inline Reach reach_from(const TreeMachine &m, unsigned from, uint16_t covered) {
    Reach r;
    r.done = true;
    uint16_t seen = covered;
    uint16_t todo = static_cast<uint16_t>(cell_set(from) & ~seen);
    while (todo != 0) {
        const unsigned at = lowest_cell(todo);
        const unsigned operand = (at + 1U) & 15U, after = (at + 2U) & 15U;
        seen = static_cast<uint16_t>(seen | cell_set(at));
        if ((m.known & cell_set(at)) == 0) return r;
        const unsigned op = cell_value(m.memory, at);
        if (op == 0) return r;
        r.control = static_cast<uint16_t>(r.control | cell_set(at));
        uint16_t next = cell_set(op < 8 ? operand : after);
        if (op >= 11) {
            if ((m.known & cell_set(operand)) == 0) return r;
            r.control = static_cast<uint16_t>(r.control | cell_set(operand));
            const uint16_t target = cell_set(cell_value(m.memory, operand));
            if (op <= 12) r.written = static_cast<uint16_t>(r.written | target);
            else if (op == 13) next = target;
            else next = static_cast<uint16_t>(next | target);
        }
        if ((r.written & r.control) != 0) return r;
        todo = static_cast<uint16_t>((todo | next) & ~seen);
    }
    r.safe = true;
    return r;
}

// Applies that test to all 16 children of a fork. They differ in one cell, so what
// lies beyond the current instruction is worked out once for each address.
class ForkCheck {
public:
    ForkCheck(const TreeMachine &parent, unsigned undecided) : m_(parent), undecided_(undecided) {}

    bool child_never_halts(unsigned value) {
        const unsigned at = m_.pc, operand = (at + 1U) & 15U, after = (at + 2U) & 15U;
        const unsigned op = undecided_ == at ? value : cell_value(m_.memory, at);
        uint16_t written = 0, control = cell_set(at);
        if (op == 0) return false;
        if (op < 8) return covers(operand, written, control);
        if (op <= 10) return covers(after, written, control);
        if (undecided_ != operand && (m_.known & cell_set(operand)) == 0) return false;
        const unsigned target = undecided_ == operand ? value : cell_value(m_.memory, operand);
        control = static_cast<uint16_t>(control | cell_set(operand));
        if (op <= 12) written = cell_set(target);
        else if (!covers(target, written, control)) return false;
        return op == 13 || covers(after, written, control);
    }

private:
    bool covers(unsigned from, uint16_t &written, uint16_t &control) {
        Reach &r = from_[from];
        if (!r.done) r = reach_from(m_, from, cell_set(m_.pc));
        written = static_cast<uint16_t>(written | r.written);
        control = static_cast<uint16_t>(control | r.control);
        return r.safe && (written & control) == 0;
    }

    const TreeMachine &m_;
    unsigned undecided_;
    Reach from_[16];
};

// Runs one program a block at a time. A block is the code up to the next conditional
// jump or store, whose effect on the registers is r0' = a*r0 + b*r1 + c and
// r1' = d*r1 + e, mod 16.
class BlockRunner {
public:
    enum class End { halted, loops, undecided };

    // Stops at a halt, at a loop, or just before reading an undecided cell.
    End run(TreeMachine &m, uint64_t &output) {
        valid_ = 0;
        stale_ = 0xffff;
        for (uint16_t &readers : readers_) readers = 0;
        ++run_;
        TreeMachine saved = m;
        uint64_t power = 1, distance = 0;
        for (;;) {
            const unsigned at = m.pc;
            if ((valid_ & cell_set(at)) == 0) select(m, at);

            // Until memory changes, the same address with the same registers is a repeat.
            uint64_t *seen = seen_[at];
            if ((stale_ & cell_set(at)) != 0) {
                seen[0] = seen[1] = seen[2] = seen[3] = 0;
                stale_ = static_cast<uint16_t>(stale_ & ~cell_set(at));
            }
            uint64_t &word = seen[m.r0 >> 2U];
            const uint64_t mark = uint64_t{1} << ((m.r0 & 3U) * 16U + m.r1);
            if ((word & mark) != 0) return End::loops;
            word |= mark;

            const Block &block = *current_[at];
            const unsigned r0 = (block.a * m.r0 + block.b * m.r1 + block.c) & 15U;
            const unsigned r1 = (block.d * m.r1 + block.e) & 15U;
            m.r0 = static_cast<uint8_t>(r0);
            m.r1 = static_cast<uint8_t>(r1);
            output += block.output;
            switch (block.kind) {
            case Kind::jump: m.pc = r0 == 0 ? block.first : block.second; break;
            case Kind::store0:
            case Kind::store1: {
                const unsigned target = block.first;
                const uint64_t value = block.kind == Kind::store0 ? r0 : r1;
                const uint64_t memory =
                    (m.memory & ~(uint64_t{15} << (4U * target))) | value << (4U * target);
                m.pc = block.second;
                if (memory == m.memory && (m.known & cell_set(target)) != 0) break;
                m.memory = memory;
                m.known = static_cast<uint16_t>(m.known | cell_set(target));
                valid_ = static_cast<uint16_t>(valid_ & ~readers_[target]);
                readers_[target] = 0;
                stale_ = 0xffff;
                // A small table catches most repeats at once. Brent's method, over the
                // moments when memory changes, covers any that the table has dropped.
                const uint64_t mixed = memory ^ memory >> 29U ^ at * 7U ^ r0 * 5U ^ r1;
                Moment &past = moments_[mixed * UINT64_C(0x9e3779b97f4a7c15) >> 58U];
                if (past.run == run_ && same_machine(past.state, m)) return End::loops;
                past.state = m;
                past.run = run_;
                if (same_machine(m, saved)) return End::loops;
                if (++distance == power) {
                    saved = m;
                    power *= 2;
                    distance = 0;
                }
                break;
            }
            case Kind::halt: return End::halted;
            case Kind::loop: return End::loops;
            case Kind::undecided: m.pc = block.second; return End::undecided;
            }
        }
    }

private:
    enum class Kind : uint8_t { jump, store0, store1, halt, loop, undecided };

    struct Block {
        uint8_t a, b, c, d, e;
        uint8_t first;  // jump: address if R0 is zero; store: the target cell
        uint8_t second; // jump: address otherwise; store: what follows; undecided: where
        Kind kind;
        uint32_t output;
        uint16_t reads; // every cell the block was built from
        uint64_t mask, value;
    };

    struct Moment {
        TreeMachine state;
        uint64_t run;
    };

    // Reuses an earlier version of this block if the cells it was built from match.
    void select(const TreeMachine &m, unsigned at) {
        const Block *found = nullptr;
        for (const Block &block : versions_[at])
            if (block.reads != 0 && ((m.memory ^ block.value) & block.mask) == 0 &&
                (block.reads & ~m.known) == 0) {
                found = &block;
                break;
            }
        if (found == nullptr) found = &build(m, at);
        current_[at] = found;
        valid_ = static_cast<uint16_t>(valid_ | cell_set(at));
        for (uint16_t left = found->reads; left != 0; left = static_cast<uint16_t>(left & (left - 1U))) {
            uint16_t &readers = readers_[lowest_cell(left)];
            readers = static_cast<uint16_t>(readers | cell_set(at));
        }
    }

    const Block &build(const TreeMachine &m, unsigned at) {
        unsigned a = 1, b = 0, c = 0, d = 1, e = 0, output = 0, first = 0, p = at;
        uint16_t reads = 0, visited = 0;
        Kind kind = Kind::loop;
        for (;;) {
            // No conditional jump or store since the last visit, so this goes on forever.
            if ((visited & cell_set(p)) != 0) break;
            visited = static_cast<uint16_t>(visited | cell_set(p));
            reads = static_cast<uint16_t>(reads | cell_set(p));
            const unsigned operand = (p + 1U) & 15U, after = (p + 2U) & 15U;
            if ((m.known & cell_set(p)) == 0) { kind = Kind::undecided; break; }
            const unsigned op = cell_value(m.memory, p);
            if (op == 0) { kind = Kind::halt; break; }
            if (op < 8) {
                switch (op) {
                case 1: b += d; c += e; break;
                case 2: b -= d; c -= e; break;
                case 3: ++c; break;
                case 4: ++e; break;
                case 5: --c; break;
                case 6: --e; break;
                default: break;
                }
                p = operand;
                continue;
            }
            reads = static_cast<uint16_t>(reads | cell_set(operand));
            if ((m.known & cell_set(operand)) == 0) { kind = Kind::undecided; break; }
            const unsigned x = cell_value(m.memory, operand);
            if (op == 8) {
                output += x < 10 ? 1 : 2;
                p = after;
            } else if (op == 13) {
                p = x;
            } else if (op <= 10) {
                reads = static_cast<uint16_t>(reads | cell_set(x));
                if ((m.known & cell_set(x)) == 0) { kind = Kind::undecided; break; }
                if (op == 9) { a = b = 0; c = cell_value(m.memory, x); }
                else { d = 0; e = cell_value(m.memory, x); }
                p = after;
            } else if (op <= 12) {
                kind = op == 11 ? Kind::store0 : Kind::store1;
                first = x;
                p = after;
                break;
            } else {
                kind = Kind::jump;
                first = op == 14 ? x : after;
                p = op == 14 ? after : x;
                break;
            }
        }
        // A block that stops at an undecided cell is only right for this program.
        Block &block = kind == Kind::undecided ? partial_ : versions_[at][turn_++ % 2U];
        block.a = static_cast<uint8_t>(a);
        block.b = static_cast<uint8_t>(b & 15U);
        block.c = static_cast<uint8_t>(c & 15U);
        block.d = static_cast<uint8_t>(d);
        block.e = static_cast<uint8_t>(e & 15U);
        block.first = static_cast<uint8_t>(first);
        block.second = static_cast<uint8_t>(p);
        block.kind = kind;
        block.output = output;
        block.reads = reads;
        block.mask = cell_bits(reads);
        block.value = m.memory & block.mask;
        return block;
    }

    const Block *current_[16] = {};
    Block versions_[16][2] = {};
    Block partial_ = {};
    Moment moments_[64] = {};
    uint64_t seen_[16][4] = {};
    uint64_t run_ = 0;
    uint16_t readers_[16] = {};
    uint16_t valid_ = 0, stale_ = 0xffff;
    unsigned turn_ = 0;
};

// Reports each family to `sink.family(initial, decided, halts, output)`. `decided` is
// the set of starting cells that matter; `initial` holds their values, with zeros
// elsewhere. Every combination of the other cells behaves the same.
template <typename Sink> class TreeSearch {
public:
    explicit TreeSearch(Sink &sink) : sink_(sink) {}

    // Searches the programs that share the first `fixed` cells of `first_id`.
    void block(uint64_t first_id, unsigned fixed) {
        Node root{};
        root.decided = static_cast<uint16_t>((1U << fixed) - 1U);
        root.initial = reverse_cells(first_id) & cell_bits(root.decided);
        root.now = {root.initial, root.decided, 0, 0, 0};
        explore(root);
    }

private:
    struct Node {
        TreeMachine now;
        uint64_t initial;
        uint64_t output;
        uint16_t decided;
    };

    // The cell the next instruction needs but which is still undecided, or 16.
    static unsigned undecided_cell(const TreeMachine &m) {
        const unsigned at = m.pc, operand = (at + 1U) & 15U;
        if ((m.known & cell_set(at)) == 0) return at;
        const unsigned op = cell_value(m.memory, at);
        if (op < 8) return 16;
        if ((m.known & cell_set(operand)) == 0) return operand;
        const unsigned x = cell_value(m.memory, operand);
        return (op == 9 || op == 10) && (m.known & cell_set(x)) == 0 ? x : 16;
    }

    void explore(Node node) {
        unsigned cell = undecided_cell(node.now);
        if (cell == 16) {
            const BlockRunner::End end = runner_.run(node.now, node.output);
            if (end != BlockRunner::End::undecided) {
                sink_.family(node.initial, node.decided, end == BlockRunner::End::halted, node.output);
                return;
            }
            cell = undecided_cell(node.now);
        }
        const bool opcode = cell == node.now.pc;
        const unsigned op = opcode ? 0 : cell_value(node.now.memory, node.now.pc);
        const bool steers = opcode || op > 10;
        // A value that is only printed or loaded cannot change where the program goes.
        if (!steers && reach_from(node.now, node.now.pc, 0).safe) {
            sink_.family(node.initial, node.decided, false, 0);
            return;
        }
        ForkCheck check(node.now, cell);
        const uint16_t decided = static_cast<uint16_t>(node.decided | cell_set(cell));
        for (unsigned value = 0; value < 16; ++value) {
            const uint64_t placed = static_cast<uint64_t>(value) << (4U * cell);
            if (opcode && value == 0) {
                sink_.family(node.initial, decided, true, node.output);
            } else if (steers && check.child_never_halts(value)) {
                sink_.family(node.initial | placed, decided, false, 0);
            } else {
                Node child = node;
                child.now.memory |= placed;
                child.now.known = static_cast<uint16_t>(child.now.known | cell_set(cell));
                child.initial |= placed;
                child.decided = decided;
                explore(child);
            }
        }
    }

    Sink &sink_;
    BlockRunner runner_;
};

} // namespace i4917_detail

#endif

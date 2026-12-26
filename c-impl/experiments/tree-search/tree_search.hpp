#ifndef I4917_TREE_SEARCH_HPP
#define I4917_TREE_SEARCH_HPP

// The part a candidate may change. Baseline: decide a cell only when it is first
// read, and stop when no reachable path can halt or alter the code it runs.

#include "results.hpp"

namespace tree {

struct Machine {
    uint64_t memory;
    uint16_t known; // cells whose current value is decided
    uint8_t r0, r1, pc;
};

inline bool same(const Machine &a, const Machine &b) {
    return a.memory == b.memory && a.known == b.known && a.pc == b.pc && a.r0 == b.r0 && a.r1 == b.r1;
}

// True only if the program can never halt, whatever the undecided cells hold.
// Follows both sides of each conditional jump. Stores are allowed when they
// cannot reach a cell that is run as an opcode or gives a jump or store target.
inline bool never_halts(const Machine &s) {
    uint16_t seen = 0, todo = static_cast<uint16_t>(1U << s.pc), written = 0, control = 0;
    while (todo != 0) {
        const unsigned p = static_cast<unsigned>(__builtin_ctz(todo));
        todo &= static_cast<uint16_t>(todo - 1U);
        seen |= static_cast<uint16_t>(1U << p);
        if (!(s.known >> p & 1U)) return false;
        const unsigned op = cell(s.memory, p), q = (p + 1U) & 15U, after = (p + 2U) & 15U;
        control |= static_cast<uint16_t>(1U << p);
        uint16_t next;
        if (op == 0) return false;
        if (op < 8) next = static_cast<uint16_t>(1U << q);
        else if (op <= 10) next = static_cast<uint16_t>(1U << after);
        else {
            if (!(s.known >> q & 1U)) return false;
            control |= static_cast<uint16_t>(1U << q);
            const unsigned x = cell(s.memory, q);
            if (op <= 12) {
                written |= static_cast<uint16_t>(1U << x);
                next = static_cast<uint16_t>(1U << after);
            } else {
                next = static_cast<uint16_t>(1U << x);
                if (op != 13) next |= static_cast<uint16_t>(1U << after);
            }
        }
        if (written & control) return false;
        todo |= static_cast<uint16_t>(next & ~seen);
    }
    return true;
}

#ifndef TREE_SWITCH
#define TREE_SWITCH 8
#endif

#ifndef TREE_VERSIONS
#define TREE_VERSIONS 2
#endif

inline uint64_t nibble_mask(uint16_t cells) {
    uint64_t r = cells;
    r = (r | r << 24U) & 0x000000ff000000ffULL;
    r = (r | r << 12U) & 0x000f000f000f000fULL;
    r = (r | r << 6U) & 0x0303030303030303ULL;
    r = (r | r << 3U) & 0x1111111111111111ULL;
    return r * 15U;
}

// Runs a machine one straight-line block at a time. A block covers the register,
// jump, load and output instructions up to the next conditional jump or store.
// Its effect on the registers is r0' = a*r0 + b*r1 + c and r1' = d*r1 + e, mod 16.
class BlockRunner {
public:
    enum class End { halted, loops, undecided };

    // Stops at a halt, a proven loop, or just before reading an undecided cell.
    End run(Machine &m, uint64_t &output) {
        valid_ = 0;
        stale_ = 0xffff;
        for (auto &r : readers_) r = 0;
        Machine saved = m;
        uint64_t power = 1, distance = 0;
        ++run_;
        for (;;) {
            const unsigned at = m.pc;
            if (!(valid_ >> at & 1U)) select(m, at);
            // While memory is unchanged, the same block with the same registers is a repeat.
            uint64_t *seen = seen_[at];
            if (stale_ >> at & 1U) {
                seen[0] = seen[1] = seen[2] = seen[3] = 0;
                stale_ &= static_cast<uint16_t>(~(1U << at));
            }
            uint64_t &word = seen[m.r0 >> 2U];
            const uint64_t mark = 1ULL << ((m.r0 & 3U) * 16U + m.r1);
            if (word & mark) return End::loops;
            word |= mark;

            const Block &k = *current_[at];
            const unsigned r0 = (k.a * m.r0 + k.b * m.r1 + k.c) & 15U;
            const unsigned r1 = (k.d * m.r1 + k.e) & 15U;
            m.r0 = static_cast<uint8_t>(r0);
            m.r1 = static_cast<uint8_t>(r1);
            output += k.output;
            switch (k.kind) {
            case Kind::jump: m.pc = r0 == 0 ? k.zero : k.other; break;
            case Kind::store0:
            case Kind::store1: {
                const unsigned x = k.zero;
                const uint64_t v = k.kind == Kind::store0 ? r0 : r1;
                const uint64_t memory = (m.memory & ~(15ULL << (4U * x))) | v << (4U * x);
                m.pc = k.other;
                if (memory == m.memory && (m.known >> x & 1U)) break;
                m.memory = memory;
                m.known |= static_cast<uint16_t>(1U << x);
                valid_ &= static_cast<uint16_t>(~readers_[x]);
                readers_[x] = 0;
                stale_ = 0xffff;
                // A small table catches most repeats at once. Brent's method, over the
                // moments when memory changes, covers any the table has dropped.
                Moment &past = moments_[(m.memory ^ m.memory >> 29U ^ at * 7U ^ m.r0 * 5U ^ m.r1) * 0x9e3779b97f4a7c15ULL >> 58U];
                if (past.run == run_ && same(past.state, m)) return End::loops;
                past.state = m;
                past.run = run_;
                if (same(m, saved)) return End::loops;
                if (++distance == power) {
                    saved = m;
                    power *= 2;
                    distance = 0;
                }
                break;
            }
            case Kind::halt: return End::halted;
            case Kind::loop: return End::loops;
            case Kind::undecided: m.pc = k.other; return End::undecided;
            }
        }
    }

private:
    enum class Kind : uint8_t { jump, store0, store1, halt, loop, undecided };
    struct Block {
        uint8_t a, b, c, d, e, zero, other;
        Kind kind;
        uint32_t output;
        uint16_t reads;
        uint64_t mask, value;
    };

    struct Moment {
        Machine state;
        uint64_t run;
    };

    // Reuses an earlier version of this block if the cells it was built from match.
    void select(const Machine &m, unsigned at) {
        const Block *found = nullptr;
        for (Block &k : versions_[at])
            if (((m.memory ^ k.value) & k.mask) == 0 && (k.reads & ~m.known) == 0 && k.reads != 0) {
                found = &k;
                break;
            }
        if (found == nullptr) found = compile(m, at);
        current_[at] = found;
        valid_ |= static_cast<uint16_t>(1U << at);
        for (uint16_t r = found->reads; r != 0; r &= static_cast<uint16_t>(r - 1U))
            readers_[__builtin_ctz(r)] |= static_cast<uint16_t>(1U << at);
    }

    const Block *compile(const Machine &m, unsigned at) {
        unsigned a = 1, b = 0, c = 0, d = 1, e = 0, output = 0, p = at, zero = 0, other = 0;
        uint16_t reads = 0, visited = 0;
        Kind kind;
        for (;;) {
            if (visited >> p & 1U) { kind = Kind::loop; break; }
            visited |= static_cast<uint16_t>(1U << p);
            reads |= static_cast<uint16_t>(1U << p);
            const unsigned q = (p + 1U) & 15U, after = (p + 2U) & 15U;
            other = p;
            if (!(m.known >> p & 1U)) { kind = Kind::undecided; break; }
            const unsigned op = cell(m.memory, p);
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
                p = q;
                continue;
            }
            reads |= static_cast<uint16_t>(1U << q);
            if (!(m.known >> q & 1U)) { kind = Kind::undecided; break; }
            const unsigned x = cell(m.memory, q);
            if (op == 8) { output += x < 10 ? 1 : 2; p = after; continue; }
            if (op == 13) { p = x; continue; }
            if (op <= 10) {
                reads |= static_cast<uint16_t>(1U << x);
                if (!(m.known >> x & 1U)) { kind = Kind::undecided; break; }
                const unsigned v = cell(m.memory, x);
                if (op == 9) { a = b = 0; c = v; } else { d = 0; e = v; }
                p = after;
                continue;
            }
            if (op <= 12) { kind = op == 11 ? Kind::store0 : Kind::store1; zero = x; other = after; }
            else { kind = Kind::jump; zero = op == 14 ? x : after; other = op == 14 ? after : x; }
            break;
        }
        // A block that stops at an undecided cell is only right for this program.
        Block &k = kind == Kind::undecided ? partial_ : versions_[at][turn_++ % TREE_VERSIONS];
        const uint64_t mask = nibble_mask(reads);
        k = {static_cast<uint8_t>(a), static_cast<uint8_t>(b & 15U), static_cast<uint8_t>(c & 15U),
             static_cast<uint8_t>(d), static_cast<uint8_t>(e & 15U), static_cast<uint8_t>(zero),
             static_cast<uint8_t>(other), kind, output, reads, mask, m.memory & mask};
        return &k;
    }

    const Block *current_[16];
    Block versions_[16][TREE_VERSIONS] = {};
    Block partial_{};
    Moment moments_[64] = {};
    uint64_t run_ = 0;
    unsigned turn_ = 0;
    uint64_t seen_[16][4];
    uint16_t readers_[16];
    uint16_t valid_ = 0, stale_ = 0xffff;
};

struct Node {
    Machine now, saved; // saved: Brent's comparison point
    uint64_t initial;
    uint16_t decided;
    uint64_t output, power, distance;
};

// Everything reachable from one address, treating `fork` as already accounted for.
struct Reach {
    bool done = false, safe = false;
    uint16_t written = 0, control = 0;
};

inline Reach reach(const Machine &s, unsigned from, unsigned fork) {
    Reach r;
    r.done = true;
    uint16_t seen = static_cast<uint16_t>(1U << fork), todo = static_cast<uint16_t>(1U << from & ~seen);
    while (todo != 0) {
        const unsigned p = static_cast<unsigned>(__builtin_ctz(todo));
        todo &= static_cast<uint16_t>(todo - 1U);
        seen |= static_cast<uint16_t>(1U << p);
        if (!(s.known >> p & 1U)) return r;
        const unsigned op = cell(s.memory, p), q = (p + 1U) & 15U, after = (p + 2U) & 15U;
        r.control |= static_cast<uint16_t>(1U << p);
        uint16_t next;
        if (op == 0) return r;
        if (op < 8) next = static_cast<uint16_t>(1U << q);
        else if (op <= 10) next = static_cast<uint16_t>(1U << after);
        else {
            if (!(s.known >> q & 1U)) return r;
            r.control |= static_cast<uint16_t>(1U << q);
            const unsigned x = cell(s.memory, q);
            next = op == 13 ? 0 : static_cast<uint16_t>(1U << after);
            if (op <= 12) r.written |= static_cast<uint16_t>(1U << x);
            else next |= static_cast<uint16_t>(1U << x);
        }
        if (r.written & r.control) return r;
        todo |= static_cast<uint16_t>(next & ~seen);
    }
    r.safe = true;
    return r;
}

// The same proof as never_halts, for the children of one fork. They differ in a single
// cell, so what is reachable beyond the current instruction is worked out only once.
class ForkProof {
public:
    ForkProof(const Machine &parent, unsigned need) : s_(parent), need_(need) {}

    bool child_never_halts(unsigned v) {
        const unsigned p = s_.pc, q = (p + 1U) & 15U, after = (p + 2U) & 15U;
        const unsigned op = need_ == p ? v : cell(s_.memory, p);
        uint16_t written = 0, control = static_cast<uint16_t>(1U << p);
        if (op == 0) return false;
        if (op < 8) return covers(q, written, control);
        if (op <= 10) return covers(after, written, control);
        if (need_ != q && !(s_.known >> q & 1U)) return false;
        const unsigned x = need_ == q ? v : cell(s_.memory, q);
        control |= static_cast<uint16_t>(1U << q);
        if (op <= 12) written = static_cast<uint16_t>(1U << x);
        else if (!covers(x, written, control)) return false;
        return op == 13 || covers(after, written, control);
    }

private:
    bool covers(unsigned from, uint16_t &written, uint16_t &control) {
        Reach &r = from_[from];
        if (!r.done) r = reach(s_, from, s_.pc);
        written |= r.written;
        control |= r.control;
        return r.safe && (written & control) == 0;
    }

    const Machine &s_;
    unsigned need_;
    Reach from_[16];
};

inline void explore(Node s, Results &out) {
    for (;;) {
        Machine &h = s.now;
        const unsigned p = h.pc, q = (p + 1U) & 15U, after = (p + 2U) & 15U;
        unsigned need = 16;
        if (!(h.known >> p & 1U)) need = p;
        else {
            const unsigned op = cell(h.memory, p);
            if (op >= 8) {
                if (!(h.known >> q & 1U)) need = q;
                else if (op == 9 || op == 10) {
                    const unsigned x = cell(h.memory, q);
                    if (!(h.known >> x & 1U)) need = x;
                }
            }
        }
        if (need < 16) {
            const uint16_t bit = static_cast<uint16_t>(1U << need);
            const bool saved_known = s.saved.known & bit;
            // A value that is only printed or loaded cannot change where the program goes.
            const bool opcode = need == p;
            const unsigned current = opcode ? 0 : cell(h.memory, p);
            if (!opcode && current <= 10 && never_halts(h)) {
                out.family(s.initial, s.decided, false, 0);
                return;
            }
            ForkProof proof(h, need);
            for (uint64_t v = 0; v < 16; ++v) {
                const uint64_t placed = v << (4U * need);
                if (opcode && v == 0) {
                    out.family(s.initial, s.decided | bit, true, s.output);
                    continue;
                }
                if ((opcode || current > 10) && proof.child_never_halts(static_cast<unsigned>(v))) {
                    out.family(s.initial | placed, s.decided | bit, false, 0);
                    continue;
                }
                Node child = s;
                child.now.memory |= placed;
                child.now.known |= bit;
                child.initial |= placed;
                child.decided |= bit;
                if (!saved_known) {
                    child.saved.memory |= placed;
                    child.saved.known |= bit;
                }
                explore(child, out);
            }
            return;
        }
        const unsigned op = cell(h.memory, p), x = cell(h.memory, q);
        switch (op) {
        case 0: out.family(s.initial, s.decided, true, s.output); return;
        case 1: h.r0 = (h.r0 + h.r1) & 15U; h.pc = q; break;
        case 2: h.r0 = (h.r0 - h.r1) & 15U; h.pc = q; break;
        case 3: h.r0 = (h.r0 + 1U) & 15U; h.pc = q; break;
        case 4: h.r1 = (h.r1 + 1U) & 15U; h.pc = q; break;
        case 5: h.r0 = (h.r0 - 1U) & 15U; h.pc = q; break;
        case 6: h.r1 = (h.r1 - 1U) & 15U; h.pc = q; break;
        case 7: h.pc = q; break;
        case 8: s.output += x < 10 ? 1 : 2; h.pc = after; break;
        case 9: h.r0 = cell(h.memory, x); h.pc = after; break;
        case 10: h.r1 = cell(h.memory, x); h.pc = after; break;
        case 11:
        case 12: {
            const uint64_t v = op == 11 ? h.r0 : h.r1;
            h.memory = (h.memory & ~(15ULL << (4U * x))) | v << (4U * x);
            h.known |= static_cast<uint16_t>(1U << x);
            h.pc = after;
            break;
        }
        case 13: h.pc = x; break;
        case 14: h.pc = h.r0 == 0 ? x : after; break;
        default: h.pc = h.r0 != 0 ? x : after; break;
        }
        if (same(h, s.saved)) {
            out.family(s.initial, s.decided, false, 0);
            return;
        }
        if (++s.distance == s.power) {
            if (s.power >= 2 && never_halts(h)) {
                out.family(s.initial, s.decided, false, 0);
                return;
            }
            if (s.power >= TREE_SWITCH) {
                static thread_local BlockRunner runner;
                const BlockRunner::End end = runner.run(h, s.output);
                if (end != BlockRunner::End::undecided) {
                    out.family(s.initial, s.decided, end == BlockRunner::End::halted, s.output);
                    return;
                }
                s.saved = h;
                s.power = 1;
                s.distance = 0;
                continue;
            }
            s.saved = h;
            s.power *= 2;
            s.distance = 0;
        }
    }
}

// Searches every program whose first `fixed` cells match `first` (a candidate ID).
inline void search_block(uint64_t first, unsigned fixed, Results &out) {
    Node s{};
    s.decided = static_cast<uint16_t>((1U << fixed) - 1U);
    s.initial = reverse_nibbles(first) & (fixed == 16 ? ~0ULL : (1ULL << (4U * fixed)) - 1U);
    s.now = {s.initial, s.decided, 0, 0, 0};
    s.saved = s.now;
    s.power = 1;
    explore(s, out);
}

} // namespace tree

#endif

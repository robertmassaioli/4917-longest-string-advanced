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

struct Node {
    Machine now, saved; // saved: Brent's comparison point
    uint64_t initial;
    uint16_t decided;
    uint64_t output, power, distance;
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
            for (uint64_t v = 0; v < 16; ++v) {
                Node child = s;
                const uint64_t placed = v << (4U * need);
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

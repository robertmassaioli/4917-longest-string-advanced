#ifndef I4917_LANDMARK_PLAIN_SEARCH_HPP
#define I4917_LANDMARK_PLAIN_SEARCH_HPP

// One program at a time, with loop detection only where a loop has to pass: a step
// that does not move forward (a taken jump back, or a wrap past cell 15).

#include "machine_internal.hpp"

#include <cstdint>

namespace landmarks {

struct State {
    uint64_t memory;
    uint32_t place; // r0 << 8 | r1 << 4 | pc
};

struct Outcome {
    bool halted;
    uint64_t output, steps;
};

// One saved state, refreshed after 1, 2, 4, ... landmark visits (Brent's method).
class OneLandmark {
public:
    void start(uint64_t memory) { saved_ = {memory, 0}; power_ = 1; visits_ = 0; }
    bool repeats(uint64_t memory, uint32_t place) {
        if (saved_.memory == memory && saved_.place == place) return true;
        if (++visits_ == power_) {
            saved_ = {memory, place};
            power_ *= 2;
            visits_ = 0;
        }
        return false;
    }
private:
    State saved_;
    uint64_t power_, visits_;
};

// Up to N saved states, one per address, each refreshed on its own Brent schedule.
template <unsigned N> class LandmarkPerAddress {
public:
    void start(uint64_t) { count_ = 0; slots_[N].power = 0; slots_[N].visits = 0; }
    bool repeats(uint64_t memory, uint32_t place) {
        for (unsigned i = 0; i < count_; ++i) {
            Slot &s = slots_[i];
            if (((s.state.place ^ place) & 15U) != 0) continue;
            if (s.state.memory == memory && s.state.place == place) return true;
            if (++s.visits == s.power) {
                s.state = {memory, place};
                s.power *= 2;
                s.visits = 0;
            }
            return false;
        }
        // A loop that only passes addresses without a slot would be missed, so the
        // last slot is shared by them and refreshed the same way.
        if (count_ < N) slots_[count_++] = {{memory, place}, 1, 0};
        else return overflow(memory, place);
        return false;
    }
private:
    struct Slot { State state; uint64_t power, visits; };
    bool overflow(uint64_t memory, uint32_t place) {
        Slot &s = slots_[N];
        if (s.power != 0 && s.state.memory == memory && s.state.place == place) return true;
        if (++s.visits >= s.power) s = {{memory, place}, s.power == 0 ? 1 : s.power * 2, 0};
        return false;
    }
    Slot slots_[N + 1] = {};
    unsigned count_ = 0;
};

// A table of recent landmark states, with OneLandmark behind it for any it drops.
template <unsigned N> class LandmarkTable {
public:
    void start(uint64_t memory) {
        backup_.start(memory);
        if (++run_ == 0) {
            for (Entry &e : table_) e = {};
            run_ = 1;
        }
    }
    bool repeats(uint64_t memory, uint32_t place) {
        const uint64_t key = (memory ^ static_cast<uint64_t>(place) << 23U ^ memory >> 31U) * 0x9e3779b97f4a7c15ULL;
        Entry &e = table_[(key >> 40U) % N];
        if (e.memory == memory && e.place == place && e.run == run_) return true;
        e = {memory, place, run_};
        return backup_.repeats(memory, place);
    }
private:
    struct Entry { uint64_t memory; uint32_t place, run; };
    Entry table_[N] = {};
    uint32_t run_ = 0;
    OneLandmark backup_;
};

// EveryStep checks after each instruction instead, as today's search does. It is the
// control: any gain over it comes from the detection and not from this loop.
template <bool EveryStep = false, class Detector> Outcome run(uint64_t memory, Detector &detector) {
    uint64_t output = 0, steps = 0;
    unsigned r0 = 0, r1 = 0, pc = 0;
    detector.start(memory);
    for (;;) {
        const unsigned op = memory >> (4U * pc) & 15U, q = (pc + 1U) & 15U, after = (pc + 2U) & 15U;
        const unsigned x = memory >> (4U * q) & 15U;
        unsigned next = q;
        ++steps;
        switch (op) {
        case 0: return {true, output, steps};
        case 1: r0 = (r0 + r1) & 15U; break;
        case 2: r0 = (r0 - r1) & 15U; break;
        case 3: r0 = (r0 + 1U) & 15U; break;
        case 4: r1 = (r1 + 1U) & 15U; break;
        case 5: r0 = (r0 - 1U) & 15U; break;
        case 6: r1 = (r1 - 1U) & 15U; break;
        case 7: break;
        case 8: output += x < 10U ? 1U : 2U; next = after; break;
        case 9: r0 = memory >> (4U * x) & 15U; next = after; break;
        case 10: r1 = memory >> (4U * x) & 15U; next = after; break;
        case 11: memory = (memory & ~(15ULL << (4U * x))) | static_cast<uint64_t>(r0) << (4U * x); next = after; break;
        case 12: memory = (memory & ~(15ULL << (4U * x))) | static_cast<uint64_t>(r1) << (4U * x); next = after; break;
        case 13: next = x; break;
        case 14: next = r0 == 0 ? x : after; break;
        default: next = r0 != 0 ? x : after; break;
        }
        const bool landmark = EveryStep || next <= pc;
        pc = next;
        if (landmark && detector.repeats(memory, r0 << 8U | r1 << 4U | pc)) return {false, 0, steps};
    }
}

} // namespace landmarks

#endif

#include "4917/machine.h"

#include <array>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <vector>

namespace {
constexpr uint32_t kDefaultBudget = 100'000;
constexpr size_t kMaxCheckpointBytes = 32U * 1024U * 1024U;
constexpr char kMagic[] = "P18R";

bool number(const char *text, uint64_t &value) {
    if (text == nullptr || *text == '\0') return false;
    errno = 0;
    char *end = nullptr;
    const unsigned long long parsed = std::strtoull(text, &end, 10);
    if (errno != 0 || end == text || *end != '\0') return false;
    value = static_cast<uint64_t>(parsed);
    return true;
}

bool read_all(std::vector<uint8_t> &bytes) {
    std::array<uint8_t, 4096> buffer{};
    while (true) {
        const size_t count = std::fread(buffer.data(), 1, buffer.size(), stdin);
        if (count > kMaxCheckpointBytes - bytes.size()) return false;
        bytes.insert(bytes.end(), buffer.begin(), buffer.begin() + static_cast<std::ptrdiff_t>(count));
        if (count < buffer.size()) return std::feof(stdin) != 0 && std::ferror(stdin) == 0;
    }
}

void write_u32(uint32_t value) {
    const uint8_t bytes[4] = {
        static_cast<uint8_t>(value), static_cast<uint8_t>(value >> 8U),
        static_cast<uint8_t>(value >> 16U), static_cast<uint8_t>(value >> 24U),
    };
    std::fwrite(bytes, 1, sizeof(bytes), stdout);
}
}

int main(int argc, char **argv) {
    uint64_t length_arg = 0, id = 0;
    uint64_t budget_arg = kDefaultBudget;
    if ((argc != 3 && argc != 4) || !number(argv[1], length_arg) || !number(argv[2], id) ||
        (argc == 4 && !number(argv[3], budget_arg)) || budget_arg == 0 || budget_arg > UINT32_MAX ||
        length_arg < 1 || length_arg > 16 ||
        (length_arg < 16 && id >= (UINT64_C(1) << (4U * static_cast<unsigned>(length_arg))))) {
        std::fputs("usage: 4917-replay-worker LENGTH CANDIDATE_ID [INSTRUCTION_BUDGET]\n", stderr);
        return 2;
    }
    const size_t length = static_cast<size_t>(length_arg);
    std::array<uint8_t, I4917_MEMORY_SIZE> program{};
    for (size_t i = 0; i < length; ++i) {
        const unsigned shift = static_cast<unsigned>(4U * (length - 1U - i));
        program[i] = static_cast<uint8_t>((id >> shift) & 15U);
    }

    std::vector<uint8_t> checkpoint;
    if (!read_all(checkpoint)) return 1;
    i4917_resumable *evaluation = checkpoint.empty()
        ? i4917_resume_create(program.data(), length)
        : i4917_resume_checkpoint_restore(checkpoint.data(), checkpoint.size());
    if (evaluation == nullptr) {
        std::fputs("invalid or incompatible replay checkpoint\n", stderr);
        return 3;
    }

    uint32_t output[6]{};
    i4917_resume_advance_flat(evaluation, static_cast<uint32_t>(budget_arg), output);
    const uint32_t status = output[0];
    size_t checkpoint_size = 0;
    if (status == I4917_RESUME_PENDING) {
        checkpoint_size = i4917_resume_checkpoint_size(evaluation);
        if (checkpoint_size == 0 || checkpoint_size > kMaxCheckpointBytes) {
            i4917_resume_destroy(evaluation);
            std::fputs("replay checkpoint exceeds 32 MiB output limit; defer from trusted checkpoint\n", stderr);
            return 6;
        }
        checkpoint.resize(checkpoint_size);
        if (checkpoint_size == 0 || !i4917_resume_checkpoint_write(evaluation, checkpoint.data(), checkpoint.size())) {
            i4917_resume_destroy(evaluation);
            std::fputs("failed to serialize replay checkpoint\n", stderr);
            return 4;
        }
    }

    std::fwrite(kMagic, 1, sizeof(kMagic) - 1, stdout);
    write_u32(1); // envelope version
    write_u32(status);
    write_u32(output[1]); // exact total steps, low word
    write_u32(output[2]); // exact total steps, high word
    write_u32(output[3]); // exact output score, low word
    write_u32(output[4]); // exact output score, high word
    write_u32(static_cast<uint32_t>(checkpoint_size));
    if (checkpoint_size != 0) std::fwrite(checkpoint.data(), 1, checkpoint_size, stdout);
    const bool wrote_all = std::fflush(stdout) == 0 && !std::ferror(stdout);
    i4917_resume_destroy(evaluation);
    return wrote_all ? 0 : 5;
}

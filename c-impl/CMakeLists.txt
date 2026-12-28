cmake_minimum_required(VERSION 3.20)
project(4917_cpp VERSION 1.0.0 LANGUAGES CXX)

option(I4917_BUILD_TESTS "Build CTest unit/property tests" ON)
option(I4917_BUILD_CLI "Build the native command-line executable" ON)
option(I4917_BUILD_NATIVE_METAL_BACKEND "Build the incremental Metal assigned-range library" OFF)
option(I4917_BUILD_BENCHMARKS "Build standalone C benchmark suite" OFF)
option(I4917_BUILD_GOOGLE_BENCHMARKS "Build optional Google Benchmark comparison suite" OFF)
option(I4917_FETCH_CLI11 "Fetch CLI11 when no installed package is found" ON)
option(I4917_ENABLE_SANITIZERS "Enable AddressSanitizer and UBSan" OFF)
option(I4917_ENABLE_HASKELL_DIFFERENTIAL "Register Haskell differential tests when Stack is available" OFF)

if(I4917_BUILD_TESTS OR I4917_BUILD_BENCHMARKS OR I4917_BUILD_CLI)
  enable_language(C)
endif()

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(EMSCRIPTEN)
  set(I4917_BUILD_CLI OFF CACHE BOOL "CLI11 is excluded from browser builds" FORCE)
  set(I4917_BUILD_TESTS OFF CACHE BOOL "Native tests are excluded from browser builds" FORCE)
elseif(I4917_BUILD_CLI)
  find_package(CLI11 2.7.2 CONFIG QUIET)
  if(NOT TARGET CLI11::CLI11)
    if(NOT I4917_FETCH_CLI11 AND NOT FETCHCONTENT_SOURCE_DIR_CLI11)
      message(FATAL_ERROR
        "CLI11 2.7.2 or newer was not found. Install it with your system "
        "package manager, provide FETCHCONTENT_SOURCE_DIR_CLI11, or enable "
        "I4917_FETCH_CLI11.")
    endif()
    include(FetchContent)
    FetchContent_Declare(CLI11
      URL https://github.com/CLIUtils/CLI11/archive/refs/tags/v2.7.2.tar.gz
      URL_HASH SHA256=46eef3101da70852ec7af026e09d485ccee81813331c8c6052d39344443b83da
      DOWNLOAD_EXTRACT_TIMESTAMP TRUE)
    FetchContent_MakeAvailable(CLI11)
  endif()
endif()

add_library(4917_core src/machine.cpp src/range_search.cpp)
target_include_directories(4917_core PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
target_compile_features(4917_core PUBLIC cxx_std_17)
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
  target_compile_options(4917_core PRIVATE -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
endif()

if(I4917_BUILD_CLI)
  add_executable(4917-cpp src/main.cpp)
  target_link_libraries(4917-cpp PRIVATE 4917_core CLI11::CLI11)
  add_executable(4917-backtracking-search src/backtracking_search.c)
  target_link_libraries(4917-backtracking-search PRIVATE 4917_core)
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
    target_compile_options(4917-backtracking-search PRIVATE -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
  endif()
  add_executable(4917-replay-worker src/replay_worker.cpp)
  target_link_libraries(4917-replay-worker PRIVATE 4917_core)
endif()

if(EMSCRIPTEN)
  # The same module for browsers and for Node, which the server and tests use.
  set(I4917_WASM_EXPORTS
    malloc free
    i4917_resume_create i4917_resume_advance_flat i4917_resume_checkpoint_size
    i4917_resume_checkpoint_write i4917_resume_checkpoint_restore i4917_resume_destroy
    i4917_range_create i4917_range_advance i4917_range_progress i4917_range_winners
    i4917_range_destroy
    i4917_evaluate_candidate_with_accesses i4917_candidate_cell_choices i4917_step_flat)
  list(TRANSFORM I4917_WASM_EXPORTS PREPEND "'_")
  list(TRANSFORM I4917_WASM_EXPORTS APPEND "'")
  list(JOIN I4917_WASM_EXPORTS "," I4917_WASM_EXPORTS)

  function(add_wasm_module target environment output_directory)
    add_executable(${target} src/machine.cpp src/range_search.cpp)
    target_include_directories(${target} PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/include)
    target_compile_features(${target} PRIVATE cxx_std_17)
    # Lets the search loop inline the evaluator, which lives in the other file.
    target_compile_options(${target} PRIVATE -flto)
    target_link_options(${target} PRIVATE -flto
      "-sMODULARIZE=1" "-sEXPORT_ES6=1" "-sENVIRONMENT=${environment}"
      "-sALLOW_MEMORY_GROWTH=1" "-sFILESYSTEM=0" "-sNO_EXIT_RUNTIME=1"
      "-sEXPORTED_RUNTIME_METHODS=['HEAPU8']"
      "-sEXPORTED_FUNCTIONS=[${I4917_WASM_EXPORTS}]"
      "--no-entry")
    set_target_properties(${target} PROPERTIES
      RUNTIME_OUTPUT_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}/../web/${output_directory}/wasm
      OUTPUT_NAME machine SUFFIX .js)
  endfunction()

  add_wasm_module(i4917-wasm worker browser)
  add_wasm_module(i4917-wasm-node node local)
endif()

# Apple GPU search backend. It runs bounded batches on Metal and sends every
# candidate that did not halt within the batch budget to the exact CPU runner.
if(APPLE AND (I4917_BUILD_CLI OR I4917_BUILD_NATIVE_METAL_BACKEND))
  enable_language(OBJCXX)
  if(I4917_BUILD_CLI)
    add_executable(4917-metal-search src/metal_search.mm)
    target_link_libraries(4917-metal-search PRIVATE 4917_core
      "-framework Foundation" "-framework Metal")
    target_compile_features(4917-metal-search PRIVATE cxx_std_17)
    set_target_properties(4917-metal-search PROPERTIES
      OBJCXX_STANDARD 17 OBJCXX_STANDARD_REQUIRED YES)
    if(CMAKE_OBJCXX_COMPILER_ID MATCHES "Clang")
      target_compile_options(4917-metal-search PRIVATE -Wall -Wextra -Wpedantic)
    endif()
  endif()
  if(I4917_BUILD_NATIVE_METAL_BACKEND)
    add_library(4917-metal-backend STATIC src/metal_search.mm src/metal_neighbour_search.mm)
    target_include_directories(4917-metal-backend PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/include)
    target_link_libraries(4917-metal-backend PUBLIC 4917_core
      "-framework Foundation" "-framework Metal")
    target_compile_definitions(4917-metal-backend PRIVATE I4917_METAL_BACKEND_LIBRARY)
    target_compile_features(4917-metal-backend PRIVATE cxx_std_17)
    set_target_properties(4917-metal-backend PROPERTIES
      OBJCXX_STANDARD 17 OBJCXX_STANDARD_REQUIRED YES)
    if(CMAKE_OBJCXX_COMPILER_ID MATCHES "Clang")
      target_compile_options(4917-metal-backend PRIVATE -Wall -Wextra -Wpedantic)
    endif()
  endif()
endif()

if(I4917_BUILD_TESTS)
  enable_testing()
  # The C test consumer exercises the stable C ABI exported by the C++ core.
  add_executable(4917-tests tests/test_machine.c)
  target_link_libraries(4917-tests PRIVATE 4917_core)
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
    target_compile_options(4917-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME machine-properties COMMAND 4917-tests)
  add_executable(4917-search-aggregate-tests tests/test_search_aggregate.cpp)
  target_include_directories(4917-search-aggregate-tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
  target_link_libraries(4917-search-aggregate-tests PRIVATE 4917_core)
  add_test(NAME search-aggregate-equivalence COMMAND 4917-search-aggregate-tests)
  add_executable(4917-cell-choice-tests tests/test_cell_choices.cpp)
  target_include_directories(4917-cell-choice-tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
  target_link_libraries(4917-cell-choice-tests PRIVATE 4917_core)
  add_test(NAME cell-choice-equivalence COMMAND 4917-cell-choice-tests)
  add_executable(4917-range-search-tests tests/test_range_search.cpp)
  if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
    # Release builds define NDEBUG, which would turn every check into nothing.
    foreach(target 4917-search-aggregate-tests 4917-cell-choice-tests 4917-range-search-tests)
      target_compile_options(${target} PRIVATE -UNDEBUG)
    endforeach()
  endif()
  target_link_libraries(4917-range-search-tests PRIVATE 4917_core)
  add_test(NAME assigned-range-search COMMAND 4917-range-search-tests)
  if(I4917_BUILD_CLI)
    add_test(NAME cli-run-json COMMAND 4917-cpp run --program 3,8,15,0 --max-steps 8 --json)
    set_tests_properties(cli-run-json PROPERTIES PASS_REGULAR_EXPRESSION "4917-run-v1.*halted")
    add_test(NAME cli-rejects-invalid-nibble COMMAND 4917-cpp run --program 0,16 --json)
    set_tests_properties(cli-rejects-invalid-nibble PROPERTIES WILL_FAIL TRUE)
  endif()
  find_package(Python3 COMPONENTS Interpreter QUIET)
  if(Python3_Interpreter_FOUND)
    if(I4917_BUILD_CLI)
      add_test(NAME cli-contract COMMAND ${Python3_EXECUTABLE}
        ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_cli.py --binary $<TARGET_FILE:4917-cpp>)
      add_test(NAME generalized-search-equivalence COMMAND ${Python3_EXECUTABLE}
        ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_generalized_search.py
        --binary $<TARGET_FILE:4917-cpp>)
    endif()
    if(APPLE AND I4917_BUILD_CLI)
      add_test(NAME metal-search-differential COMMAND ${Python3_EXECUTABLE}
        ${CMAKE_CURRENT_SOURCE_DIR}/tests/test_metal_search.py
        --metal $<TARGET_FILE:4917-metal-search> --cpu $<TARGET_FILE:4917-cpp>)
    endif()
  endif()
  if(I4917_ENABLE_HASKELL_DIFFERENTIAL AND Python3_Interpreter_FOUND)
    find_program(STACK_EXECUTABLE stack)
    if(STACK_EXECUTABLE)
      add_test(NAME haskell-differential COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/differential.py
        --c $<TARGET_FILE:4917-cpp> --stack ${STACK_EXECUTABLE} --haskell-dir ${CMAKE_CURRENT_SOURCE_DIR}/../haskell-impl)
    endif()
  endif()
endif()

if(I4917_BUILD_BENCHMARKS)
  add_executable(4917-bench benchmarks/bench.c)
  target_link_libraries(4917-bench PRIVATE 4917_core)
  if(CMAKE_C_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
    target_compile_options(4917-bench PRIVATE -O3 -Wall -Wextra -Wpedantic)
  endif()
  # Compares the assigned-range search with running every program on its own.
  add_executable(4917-range-search-check benchmarks/range_search_check.cpp)
  target_include_directories(4917-range-search-check PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}/src)
  target_link_libraries(4917-range-search-check PRIVATE 4917_core)
endif()

if(I4917_BUILD_GOOGLE_BENCHMARKS)
  find_package(benchmark 1.9.1 CONFIG REQUIRED)
  add_executable(4917-google-bench benchmarks/google_bench.cpp)
  target_link_libraries(4917-google-bench PRIVATE 4917_core benchmark::benchmark)
  target_compile_definitions(4917-google-bench PRIVATE
    I4917_BENCH_BUILD_TYPE="${CMAKE_BUILD_TYPE}"
    I4917_BENCH_FRAMEWORK_VERSION="${benchmark_VERSION}"
    I4917_BENCH_C_COMPILER="${CMAKE_C_COMPILER_ID} ${CMAKE_C_COMPILER_VERSION}"
    I4917_BENCH_C_FLAGS="${CMAKE_C_FLAGS} ${CMAKE_C_FLAGS_RELEASE}"
    I4917_BENCH_CXX_COMPILER="${CMAKE_CXX_COMPILER_ID} ${CMAKE_CXX_COMPILER_VERSION}"
    I4917_BENCH_CXX_FLAGS="${CMAKE_CXX_FLAGS} ${CMAKE_CXX_FLAGS_RELEASE} -O3")
  execute_process(
    COMMAND git rev-parse --short HEAD
    WORKING_DIRECTORY ${CMAKE_CURRENT_SOURCE_DIR}
    OUTPUT_VARIABLE I4917_SOURCE_REVISION
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET)
  if(NOT I4917_SOURCE_REVISION)
    set(I4917_SOURCE_REVISION "unknown")
  endif()
  target_compile_definitions(4917-google-bench PRIVATE
    I4917_SOURCE_REVISION="${I4917_SOURCE_REVISION}")
  if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
    target_compile_options(4917-google-bench PRIVATE -O3 -Wall -Wextra -Wpedantic)
  endif()
endif()

if(I4917_ENABLE_SANITIZERS AND CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang|AppleClang")
  foreach(target 4917_core 4917-cpp 4917-replay-worker 4917-metal-search 4917-tests
                 4917-search-aggregate-tests 4917-range-search-tests 4917-cell-choice-tests 4917-bench 4917-google-bench)
    if(TARGET ${target})
      target_compile_options(${target} PRIVATE -fsanitize=address,undefined -fno-omit-frame-pointer)
      if(NOT target STREQUAL "4917_core")
        target_link_options(${target} PRIVATE -fsanitize=address,undefined)
      endif()
    endif()
  endforeach()
endif()

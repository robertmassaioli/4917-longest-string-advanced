cmake_minimum_required(VERSION 3.24)
project(4917_native_client VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
option(I4917_BUILD_GUI "Build the Qt desktop interface" ON)
set(I4917_SEMANTICS_REVISION "canonical-4917-v1" CACHE STRING "Evaluator semantics revision embedded in this client build")
find_package(Qt6 6.4 REQUIRED COMPONENTS Core Network)
if(I4917_BUILD_GUI)
  find_package(Qt6 6.4 REQUIRED COMPONENTS Gui Widgets Svg)
endif()
find_package(Protobuf REQUIRED)
find_package(absl CONFIG QUIET)
find_package(SQLite3 REQUIRED)
if(NOT TARGET SQLite3::SQLite3) # CMake before 4.3 only provides the older name.
  add_library(SQLite3::SQLite3 ALIAS SQLite::SQLite3)
endif()

set(PROTO_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../shared/proto/longest_string/v1")
set(RUNS_PROTO "${PROTO_ROOT}/runs.proto")
set(TRANSPORT_PROTO "${PROTO_ROOT}/transport.proto")
protobuf_generate_cpp(NATIVE_PROTO_SOURCES NATIVE_PROTO_HEADERS "${TRANSPORT_PROTO}" "${RUNS_PROTO}")

set(I4917_BUILD_TESTS OFF CACHE BOOL "Disable nested C core tests" FORCE)
set(I4917_BUILD_CLI OFF CACHE BOOL "Disable nested C core CLI" FORCE)
set(I4917_BUILD_BENCHMARKS OFF CACHE BOOL "Disable nested C core benchmarks" FORCE)
set(I4917_BUILD_GOOGLE_BENCHMARKS OFF CACHE BOOL "Disable nested Google Benchmark" FORCE)
set(I4917_FETCH_CLI11 OFF CACHE BOOL "Disable nested CLI11 dependency" FORCE)
if(APPLE)
  set(I4917_BUILD_NATIVE_METAL_BACKEND ON CACHE BOOL "Build Metal assigned-range backend" FORCE)
endif()
add_subdirectory("${CMAKE_CURRENT_SOURCE_DIR}/../c-impl" "${CMAKE_CURRENT_BINARY_DIR}/c-impl" EXCLUDE_FROM_ALL)

add_library(4917-native-core
  include/4917-client/device-authorization.hpp
  include/4917-client/native-auth-session.hpp
  include/4917-client/campaign-api.hpp
  include/4917-client/coordinator.hpp
  include/4917-client/agent-ipc.hpp
  include/4917-client/solver-backend.hpp
  include/4917-client/system-power.hpp
  src/credential-store.cpp
  src/device-authorization.cpp
  src/native-auth-session.cpp
  src/campaign-api.cpp
  src/coordinator.cpp
  src/solver-backend.cpp
  src/system-power.cpp
  src/agent-ipc.cpp
  ${NATIVE_PROTO_SOURCES}
  ${NATIVE_PROTO_HEADERS})
target_include_directories(4917-native-core PUBLIC include "${CMAKE_CURRENT_BINARY_DIR}" "${PROTO_ROOT}/../..")
target_link_libraries(4917-native-core PUBLIC 4917_core Qt6::Core Qt6::Network protobuf::libprotobuf SQLite3::SQLite3)
if(TARGET 4917-metal-backend)
  target_link_libraries(4917-native-core PUBLIC 4917-metal-backend)
  target_compile_definitions(4917-native-core PUBLIC I4917_HAS_METAL_BACKEND=1)
endif()
if(TARGET absl::absl_log)
  target_link_libraries(4917-native-core PUBLIC absl::absl_log absl::log_internal_check_op)
endif()
target_compile_definitions(4917-native-core PUBLIC I4917_SEMANTICS_REVISION="${I4917_SEMANTICS_REVISION}")
target_compile_definitions(4917-native-core PRIVATE QT_NO_CAST_FROM_ASCII QT_NO_CAST_TO_ASCII)
if(WIN32)
  target_link_libraries(4917-native-core PRIVATE Advapi32)
elseif(APPLE)
  target_link_libraries(4917-native-core PRIVATE "-framework IOKit" "-framework CoreFoundation")
endif()
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
  target_compile_options(4917-native-core PRIVATE -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
endif()

add_executable(4917-agent src/cli-main.cpp)
target_link_libraries(4917-agent PRIVATE 4917-native-core)
if(I4917_BUILD_GUI)
  add_executable(4917-desktop src/gui-main.cpp)
  target_link_libraries(4917-desktop PRIVATE 4917-native-core Qt6::Gui Qt6::Widgets Qt6::Svg)
  qt_add_resources(4917-desktop native_app_brand
    PREFIX "/brand"
    BASE "${CMAKE_CURRENT_SOURCE_DIR}/../web/browser/app/public"
    FILES "${CMAKE_CURRENT_SOURCE_DIR}/../web/browser/app/public/brand-mark.svg")
  if(APPLE)
    set(native_app_icon "${CMAKE_CURRENT_SOURCE_DIR}/resources/brand-mark.icns")
    set_source_files_properties("${native_app_icon}" PROPERTIES MACOSX_PACKAGE_LOCATION Resources)
    target_sources(4917-desktop PRIVATE "${native_app_icon}")
    set_target_properties(4917-desktop PROPERTIES
      MACOSX_BUNDLE TRUE
      MACOSX_BUNDLE_ICON_FILE "brand-mark.icns"
      MACOSX_BUNDLE_GUI_IDENTIFIER "uk.rmdev.4917.desktop"
      MACOSX_BUNDLE_BUNDLE_NAME "4917 Volunteer Search"
      MACOSX_BUNDLE_SHORT_VERSION_STRING "${PROJECT_VERSION}"
      MACOSX_BUNDLE_BUNDLE_VERSION "${PROJECT_VERSION}")
  endif()
endif()

include(GNUInstallDirs)
install(TARGETS 4917-agent RUNTIME DESTINATION "${CMAKE_INSTALL_BINDIR}")
if(I4917_BUILD_GUI)
  if(APPLE)
    install(TARGETS 4917-desktop BUNDLE DESTINATION ".")
  else()
    install(TARGETS 4917-desktop RUNTIME DESTINATION "${CMAKE_INSTALL_BINDIR}")
  endif()
endif()
install(FILES README.md DESTINATION "${CMAKE_INSTALL_DOCDIR}" RENAME native-client-README.md)

include(CTest)
if(BUILD_TESTING)
  add_executable(4917-native-client-tests tests/test-credential-store.cpp)
  target_link_libraries(4917-native-client-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-client-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-credential-store COMMAND 4917-native-client-tests)
  add_executable(4917-native-api-tests tests/test-campaign-api.cpp)
  target_link_libraries(4917-native-api-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-api-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-campaign-api COMMAND 4917-native-api-tests)
  add_executable(4917-native-fixture-tests tests/test-shared-result-fixtures.cpp)
  target_link_libraries(4917-native-fixture-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-fixture-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-shared-result-fixtures COMMAND 4917-native-fixture-tests
    "${CMAKE_CURRENT_SOURCE_DIR}/../shared/fixtures/assigned-range-canonical-v3.json")
  add_executable(4917-native-lifecycle-tests tests/test-coordinator-lifecycle.cpp)
  target_link_libraries(4917-native-lifecycle-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-lifecycle-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-coordinator-lifecycle COMMAND 4917-native-lifecycle-tests)
  add_test(NAME native-coordinator-expired-lease COMMAND 4917-native-lifecycle-tests expired-lease)
  add_test(NAME native-coordinator-permanent-rejection COMMAND 4917-native-lifecycle-tests reject-result)
  add_executable(4917-native-recovery-tests tests/test-coordinator-recovery.cpp)
  target_link_libraries(4917-native-recovery-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-recovery-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-coordinator-recovery COMMAND 4917-native-recovery-tests)
  if(TARGET 4917-metal-backend)
    add_executable(4917-native-metal-tests tests/test-metal-range-backend.cpp)
    target_link_libraries(4917-native-metal-tests PRIVATE 4917-native-core)
    if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
      target_compile_options(4917-native-metal-tests PRIVATE -UNDEBUG)
    endif()
    add_test(NAME native-metal-range-conformance COMMAND 4917-native-metal-tests)
    set_tests_properties(native-metal-range-conformance PROPERTIES SKIP_RETURN_CODE 77)
  endif()
endif()

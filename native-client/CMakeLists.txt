cmake_minimum_required(VERSION 3.24)
project(4917_native_client VERSION 0.1.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
option(I4917_BUILD_GUI "Build the Qt desktop interface" ON)
find_package(Qt6 6.4 REQUIRED COMPONENTS Core Network)
if(I4917_BUILD_GUI)
  find_package(Qt6 6.4 REQUIRED COMPONENTS Gui Widgets)
endif()
find_package(Protobuf REQUIRED)

set(RUNS_PROTO "${CMAKE_CURRENT_SOURCE_DIR}/../shared/proto/longest_string/v1/runs.proto")
protobuf_generate_cpp(RUNS_PROTO_SOURCES RUNS_PROTO_HEADERS "${RUNS_PROTO}")

add_library(4917-native-core
  include/4917-client/device-authorization.hpp
  include/4917-client/native-auth-session.hpp
  src/credential-store.cpp
  src/device-authorization.cpp
  src/native-auth-session.cpp
  ${RUNS_PROTO_SOURCES}
  ${RUNS_PROTO_HEADERS})
target_include_directories(4917-native-core PUBLIC include "${CMAKE_CURRENT_BINARY_DIR}")
target_link_libraries(4917-native-core PUBLIC Qt6::Core Qt6::Network protobuf::libprotobuf)
target_compile_definitions(4917-native-core PRIVATE QT_NO_CAST_FROM_ASCII QT_NO_CAST_TO_ASCII)
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
  target_compile_options(4917-native-core PRIVATE -Wall -Wextra -Wpedantic -Wconversion -Wshadow)
endif()

add_executable(4917-agent src/cli-main.cpp)
target_link_libraries(4917-agent PRIVATE 4917-native-core)
if(I4917_BUILD_GUI)
  add_executable(4917-desktop src/gui-main.cpp)
  target_link_libraries(4917-desktop PRIVATE 4917-native-core Qt6::Gui Qt6::Widgets)
endif()

include(CTest)
if(BUILD_TESTING)
  add_executable(4917-native-client-tests tests/test-credential-store.cpp)
  target_link_libraries(4917-native-client-tests PRIVATE 4917-native-core)
  if(CMAKE_CXX_COMPILER_ID MATCHES "Clang|GNU|AppleClang")
    target_compile_options(4917-native-client-tests PRIVATE -UNDEBUG)
  endif()
  add_test(NAME native-credential-store COMMAND 4917-native-client-tests)
endif()

# Builds the pinned compression libraries for PostgreSQL's private SDK on every target.
cmake_minimum_required(VERSION 3.16)
project(portable_compression LANGUAGES C)

set(CMAKE_INSTALL_LIBDIR lib)
set(ZLIB_BUILD_TESTING OFF CACHE BOOL "")
set(ZLIB_BUILD_STATIC OFF CACHE BOOL "")
add_subdirectory("${SOURCE_ROOT}/zlib" zlib)

# Upstream bundled mode builds a static library and omits the SDK installation.
set(LZ4_BUNDLED_MODE OFF)
set(BUILD_SHARED_LIBS ON CACHE BOOL "")
set(BUILD_STATIC_LIBS OFF CACHE BOOL "")
set(LZ4_BUILD_CLI OFF CACHE BOOL "")
set(LZ4_SHARED_MULTITHREAD OFF CACHE BOOL "")
add_subdirectory("${SOURCE_ROOT}/lz4/build/cmake" lz4)

# The license review covers the BSD-2-Clause library in lib/. Upstream's GPL command-line tool lives in
# programs/, and only upstream's build files keep it out of the shared library. Source updates are accepted
# without reading those build files, so fail the build if the library compiles or links anything else.
get_filename_component(lz4_lib "${SOURCE_ROOT}/lz4/lib" ABSOLUTE)
get_target_property(lz4_dir lz4_shared SOURCE_DIR)
get_target_property(lz4_sources lz4_shared SOURCES)
# The license term scan reads text, so an object file or archive in lib/ would pass it unnoticed.
foreach(source IN LISTS lz4_sources)
  get_filename_component(path "${source}" ABSOLUTE BASE_DIR "${lz4_dir}")
  get_filename_component(parent "${path}" DIRECTORY)
  if(source MATCHES "^\\$<" OR NOT parent STREQUAL lz4_lib OR NOT path MATCHES "\\.[ch]$")
    message(FATAL_ERROR "lz4_shared compiles ${source}, which is outside the reviewed library sources")
  endif()
endforeach()
# Only the multithreaded build, which is disabled above, links anything. A library given by path
# or through linker options could still bring in the command-line tool's code.
foreach(property IN ITEMS LINK_LIBRARIES LINK_OPTIONS LINK_FLAGS)
  get_target_property(value lz4_shared ${property})
  if(value)
    message(FATAL_ERROR "lz4_shared sets ${property} to ${value}, which the license review does not cover")
  endif()
endforeach()

if(MINGW)
  # Retain the Windows loader name used by the native artifact format.
  set_target_properties(lz4_shared PROPERTIES PREFIX "")
endif()

if(UNIX)
  # Ship one regular file under each loader name. Only the SDK needs the unversioned linker alias.
  foreach(library IN ITEMS zlib lz4_shared)
    get_target_property(abi ${library} SOVERSION)
    set_target_properties(${library} PROPERTIES VERSION "${abi}"
      INSTALL_NAME_DIR "${CMAKE_INSTALL_PREFIX}/lib")
  endforeach()
endif()

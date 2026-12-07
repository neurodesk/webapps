cmake_minimum_required(VERSION 3.16)
project(NeurodeskNiftyReg LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 11)

set(NIFTYREG_SOURCE_DIR "" CACHE PATH "Pinned NiftyReg source checkout")
if(NOT EXISTS "${NIFTYREG_SOURCE_DIR}/reg-apps/reg_aladin.cpp")
  message(FATAL_ERROR "Set NIFTYREG_SOURCE_DIR to the pinned NiftyReg source checkout")
endif()

set(NR_VERSION_MAJOR 1)
set(NR_VERSION_MINOR 5)
file(STRINGS "${NIFTYREG_SOURCE_DIR}/niftyreg_build_version.txt" NR_VERSION_BUILD)
set(NR_VERSION "${NR_VERSION_MAJOR}.${NR_VERSION_MINOR}.${NR_VERSION_BUILD}")
add_definitions(-DNR_VERSION="${NR_VERSION}")
add_definitions(-DNR_THROW_EXCEP)

set(BUILD_ALL_DEP ON CACHE BOOL "" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)
set(BUILD_TESTING OFF CACHE BOOL "" FORCE)
set(USE_CUDA OFF CACHE BOOL "" FORCE)
set(USE_OPENCL OFF CACHE BOOL "" FORCE)
set(USE_OPENMP OFF CACHE BOOL "" FORCE)
set(USE_SSE OFF CACHE BOOL "" FORCE)
set(USE_NRRD OFF CACHE BOOL "" FORCE)
set(USE_THROW_EXCEP ON CACHE BOOL "" FORCE)
set(NIFTYREG_LIBRARY_TYPE STATIC)

# Unpack bundled Eigen 3.3.3 from NiftyReg third-party archive.
file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/third-party")
if(NOT EXISTS "${CMAKE_BINARY_DIR}/third-party/eigen3")
  execute_process(
    COMMAND ${CMAKE_COMMAND} -E tar x "${NIFTYREG_SOURCE_DIR}/third-party/eigen_3.3.3.tar.gz"
    WORKING_DIRECTORY "${CMAKE_BINARY_DIR}/third-party"
  )
  execute_process(
    COMMAND ${CMAKE_COMMAND} -E rename
      "${CMAKE_BINARY_DIR}/third-party/eigen-eigen-67e894c6cd8f"
      "${CMAKE_BINARY_DIR}/third-party/eigen3"
  )
  # Eigen 3.3.3 typo rejected by modern Clang (fixed upstream in Eigen 3.3.9):
  # Transpose<TranspositionsBase<...>> has no member derived().
  set(_eigen_transp "${CMAKE_BINARY_DIR}/third-party/eigen3/Eigen/src/Core/Transpositions.h")
  file(READ "${_eigen_transp}" _eigen_transp_text)
  string(REPLACE "matrix.derived(), trt.derived()" "matrix.derived(), trt" _eigen_transp_text "${_eigen_transp_text}")
  file(WRITE "${_eigen_transp}" "${_eigen_transp_text}")
endif()

set(PNG_INCLUDE_DIR "${NIFTYREG_SOURCE_DIR}/reg-io/png/lpng1510")
set(PNG_LIBRARY png)
set(BUILD_INTERNAL_PNG true)

# _reg_aladin.h defines an uncalled inline method returning nonexistent `this->InputTransform`,
# rejected by modern Clang two-phase name lookup. Shadow _reg_aladin.h and its sibling
# _reg_aladin_sym.h (which includes "_reg_aladin.h" relative to its own directory) in the build tree.
file(MAKE_DIRECTORY "${CMAKE_BINARY_DIR}/patched")
file(READ "${NIFTYREG_SOURCE_DIR}/reg-lib/_reg_aladin.h" _aladin_h_text)
string(REPLACE "return this->InputTransform;" "return NULL;" _aladin_h_text "${_aladin_h_text}")
file(WRITE "${CMAKE_BINARY_DIR}/patched/_reg_aladin.h" "${_aladin_h_text}")
configure_file("${NIFTYREG_SOURCE_DIR}/reg-lib/_reg_aladin_sym.h" "${CMAKE_BINARY_DIR}/patched/_reg_aladin_sym.h" COPYONLY)

include_directories(BEFORE "${CMAKE_BINARY_DIR}/patched")
include_directories(
  "${NIFTYREG_SOURCE_DIR}/reg-io/zlib"
  "${NIFTYREG_SOURCE_DIR}/reg-io/png"
  "${PNG_INCLUDE_DIR}"
  "${NIFTYREG_SOURCE_DIR}/reg-lib"
  "${NIFTYREG_SOURCE_DIR}/reg-lib/cpu"
  "${NIFTYREG_SOURCE_DIR}/reg-io"
  "${NIFTYREG_SOURCE_DIR}/reg-io/nifti"
  "${NIFTYREG_SOURCE_DIR}/third-party"
  "${CMAKE_BINARY_DIR}/third-party/eigen3"
  "${CMAKE_BINARY_DIR}"
  "${NIFTYREG_SOURCE_DIR}/reg-apps"
)

add_subdirectory("${NIFTYREG_SOURCE_DIR}/reg-io" "${CMAKE_BINARY_DIR}/reg-io")
add_subdirectory("${NIFTYREG_SOURCE_DIR}/reg-lib" "${CMAKE_BINARY_DIR}/reg-lib")

configure_file("${NIFTYREG_SOURCE_DIR}/reg-apps/reg_aladin.h.in" "${CMAKE_BINARY_DIR}/reg_aladin.h" @ONLY)
configure_file("${NIFTYREG_SOURCE_DIR}/reg-apps/reg_resample.h.in" "${CMAKE_BINARY_DIR}/reg_resample.h" @ONLY)
configure_file("${NIFTYREG_SOURCE_DIR}/reg-apps/reg_f3d.h.in" "${CMAKE_BINARY_DIR}/reg_f3d.h" @ONLY)

add_executable(niftyreg
  src/main.cxx
  src/reg_aladin_unit.cxx
  src/reg_resample_unit.cxx
  src/reg_f3d_unit.cxx
)
target_link_libraries(niftyreg PRIVATE _reg_aladin _reg_f3d _reg_resampling _reg_localTrans _reg_globalTrans _reg_tools _reg_ReadWriteImage)

if(EMSCRIPTEN)
  set_target_properties(niftyreg PROPERTIES SUFFIX ".mjs")
  target_link_options(niftyreg PRIVATE
    "-sMODULARIZE=1"
    "-sEXPORT_ES6=1"
    "-sEXPORT_NAME=createNiftyReg"
    "-sERROR_ON_UNDEFINED_SYMBOLS=1"
    "-sALLOW_MEMORY_GROWTH=1"
    "-sINITIAL_MEMORY=67108864"
    "-sMAXIMUM_MEMORY=2147483648"
    "-sENVIRONMENT=web,worker,node"
    "-sFORCE_FILESYSTEM=1"
    "-sEXPORTED_RUNTIME_METHODS=['FS','callMain','stackSave','stackRestore']"
    "-sINVOKE_RUN=0"
    "-sEXIT_RUNTIME=0"
    "-sPTHREAD_POOL_SIZE=0"
    "-sMALLOC=dlmalloc"
  )
endif()

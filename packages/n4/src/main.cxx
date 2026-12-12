// ANTs N4BiasFieldCorrection for WebAssembly: argv as the ANTs command line takes it, NIfTI
// only. Defaults to one ITK thread (Platform threader) so results do not depend on the host;
// set ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS > 1 (with matching Module.pthreadPoolSize) to use
// ITK's Pool multi-threader.
// The ANTs header uses std::string, std::vector and std::ostream without including them.
#include <cerrno>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>
#include "N4BiasFieldCorrection.h"
#include "itkMultiThreaderBase.h"
#include "itkNiftiImageIOFactory.h"

namespace {
unsigned int requestedThreads() {
  const char* env = std::getenv("ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS");
  if (!env || env[0] < '0' || env[0] > '9') return 1;
  char* end = nullptr;
  errno = 0;
  const long value = std::strtol(env, &end, 10);
  if (errno != 0 || end == env || *end != '\0' || value < 1) return 1;
  const long maxThreads = static_cast<long>(itk::MultiThreaderBase::GetGlobalMaximumNumberOfThreads());
  return static_cast<unsigned int>(value > maxThreads ? maxThreads : value);
}
}  // namespace

int main(int argc, char* argv[]) {
  static const bool registered = [] {
    itk::NiftiImageIOFactory::RegisterOneFactory();
    return true;
  }();
  (void)registered;
  const unsigned int threads = requestedThreads();
  itk::MultiThreaderBase::SetGlobalDefaultNumberOfThreads(threads);
  itk::MultiThreaderBase::SetGlobalDefaultThreader(
    threads > 1
      ? itk::MultiThreaderBase::ThreaderEnum::Pool
      : itk::MultiThreaderBase::ThreaderEnum::Platform);
  try {
    return ants::N4BiasFieldCorrection(std::vector<std::string>(argv + 1, argv + argc), nullptr);
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  }
}

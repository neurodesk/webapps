#include <cerrno>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>
int applyTransforms(int argc, char* argv[]);
#include "antsRegistration.h"
#include "itkNiftiImageIOFactory.h"
#include "itkMatlabTransformIOFactory.h"
#include "itkTxtTransformIOFactory.h"
#include "itkMultiThreaderBase.h"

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
    itk::MatlabTransformIOFactory::RegisterOneFactory();
    itk::TxtTransformIOFactory::RegisterOneFactory();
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
    if (argc > 1 && std::string(argv[1]) == "--apply") return applyTransforms(argc, argv);
    return ants::antsRegistration(std::vector<std::string>(argv + 1, argv + argc), nullptr);
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  }
}

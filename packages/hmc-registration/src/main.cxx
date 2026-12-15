// ANTs for WebAssembly: argv as the ANTs command lines take them, NIfTI images, MATLAB and text
// transforms. Defaults to one ITK thread (Platform threader) so results do not depend on the host;
// set ITK_GLOBAL_DEFAULT_NUMBER_OF_THREADS > 1 (with matching Module.pthreadPoolSize) to use
// ITK's Pool multi-threader.
//
// The first argument selects the program:
//   AverageImages ...           ANTs AverageImages (Examples/AverageImages.cxx)
//   AverageAffineTransform ...  ANTs AverageAffineTransform (Examples/AverageAffineTransform.cxx)
//   --apply ...                 legacy resampling through transforms (src/apply.cxx)
//   antsApplyTransforms ...     full native apply CLI, including MultiLabel and HDF5
//   ImageMath 3 out Laplacian... pinned 3D Laplacian operation only
//   anything else               antsRegistration
#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>
#include "AverageAffineTransform.h"
#include "AverageImages.h"
#include "antsRegistration.h"
#include "antsApplyTransforms.h"
#include "itkHDF5TransformIOFactory.h"
#include "itkMatlabTransformIOFactory.h"
#include "itkMultiThreaderBase.h"
#include "itkNiftiImageIOFactory.h"
#include "itkTxtTransformIOFactory.h"

int applyTransforms(int argc, char* argv[]);
int laplacianImage(int argc, char* argv[]);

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
  // One kernel instance runs main() many times (callMain), and ITK keeps every statically linked
  // factory it is given, duplicates included (ObjectFactoryBase::RegisterFactoryInternal). Register
  // the IO factories in the first run only (#537).
  static const bool registered = [] {
    itk::NiftiImageIOFactory::RegisterOneFactory();
    itk::MatlabTransformIOFactory::RegisterOneFactory();
    itk::HDF5TransformIOFactory::RegisterOneFactory();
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
    const std::string program = argc > 1 ? argv[1] : "";
    // The ANTs entry points take the arguments without the program name, as their command lines do.
    const std::vector<std::string> rest(argv + std::min(argc, 2), argv + argc);
    if (program == "--apply") return applyTransforms(argc, argv);
    if (program == "ImageMath") return laplacianImage(argc - 1, argv + 1);
    if (program == "antsApplyTransforms") return ants::antsApplyTransforms(rest, nullptr);
    if (program == "AverageImages") return ants::AverageImages(rest, nullptr);
    if (program == "AverageAffineTransform") return ants::AverageAffineTransform(rest, nullptr);
    return ants::antsRegistration(std::vector<std::string>(argv + 1, argv + argc), nullptr);
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  }
}

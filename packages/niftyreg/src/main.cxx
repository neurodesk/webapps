#include <cstring>
#include <exception>
#include <iostream>

int reg_aladin_main(int argc, char** argv);
int reg_resample_main(int argc, char** argv);
int reg_f3d_main(int argc, char** argv);

int main(int argc, char** argv) {
  if (argc < 2) {
    std::cerr << "Usage: niftyreg <reg_aladin|reg_resample|reg_f3d> [args...]" << std::endl;
    return 1;
  }
  try {
    if (std::strcmp(argv[1], "reg_aladin") == 0) {
      return reg_aladin_main(argc - 1, argv + 1);
    }
    if (std::strcmp(argv[1], "reg_resample") == 0) {
      return reg_resample_main(argc - 1, argv + 1);
    }
    if (std::strcmp(argv[1], "reg_f3d") == 0) {
      return reg_f3d_main(argc - 1, argv + 1);
    }
    std::cerr << "Unknown NiftyReg command: " << argv[1] << std::endl;
    return 1;
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 1;
  } catch (...) {
    std::cerr << "NiftyReg threw an unknown exception." << std::endl;
    return 1;
  }
}

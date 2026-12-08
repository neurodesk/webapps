// Compile only the scalar 2D float implementation; reject other requested modes.
#include "antsCommandLineParser.h"
#include <iostream>
namespace ants {
using Parser = itk::ants::CommandLineParser;
int unsupported() {
  std::cerr << "This build supports only 2D float registration (--dimensionality 2 --float 1)." << std::endl;
  return 1;
}
int antsRegistration3DFloat(Parser::Pointer&) { return unsupported(); }
int antsRegistration4DFloat(Parser::Pointer&) { return unsupported(); }
int antsRegistration2DDouble(Parser::Pointer&) { return unsupported(); }
int antsRegistration3DDouble(Parser::Pointer&) { return unsupported(); }
int antsRegistration4DDouble(Parser::Pointer&) { return unsupported(); }
}

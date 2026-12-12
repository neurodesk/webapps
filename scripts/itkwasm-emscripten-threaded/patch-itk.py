from pathlib import Path

cmake = Path("/ITK/Modules/Core/Common/CMakeLists.txt")
text = cmake.read_text()
old = "elseif(CMAKE_USE_PTHREADS_INIT AND NOT EMSCRIPTEN AND NOT WASI)"
new = "elseif((CMAKE_USE_PTHREADS_INIT AND NOT WASI) OR (EMSCRIPTEN AND CMAKE_HAVE_LIBC_PTHREAD))"
assert old in text, "expected ITK_USE_PTHREADS guard not found"
cmake.write_text(text.replace(old, new, 1))

pool = Path("/ITK/Modules/Core/Common/src/itkThreadPool.cxx")
ptext = pool.read_text()
pold = "#if defined(ITK_USE_PTHREADS)\n    pthread_atfork("
pnew = "#if defined(ITK_USE_PTHREADS) && !defined(__EMSCRIPTEN__)\n    pthread_atfork("
assert pold in ptext, "expected pthread_atfork guard not found"
pool.write_text(ptext.replace(pold, pnew, 1))

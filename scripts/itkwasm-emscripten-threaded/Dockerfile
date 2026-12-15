FROM itkwasm/emscripten@sha256:d6c35290a9f1c5cfeb8168c18bbf64d78394cd111b6a19c6091921e98a3aaa1d

ARG BUILD_JOBS=8

COPY patch-itk.py /tmp/patch-itk.py
RUN python3 /tmp/patch-itk.py && \
    rm -f /tmp/patch-itk.py && \
    cmake /ITK-build && \
    grep -q "#define ITK_USE_PTHREADS" /ITK-build/Modules/Core/Common/itkConfigure.h && \
    grep -q "#define ITK_USE_POOL_MULTI_THREADER 1" /ITK-build/Modules/Core/Common/itkConfigure.h && \
    ninja -C /ITK-build -j "${BUILD_JOBS}"

LABEL org.opencontainers.image.source="https://github.com/neurodesk/webapps" \
      org.opencontainers.image.description="itkwasm/emscripten (ITK 5.4.6) rebuilt with ITK_USE_PTHREADS and ITK_USE_POOL_MULTI_THREADER enabled" \
      org.opencontainers.image.licenses="Apache-2.0"

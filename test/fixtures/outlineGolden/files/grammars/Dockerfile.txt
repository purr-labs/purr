FROM ubuntu:24.04@sha256:fe81560990fae86dc4743202b2cb4d3df98d0bcf949173cecef15ce1127ef852

# 1. Official tree-sitter CLI v0.27.1 release binary (verified by SHA-256)
ARG TS_CLI_URL="https://github.com/tree-sitter/tree-sitter/releases/download/v0.27.1/tree-sitter-linux-x64.gz"
ARG TS_CLI_SHA256="d01042f94ba3d6827ddc9788e235f75d8366431be42bdf90ade534d960c98b7d"
ADD --checksum=sha256:${TS_CLI_SHA256} ${TS_CLI_URL} /tmp/tree-sitter.gz
RUN echo "${TS_CLI_SHA256}  /tmp/tree-sitter.gz" | sha256sum -c - \
    && gunzip /tmp/tree-sitter.gz \
    && mv /tmp/tree-sitter /usr/local/bin/tree-sitter \
    && chmod +x /usr/local/bin/tree-sitter \
    && /usr/local/bin/tree-sitter --version

# 2. Official WebAssembly WASI SDK 34.0 (clang 22.1.0, verified by SHA-256)
ARG WASI_SDK_URL="https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-34/wasi-sdk-34.0-x86_64-linux.tar.gz"
ARG WASI_SDK_SHA256="b761e3a0721dbae9c09a0059e5fdb2bf917d1b4a8a7b430fb3b5aafb0984b2c4"
ADD --checksum=sha256:${WASI_SDK_SHA256} ${WASI_SDK_URL} /tmp/wasi-sdk.tar.gz
RUN echo "${WASI_SDK_SHA256}  /tmp/wasi-sdk.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/wasi-sdk \
    && tar -xzf /tmp/wasi-sdk.tar.gz --strip-components=1 -C /opt/wasi-sdk \
    && rm -f /tmp/wasi-sdk.tar.gz \
    && /opt/wasi-sdk/bin/clang --version

# 3. Official Binaryen version_132 (wasm-opt, verified by SHA-256)
ARG BINARYEN_URL="https://github.com/WebAssembly/binaryen/releases/download/version_132/binaryen-version_132-x86_64-linux.tar.gz"
ARG BINARYEN_SHA256="195ddc94f9bc89f45abdabb0b9eea86023d727ba90eac8b35b80f2544fc30572"
ADD --checksum=sha256:${BINARYEN_SHA256} ${BINARYEN_URL} /tmp/binaryen.tar.gz
RUN echo "${BINARYEN_SHA256}  /tmp/binaryen.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/binaryen \
    && tar -xzf /tmp/binaryen.tar.gz --strip-components=1 -C /opt/binaryen \
    && rm -f /tmp/binaryen.tar.gz \
    && /opt/binaryen/bin/wasm-opt --version

ENV TREE_SITTER_WASI_SDK_PATH=/opt/wasi-sdk
ENV TREE_SITTER_BINARYEN_PATH=/opt/binaryen

WORKDIR /work

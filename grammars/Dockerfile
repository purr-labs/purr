FROM ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

# 1. Official tree-sitter CLI v0.27.2 release binary (verified by SHA-256)
ARG TS_CLI_URL="https://github.com/tree-sitter/tree-sitter/releases/download/v0.27.2/tree-sitter-linux-x64.gz"
ARG TS_CLI_SHA256="7ed56d152c52437397b9fcaa43cf341f49933cecc1ca291843f0d347c6e2cb3a"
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

# 3. Official Binaryen version_133 (wasm-opt, verified by SHA-256)
ARG BINARYEN_URL="https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz"
ARG BINARYEN_SHA256="2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489"
ADD --checksum=sha256:${BINARYEN_SHA256} ${BINARYEN_URL} /tmp/binaryen.tar.gz
RUN echo "${BINARYEN_SHA256}  /tmp/binaryen.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/binaryen \
    && tar -xzf /tmp/binaryen.tar.gz --strip-components=1 -C /opt/binaryen \
    && rm -f /tmp/binaryen.tar.gz \
    && /opt/binaryen/bin/wasm-opt --version

ENV TREE_SITTER_WASI_SDK_PATH=/opt/wasi-sdk
ENV TREE_SITTER_BINARYEN_PATH=/opt/binaryen

WORKDIR /work

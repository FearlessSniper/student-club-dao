FROM mcr.microsoft.com/devcontainers/typescript-node:5-26-trixie

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libnspr4 \
        libnss3 \
        libatk1.0-0t64 \
        libdbus-1-3 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxrandr2 \
        libgbm1 \
        libxkbcommon0 \
        libasound2t64 \
        libatspi2.0-0t64 \
    && rm -rf /var/lib/apt/lists/*
FROM node:24-bookworm-slim

ARG PI_VERSION=1.8.0

RUN apt-get update && apt-get install -y     git     curl     python3     python3-venv     build-essential     ca-certificates     ripgrep     && rm -rf /var/lib/apt/lists/*

RUN npm install -g --ignore-scripts     @earendil-works/pi-coding-agent@${PI_VERSION}

RUN mkdir -p /workspace && chown node:node /workspace

USER node

WORKDIR /workspace

CMD ["bash"]

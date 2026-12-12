# Copperline Harbor runtime bundle (optional)

Pre-built Node 22 + `@earendil-works/pi-coding-agent@1.8.0` tarball reused across
Harbor trials so each task container can skip nvm/npm network bootstrap (and
often skip `apt-get` entirely when curl/wget already exist in the image).

## Expected path

```
evaluation/bundles/node22-pi-1.8.0.tar.gz
```

Or pass `--ak runtime_bundle=/absolute/path/to/bundle.tar.gz` /
`COPPERLINE_RUNTIME_BUNDLE=...`.

## Layout

The archive must extract under `$HOME` and provide `$HOME/.nvm` with Node and a
global `pi` on PATH after `source ~/.nvm/nvm.sh`.

## Prepare on the host (once)

```bash
# Example using the same nvm flow the agent uses — run on a glibc Linux host/CI.
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh"
nvm install 22
npm install -g @earendil-works/pi-coding-agent@1.8.0
mkdir -p evaluation/bundles
tar -czf evaluation/bundles/node22-pi-1.8.0.tar.gz -C "$HOME" .nvm
```

Do not commit large binaries unless the team explicitly wants them in-repo.
Keep Pi pinned to **1.8.0**.

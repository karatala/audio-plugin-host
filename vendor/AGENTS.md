# Host Source Dependencies

## Purpose

- Contains pinned source needed to build the audio plugin host.

## Ownership

- `vst3-sdk/` is the unmodified upstream Steinberg Git submodule at tag `v3.8.1_build_84`, commit `3cdf9ca5d1f5b1b21e0a86832aa4abe55607bd96`. Initialize its upstream submodules recursively.

## Local Contracts

- Preserve upstream files and notices. Put host policy and adapters in `../src` and `../client`.
- Keep downloaded archives and toolchains outside Git.

## Child DOX Index

- `vst3-sdk/LICENSE.txt` - Original SDK license. Keep host-specific instructions outside the SDK checkout.
